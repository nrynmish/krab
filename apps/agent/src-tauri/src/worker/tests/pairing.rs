//! Connecting, restarting and disconnecting.
use super::*;
use std::os::unix::fs::PermissionsExt;

const REMOVE: &str = "Remove this computer under Computers on the website.";

fn code(server: &Coordinator) -> String {
    format!("http://{}#pair_{}", server.address, "c".repeat(22))
}

/// Accepts a pairing code and everything else, but has no work.
fn welcoming(request: &Value) -> Reply {
    match request["op"].as_str() {
        Some("pair") => (
            200,
            json!({"key":"n".repeat(43),"device":{"id":"device","name":request["name"]}}),
        ),
        _ => idle(),
    }
}

impl Setup {
    fn file(&self) -> PathBuf {
        self.dir.join("config/worker/pairing.json")
    }

    /// The app as it starts, with whatever was saved before.
    fn agent(&self) -> Agent {
        Agent::new(self.worker.clone(), self.file())
    }

    fn saved(&self) -> bool {
        assert!(!self.file().with_extension("part").exists());
        self.file().exists()
    }
}

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_code_is_exchanged_once_and_the_pairing_survives_a_restart() {
    let server = Coordinator::new(welcoming);
    let setup = Setup::new("exit 1");
    let agent = setup.agent();
    assert_eq!(agent.paired(), json!({"host":null,"unreadable":false}));
    assert!(agent.enable().is_err());
    let paired = agent.connect(&code(&server)).unwrap();
    assert_eq!(paired["host"], server.address.to_string());
    let request = server.last("pair");
    assert_eq!(request["code"], format!("pair_{}", "c".repeat(22)));
    assert_eq!(request["name"], paired["name"]);
    // Pairing again needs a decision first, and must not waste a code.
    assert!(agent.connect(&code(&server)).is_err());
    assert_eq!(server.ops(), ["pair"]);

    assert!(setup.saved());
    assert_eq!(mode(&setup.file()), 0o600);
    assert_eq!(mode(setup.file().parent().unwrap()), 0o700);
    fs::set_permissions(setup.file(), PermissionsExt::from_mode(0o644)).unwrap();
    drop(agent);
    let agent = setup.agent();
    assert_eq!(mode(&setup.file()), 0o600);
    assert_eq!(agent.paired(), paired);
    let session = agent.enable().unwrap();
    assert_eq!(agent.tick(session), Step::Available);
    let key = format!("Bearer {}", "n".repeat(43));
    assert_eq!(*lock(&server.keys), ["".to_owned(), key]);
}

#[test]
fn a_code_that_is_refused_or_not_confirmed_leaves_nothing_behind() {
    for (act, shown) in [
        (
            (|| Act::Reply(401, json!({}))) as fn() -> Act,
            "expired or used",
        ),
        (|| Act::Reply(503, json!({})), "did not confirm"),
        (|| Act::Lost, "did not confirm"),
        (|| Act::Cut, "did not confirm"),
        (|| Act::Raw(r#"{"key":"short"}"#), "did not confirm"),
        (|| Act::Raw("<html>"), "did not confirm"),
        (|| Act::Reply(404, json!({})), "HTTP 404"),
    ] {
        let server = Coordinator::faulty(|_| Road::Clear, move |_| act());
        let setup = Setup::new("exit 1");
        let agent = setup.agent();
        let error = agent.connect(&code(&server)).unwrap_err();
        assert!(error.contains(shown), "{error}");
        assert!(agent.paired()["host"].is_null());
        assert!(!setup.saved());
        // Asking twice might use up the code of a pairing that worked.
        assert_eq!(server.ops(), ["pair"]);
    }
    let mut server = Coordinator::new(welcoming);
    server.stop();
    let setup = Setup::new("exit 1");
    let error = setup.agent().connect(&code(&server)).unwrap_err();
    assert!(error.contains("cannot be reached"), "{error}");
}

#[test]
fn a_saved_pairing_that_cannot_be_used_is_reported_and_replaced() {
    let key = "k".repeat(43);
    let server = Coordinator::new(welcoming);
    for text in [
        String::new(),
        "{}".into(),
        "\0\u{1}".into(),
        json!({"origin":"https://krab.example","key":key}).to_string()[..40].into(),
        json!({"origin":"http://krab.example","key":key}).to_string(),
        json!({"origin":"https://krab.example","key":format!("pair_{}", "c".repeat(22))})
            .to_string(),
    ] {
        let setup = Setup::new("exit 1");
        fs::create_dir_all(setup.file().parent().unwrap()).unwrap();
        fs::write(setup.file(), text).unwrap();
        let agent = setup.agent();
        assert_eq!(agent.paired(), json!({"host":null,"unreadable":true}));
        agent.connect(&code(&server)).unwrap();
        assert_eq!(agent.paired(), setup.agent().paired());
        assert_eq!(mode(&setup.file()), 0o600);
    }
}

#[test]
fn a_pairing_that_cannot_be_saved_is_given_up_at_once() {
    let server = Coordinator::new(welcoming);
    let setup = Setup::new("exit 1");
    // Nothing can replace a folder that has something in it.
    fs::create_dir_all(setup.file().join("full")).unwrap();
    let agent = setup.agent();
    let error = agent.connect(&code(&server)).unwrap_err();
    assert!(error.contains("could not be saved"), "{error}");
    assert!(agent.paired()["host"].is_null());
    assert_eq!(server.ops(), ["pair", "leave"]);
    assert!(setup.saved());
}

#[test]
fn a_revoked_pairing_is_forgotten_for_good_but_a_newer_one_is_not() {
    let revoked = Arc::new(AtomicBool::new(false));
    let refuse = revoked.clone();
    let server = Coordinator::new(move |request| {
        if request["op"] == "poll" && refuse.load(Ordering::SeqCst) {
            return gone();
        }
        welcoming(request)
    });
    let setup = Setup::new("exit 1");
    let agent = setup.agent();
    agent.connect(&code(&server)).unwrap();
    let first = agent.enable().unwrap();
    assert_eq!(agent.tick(first), Step::Available);
    revoked.store(true, Ordering::SeqCst);
    assert_eq!(agent.tick(first), Step::Ended(Outcome::PairingRevoked));
    assert!(!setup.saved());
    assert!(agent.paired()["host"].is_null());
    assert!(agent.enable().is_err());
    assert_eq!(
        setup.agent().paired(),
        json!({"host":null,"unreadable":false})
    );

    // An answer to the old session that arrives after pairing again.
    let (arrived, polled) = mpsc::channel();
    let (answer, wait) = mpsc::channel::<()>();
    let (arrived, wait) = (Mutex::new(arrived), Mutex::new(wait));
    let slow = Coordinator::new(move |request| {
        if request["op"] == "poll" {
            let _ = lock(&arrived).send(());
            let _ = lock(&wait).recv();
            return gone();
        }
        welcoming(request)
    });
    agent.connect(&code(&slow)).unwrap();
    let old = agent.enable().unwrap();
    thread::scope(|scope| {
        let tick = scope.spawn(|| agent.tick(old));
        polled.recv().unwrap();
        agent.disconnect().unwrap();
        agent.connect(&code(&server)).unwrap();
        let _ = answer.send(());
        tick.join().unwrap();
    });
    assert_eq!(agent.paired()["host"], server.address.to_string());
    assert!(setup.saved());
}

#[test]
fn disconnecting_stops_the_build_and_gives_the_key_up() {
    let server = Coordinator::new(|request| match request["op"].as_str() {
        Some("poll") => job("YQ=="),
        _ => welcoming(request),
    });
    let setup = Setup::running();
    let agent = setup.agent();
    agent.connect(&code(&server)).unwrap();
    let session = agent.enable().unwrap();
    thread::scope(|scope| {
        let build = scope.spawn(|| agent.tick(session));
        eventually("the build runs", || running(&setup.dir));
        assert_eq!(agent.disconnect(), Ok("Disconnected".into()));
        assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    });
    assert_eq!(server.count("leave"), 1);
    assert_eq!(server.count("finish"), 0);
    eventually("removal", || setup.lines("removed") == 1);
    assert!(!setup.saved());
    assert!(setup.agent().paired()["host"].is_null());
    // Again, with nothing left to do.
    assert_eq!(agent.disconnect(), Ok("Disconnected".into()));
    assert_eq!(server.count("leave"), 1);
}

#[test]
fn disconnecting_forgets_the_key_even_without_the_server() {
    for status in [None, Some(503), Some(401), Some(410)] {
        let mut server = Coordinator::new(move |request| match (status, &request["op"]) {
            (Some(410), op) if op == "leave" => gone(),
            (Some(status), op) if op == "leave" => (status, json!({})),
            _ => welcoming(request),
        });
        let setup = Setup::new("exit 1");
        let agent = setup.agent();
        agent.connect(&code(&server)).unwrap();
        let session = agent.enable().unwrap();
        assert_eq!(agent.tick(session), Step::Available);
        if status.is_none() {
            server.stop();
        }
        let expected = match status {
            // Somebody removed it already.
            Some(410) => "Disconnected".into(),
            _ => format!("Disconnected here only. {REMOVE}"),
        };
        assert_eq!(agent.disconnect(), Ok(expected));
        assert!(!setup.saved());
        assert!(agent.enable().is_err());
        assert_eq!(agent.tick(session), Step::Ended(Outcome::Stopped));
    }
}

#[test]
fn a_code_of_a_project_is_kept_but_not_given_up() {
    let server = Coordinator::new(accepting);
    let setup = Setup::new(r#"echo '{"log":"ok","pdf":"JVBERi0="}'"#);
    setup.agent().connect(&server.pair).unwrap();
    assert!(server.ops().is_empty());
    let agent = setup.agent();
    assert!(agent.paired()["name"].is_null());
    let session = agent.enable().unwrap();
    assert_eq!(agent.tick(session), Step::Ended(Outcome::Completed));
    let message = agent.disconnect().unwrap();
    assert!(message.contains("until an owner revokes it"), "{message}");
    assert_eq!(server.results(), ["poll", "finish", "pause"]);
    assert!(!setup.saved());
}

#[test]
fn pairing_problems_are_logged_without_anything_private() {
    let server = Coordinator::new(|request| match request["op"].as_str() {
        Some("leave") => (500, json!({})),
        _ => welcoming(request),
    });
    let broken = Coordinator::new(|_| (500, json!({})));
    let setup = Setup::new("exit 1");
    let agent = setup.agent();
    agent.connect(&code(&broken)).unwrap_err();
    agent.connect(&code(&server)).unwrap();
    agent.disconnect().unwrap();
    let log = lock(&setup.log).join("\n");
    assert_eq!(
        log,
        "pairing failed: HTTP 500\ndisconnecting failed: HTTP 500"
    );
}

/// How a server refuses, or fails, everything but pairing.
type Refusal = fn() -> Act;

#[test]
fn only_a_confirmed_revocation_forgets_the_pairing() {
    fn empty(status: u16) -> Act {
        Act::Reply(status, json!({}))
    }
    let kept: [(Refusal, &str); 11] = [
        // An older version, or one whose memory is behind.
        (|| empty(401), "unrecognized"),
        (
            || {
                Act::Reply(
                    401,
                    json!({"error":"Worker not recognized","code":"unknown"}),
                )
            },
            "unrecognized",
        ),
        // Even if it claims a revocation with another status.
        (
            || Act::Reply(401, json!({"code":"revoked"})),
            "unrecognized",
        ),
        (|| empty(403), "denied"),
        (|| empty(404), "incompatible"),
        (|| empty(302), "incompatible"),
        (|| empty(410), "incompatible"),
        (
            || Act::Reply(410, json!({"error":"Gone","code":"unknown"})),
            "incompatible",
        ),
        (|| Act::Raw("<html>Not found</html>"), "incompatible"),
        (|| empty(500), "coordinator-failure"),
        (|| Act::Lost, "coordinator-failure"),
    ];
    for (n, (act, state)) in kept.into_iter().enumerate() {
        let healthy = Arc::new(AtomicBool::new(false));
        let recovered = healthy.clone();
        let server = Coordinator::faulty(
            |_| Road::Clear,
            move |request| {
                if request["op"] == "pair" || recovered.load(Ordering::SeqCst) {
                    let (status, body) = welcoming(request);
                    return Act::Reply(status, body);
                }
                act()
            },
        );
        let setup = Setup::timed("exit 1", |t| {
            t.poll = (Duration::from_millis(10), Duration::from_millis(20));
            t.patience = (Duration::from_millis(60), 3);
        });
        let agent = setup.agent();
        let paired = agent.connect(&code(&server)).unwrap();
        let file = fs::read_to_string(setup.file()).unwrap();
        let session = agent.enable().unwrap();
        let start = Instant::now();
        // Well past the patience, so that nothing is left to come.
        let mut last = json!("");
        while start.elapsed() < Duration::from_millis(300) {
            let step = agent.tick(session).report();
            if step["state"] == "stopped" {
                break;
            }
            last = step["state"].clone();
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(last, state, "case {n}");
        assert_eq!(agent.paired(), paired, "case {n}");
        assert_eq!(fs::read_to_string(setup.file()).unwrap(), file, "case {n}");
        // Resuming works as soon as the server does, also after a restart.
        healthy.store(true, Ordering::SeqCst);
        for agent in [agent, setup.agent()] {
            assert_eq!(agent.paired(), paired, "case {n}");
            let session = agent.enable().unwrap();
            assert_eq!(agent.tick(session), Step::Available, "case {n}");
        }
        assert_eq!(server.count("pair"), 1);
    }
}

#[test]
fn a_revoked_code_of_a_project_is_forgotten_too() {
    // Before the first request, and while a build runs.
    for op in ["poll", "beat"] {
        let setup = Setup::running();
        let server = Coordinator::new(refusing(op, gone(), setup.dir.clone()));
        let agent = setup.agent();
        agent.connect(&server.pair).unwrap();
        assert!(setup.saved());
        let session = agent.enable().unwrap();
        assert_eq!(agent.tick(session), Step::Ended(Outcome::PairingRevoked));
        assert!(!setup.saved());
        assert!(agent.paired()["host"].is_null());
    }
}

#[test]
fn a_pairing_is_kept_without_a_connection() {
    let mut server = Coordinator::new(welcoming);
    let setup = Setup::new("exit 1");
    let agent = setup.agent();
    let paired = agent.connect(&code(&server)).unwrap();
    server.stop();
    let session = agent.enable().unwrap();
    let step = agent.tick(session);
    assert_eq!(step.report()["state"], "coordinator-failure");
    assert_eq!(setup.agent().paired(), paired);
    server.start();
    eventually("recovery", || agent.tick(session) == Step::Available);
}

#[test]
fn a_kept_pairing_can_be_disconnected_in_every_state() {
    for (act, expected) in [
        ((|| Act::Reply(401, json!({}))) as Refusal, false),
        (|| Act::Reply(403, json!({})), false),
        (|| Act::Reply(404, json!({})), false),
        (|| Act::Raw("<html>"), false),
        (|| Act::Lost, false),
        // Nothing is left to remove on the website.
        (
            || {
                let (status, body) = gone();
                Act::Reply(status, body)
            },
            true,
        ),
    ] {
        let server = Coordinator::faulty(
            |_| Road::Clear,
            move |request| {
                if request["op"] == "pair" {
                    let (status, body) = welcoming(request);
                    return Act::Reply(status, body);
                }
                act()
            },
        );
        let setup = Setup::new("exit 1");
        let agent = setup.agent();
        agent.connect(&code(&server)).unwrap();
        let message = agent.disconnect().unwrap();
        assert_eq!(message == "Disconnected", expected, "{message}");
        assert_eq!(message.contains(REMOVE), !expected, "{message}");
        assert!(!setup.saved());
        assert!(agent.paired()["host"].is_null());
        // The next pairing starts afresh.
        agent.connect(&code(&server)).unwrap();
        assert!(setup.saved());
    }
}

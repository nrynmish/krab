//! Network failures at every stage of a build.
use super::*;

/// Runs until the test creates the file `go`, then prints the file `result`.
const WAITS: &str = r#"while [ ! -e "$0/go" ]; do sleep 0.02; done; exec cat "$0/result""#;
const PRINTS: &str = r#"exec cat "$0/result""#;
const LARGE: usize = 1024 * 1024;

fn ms(value: u64) -> Duration {
    Duration::from_millis(value)
}

fn ok() -> Act {
    Act::Reply(200, json!({"job":null}))
}

fn finished() -> Act {
    Act::Reply(200, json!({"job":null,"finished":true}))
}

fn status(status: u16) -> Act {
    Act::Reply(status, json!({}))
}

fn offer() -> Act {
    let (status, body) = job("YQ==");
    Act::Reply(status, body)
}

/// Offers a job and accepts everything else.
fn plain(request: &Value) -> Act {
    if request["op"] == "poll" {
        offer()
    } else {
        ok()
    }
}

fn clear(_: usize) -> Road {
    Road::Clear
}

/// Applies to results with a large PDF only.
fn large(road: Road) -> impl Fn(usize) -> Road {
    move |length| if length > LARGE { road } else { Road::Clear }
}

/// Counts calls, starting with 0.
fn counter() -> impl Fn() -> usize {
    let next = AtomicU64::new(0);
    move || next.fetch_add(1, Ordering::SeqCst) as usize
}

impl Setup {
    /// A PDF large enough that it does not fit into the socket's buffers.
    fn with_pdf(self, size: usize) -> Self {
        let pdf = "JVBERi0=".to_owned() + &"A".repeat(size);
        self.set("result", &json!({"log":"fine","pdf":pdf}).to_string());
        self
    }

    fn logged(&self, text: &str) -> bool {
        lock(&self.log).iter().any(|line| line.contains(text))
    }
}

fn failure(step: Step) -> String {
    match step {
        Step::Ended(Outcome::CoordinatorFailure(reason)) => reason,
        other => panic!("expected a coordinator failure, got {other:?}"),
    }
}

// Heartbeats

#[test]
fn a_build_survives_heartbeats_that_fail_and_recover() {
    let one: fn(usize) -> Act = |n| if n == 0 { status(503) } else { ok() };
    let many: fn(usize) -> Act = |n| match n {
        0 => status(500),
        1 => status(502),
        2 => Act::Lost,
        3 => status(504),
        4 => Act::Cut,
        5 => status(429),
        _ => ok(),
    };
    for (act, failures) in [(one, 1), (many, 6)] {
        let setup = Setup::new(WAITS).with_pdf(0);
        let (dir, beats) = (setup.dir.clone(), counter());
        let server = Coordinator::faulty(clear, move |request| {
            if request["op"] == "beat" && running(&dir) {
                act(beats())
            } else {
                plain(request)
            }
        });
        let session = setup.worker.enable(&server.pair).unwrap();
        let build = setup.background(session);
        let recovered = format!("heartbeat recovered after {failures} failures");
        eventually("recovery", || setup.logged(&recovered));
        setup.set("go", "");
        assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Completed));
        assert_eq!(server.results(), ["poll", "finish"]);
        assert_eq!(setup.lines("builds"), 1);
    }
}

#[test]
fn heartbeats_that_keep_failing_stop_the_build_before_the_lease_ends() {
    let setup = Setup::timed("exec sleep 30", |t| {
        t.window = ms(800);
        t.retry = (ms(20), ms(100));
    });
    let dir = setup.dir.clone();
    let last = Arc::new(Mutex::new(Instant::now()));
    let confirmed = last.clone();
    let server = Coordinator::faulty(clear, move |request| {
        if request["op"] == "beat" && running(&dir) {
            return status(503);
        }
        if request["op"] == "beat" {
            *lock(&confirmed) = Instant::now();
        }
        plain(request)
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    let before = Instant::now();
    assert!(failure(setup.tick(session)).contains("HTTP 503"));
    // The build used most of the lease, but not more than it.
    assert!(before.elapsed() >= ms(700));
    assert!(setup.logged("retrying") && setup.logged("the lease expired, stopping"));
    assert!(lock(&last).elapsed() < ms(800) + ms(1000));
    eventually("removal", || setup.lines("removed") == 1);
    assert!(
        (3..40).contains(&server.count("beat")),
        "{}",
        server.count("beat")
    );
    assert_eq!(server.results(), ["poll", "pause"]);
}

#[test]
fn a_heartbeat_answered_after_the_lease_ended_does_not_revive_it() {
    let setup = Setup::timed("exec sleep 30", |t| t.window = ms(500));
    let (server, beat, answer) = held(200, setup.dir.clone());
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    beat.recv().unwrap();
    failure(build.join().unwrap());
    answer.send(()).unwrap();
    thread::sleep(ms(100));
    assert_eq!(server.results(), ["poll", "pause"]);
    eventually("removal", || setup.lines("removed") == 1);
}

#[test]
fn definite_heartbeat_refusals_are_not_repeated() {
    let denied = Outcome::AccessDenied;
    let failed = |reason: &str| Outcome::CoordinatorFailure(format!("{reason}. Build stopped."));
    let (rejected, invalid) = (
        failed("Request rejected (HTTP 400)"),
        failed("Invalid coordinator response"),
    );
    let acts: [(fn() -> Act, Outcome); 5] = [
        (|| status(401), Outcome::PairingRevoked),
        (|| status(403), denied),
        (|| status(409), Outcome::LeaseLost),
        (|| status(400), rejected),
        (|| Act::Raw("<html>"), invalid),
    ];
    for (act, outcome) in acts {
        let setup = Setup::running();
        let (dir, refusals) = (setup.dir.clone(), Arc::new(counter()));
        let counted = refusals.clone();
        let server = Coordinator::faulty(clear, move |request| {
            if request["op"] == "beat" && running(&dir) {
                counted();
                act()
            } else {
                plain(request)
            }
        });
        let session = setup.worker.enable(&server.pair).unwrap();
        assert_eq!(setup.tick(session), Step::Ended(outcome.clone()));
        thread::sleep(ms(100));
        assert_eq!(refusals(), 1, "{outcome:?}");
        assert_eq!(server.count("finish"), 0);
    }
}

#[test]
fn stopping_while_heartbeats_fail_is_prompt() {
    for hold in [false, true] {
        for replace in [false, true] {
            let setup = Setup::timed("exec sleep 30", |t| t.retry = (ms(5000), ms(5000)));
            let dir = setup.dir.clone();
            let server = Coordinator::faulty(clear, move |request| {
                if request["op"] == "beat" && running(&dir) {
                    if hold {
                        thread::sleep(ms(1500));
                    }
                    return status(503);
                }
                plain(request)
            });
            let new = Coordinator::new(|_| idle());
            let session = setup.worker.enable(&server.pair).unwrap();
            let build = setup.background(session);
            eventually("a heartbeat", || {
                running(&setup.dir) && server.ops().last().is_some_and(|op| op == "beat")
            });
            thread::sleep(ms(100));
            let start = Instant::now();
            if replace {
                setup.worker.enable(&new.pair).unwrap();
            } else {
                setup.worker.pause(session);
            }
            assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
            assert!(start.elapsed() < ms(1000), "{:?}", start.elapsed());
            assert_eq!(server.results(), ["poll", "pause"]);
            assert_eq!(new.results(), Vec::<String>::new());
        }
    }
}

// Results

#[test]
fn a_result_is_sent_again_without_compiling_again() {
    let faults: [(Road, fn() -> Act); 4] = [
        (Road::Clear, || status(503)),
        (Road::Clear, || status(500)),
        (Road::Clear, || Act::Lost),
        (Road::Reset, || status(500)),
    ];
    for (road, act) in faults {
        let setup = Setup::new(PRINTS).with_pdf(8 * LARGE);
        let (uploads, finishes) = (counter(), counter());
        let first = move |length| {
            if length > LARGE && uploads() == 0 {
                road
            } else {
                Road::Clear
            }
        };
        let server = Coordinator::faulty(first, move |request| {
            if request["op"] == "finish" && road == Road::Clear && finishes() == 0 {
                act()
            } else {
                plain(request)
            }
        });
        let session = setup.worker.enable(&server.pair).unwrap();
        assert_eq!(setup.tick(session), Step::Ended(Outcome::Completed));
        assert_eq!(setup.lines("builds"), 1);
        let broken = usize::from(road == Road::Reset);
        assert_eq!(
            (server.broken(), server.count("finish")),
            (broken, 2 - broken)
        );
        let seen = lock(&server.seen);
        let sent: Vec<_> = seen.iter().filter(|r| r["op"] == "finish").collect();
        assert!(sent.windows(2).all(|pair| pair[0] == pair[1]));
        assert_eq!(sent[0]["pdf"].as_str().unwrap().len(), 8 * LARGE + 8);
        assert!(setup.logged("finish confirmed at attempt 2"));
    }
}

#[test]
fn an_accepted_result_with_a_lost_response_is_not_sent_again() {
    // The answer that never arrives, what heartbeats say afterwards, and what
    // the worker may therefore report.
    let current: fn() -> Act = finished;
    let older: fn() -> Act = || status(409);
    let answers: [fn() -> Act; 4] = [
        || Act::Lost,
        || Act::Cut,
        || status(502),
        || Act::Raw("<html>"),
    ];
    for (after, outcome) in [(current, Outcome::Completed), (older, Outcome::Unconfirmed)] {
        for answer in answers {
            let setup = Setup::timed(PRINTS, |t| t.renew = ms(5000)).with_pdf(0);
            let accepted = Arc::new(AtomicBool::new(false));
            let server = Coordinator::faulty(clear, move |request| {
                match request["op"].as_str().unwrap() {
                    "finish" if accepted.swap(true, Ordering::SeqCst) => status(409),
                    "finish" => answer(),
                    "beat" if accepted.load(Ordering::SeqCst) => after(),
                    _ => plain(request),
                }
            });
            let session = setup.worker.enable(&server.pair).unwrap();
            let start = Instant::now();
            assert_eq!(setup.tick(session), Step::Ended(outcome.clone()));
            // It asks at once instead of waiting for the next heartbeat.
            assert!(start.elapsed() < ms(3000), "{:?}", start.elapsed());
            assert_eq!(server.results(), ["poll", "finish"]);
            assert_eq!(setup.lines("builds"), 1);
        }
    }
}

#[test]
fn a_heartbeat_that_overlaps_the_acceptance_does_not_hide_it() {
    // The result is accepted at once and its response is slow. Heartbeats see a
    // closed lease meanwhile, or that the result is in.
    let replies: [fn() -> Act; 2] = [|| status(409), finished];
    for reply in replies {
        let setup = Setup::new(PRINTS).with_pdf(0);
        let accepted = Arc::new(AtomicBool::new(false));
        let server = Coordinator::faulty(clear, move |request| {
            match request["op"].as_str().unwrap() {
                "finish" => {
                    accepted.store(true, Ordering::SeqCst);
                    thread::sleep(ms(300));
                    ok()
                }
                "beat" if accepted.load(Ordering::SeqCst) => reply(),
                _ => plain(request),
            }
        });
        let session = setup.worker.enable(&server.pair).unwrap();
        assert_eq!(setup.tick(session), Step::Ended(Outcome::Completed));
        assert_eq!(server.results(), ["poll", "finish"]);
    }
}

#[test]
fn delivery_gives_up_after_a_fixed_number_of_attempts() {
    let setup = Setup::new(PRINTS).with_pdf(0);
    let server = Coordinator::faulty(clear, |request| {
        if request["op"] == "finish" {
            status(503)
        } else {
            plain(request)
        }
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    // The coordinator may have accepted one of them, so this is not a failure.
    assert_eq!(setup.tick(session), Step::Ended(Outcome::Unconfirmed));
    assert_eq!(server.count("finish"), 6);
    assert_eq!(server.results().last().unwrap(), "pause");
    assert_eq!(setup.lines("builds"), 1);
}

#[test]
fn a_rejected_result_is_released_and_not_repeated() {
    let setup = Setup::new(PRINTS).with_pdf(0);
    let server = Coordinator::faulty(clear, |request| {
        if request["op"] == "finish" {
            status(413)
        } else {
            plain(request)
        }
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    assert!(failure(setup.tick(session)).contains("HTTP 413"));
    assert_eq!(server.results(), ["poll", "finish", "pause"]);
}

#[test]
fn heartbeats_continue_during_an_upload_longer_than_the_lease() {
    let setup = Setup::timed(PRINTS, |t| t.window = ms(1000)).with_pdf(10 * LARGE);
    // 160 parts of 20 ms, less what fits into the socket's buffers.
    let server = Coordinator::faulty(large(Road::Slow(20)), plain);
    let session = setup.worker.enable(&server.pair).unwrap();
    let start = Instant::now();
    assert_eq!(setup.tick(session), Step::Ended(Outcome::Completed));
    assert!(start.elapsed() > ms(2000), "{:?}", start.elapsed());
    assert!(server.count("beat") > 20, "{}", server.count("beat"));
    assert_eq!(server.results(), ["poll", "finish"]);
}

/// Start a build whose upload is under way when this returns.
fn uploading(
    setup: &Setup,
    road: Road,
    beat: impl Fn() -> Act + Send + Sync + 'static,
) -> (Coordinator, u64, thread::JoinHandle<Step>) {
    let started = Arc::new(AtomicBool::new(false));
    let (flag, begun) = (started.clone(), started.clone());
    let roads = move |length| {
        if length > LARGE {
            flag.store(true, Ordering::SeqCst);
            return road;
        }
        Road::Clear
    };
    let server = Coordinator::faulty(roads, move |request| {
        if request["op"] == "beat" && begun.load(Ordering::SeqCst) {
            beat()
        } else {
            plain(request)
        }
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the upload starts", || started.load(Ordering::SeqCst));
    (server, session, build)
}

#[test]
fn an_upload_stops_when_its_right_to_finish_ends() {
    let silent = "Coordinator not responding (HTTP 503). Build stopped.";
    let cases: [(fn() -> Act, Outcome); 4] = [
        (|| status(401), Outcome::PairingRevoked),
        (|| status(403), Outcome::AccessDenied),
        (|| status(409), Outcome::LeaseLost),
        (|| status(503), Outcome::CoordinatorFailure(silent.into())),
    ];
    let check = |road, beat: fn() -> Act, outcome: &Outcome| {
        // Only the last case waits for the lease to run out.
        let expires = matches!(outcome, Outcome::CoordinatorFailure(_));
        let window = ms(if expires { 1500 } else { 10_000 });
        let setup = Setup::timed(PRINTS, |t| t.window = window).with_pdf(10 * LARGE);
        let (server, _, build) = uploading(&setup, road, beat);
        assert_eq!(build.join().unwrap(), Step::Ended(outcome.clone()));
        // The rest of the body never arrives, so it cannot be accepted.
        eventually("the upload ends", || server.broken() == 1);
        assert_eq!(server.count("finish"), 0);
        assert_eq!(setup.lines("builds"), 1);
    };
    thread::scope(|scope| {
        for (beat, outcome) in &cases {
            // Slow enough that the lease ends well before the last byte is sent.
            for road in [Road::Slow(50), Road::Stuck] {
                scope.spawn(move || check(road, *beat, outcome));
            }
        }
    });
}

#[test]
fn stopping_during_an_upload_is_prompt_and_submits_nothing() {
    let check = |road, how| {
        let setup = Setup::new(PRINTS).with_pdf(10 * LARGE);
        let (server, session, build) = uploading(&setup, road, ok);
        let new = Coordinator::new(|_| idle());
        let start = Instant::now();
        match how {
            "pause" => setup.worker.pause(session),
            "replace" => drop(setup.worker.enable(&new.pair).unwrap()),
            _ => setup.worker.shutdown(Duration::from_secs(8)),
        }
        assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
        assert!(start.elapsed() < ms(1500), "{how} {:?}", start.elapsed());
        assert_eq!(server.results(), ["poll", "pause"]);
        eventually("the upload ends", || server.broken() == 1);
        assert_eq!(server.count("finish"), 0);
    };
    thread::scope(|scope| {
        for road in [Road::Slow(25), Road::Stuck] {
            for how in ["pause", "replace", "shutdown"] {
                scope.spawn(move || check(road, how));
            }
        }
    });
}

#[test]
fn a_replaced_session_does_not_repeat_its_result() {
    let setup = Setup::timed(PRINTS, |t| t.retry = (ms(5000), ms(5000))).with_pdf(0);
    let old = Coordinator::faulty(clear, |request| {
        if request["op"] == "finish" {
            status(503)
        } else {
            plain(request)
        }
    });
    let new = Coordinator::new(|_| idle());
    let first = setup.worker.enable(&old.pair).unwrap();
    let build = setup.background(first);
    eventually("the first attempt", || {
        setup.logged("finish attempt 1 failed")
    });
    let second = setup.worker.enable(&new.pair).unwrap();
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.settled(second), Step::Available);
    assert_eq!(old.results(), ["poll", "finish", "pause"]);
    assert_eq!(new.results(), ["poll"]);
}

#[test]
fn stopping_does_not_wait_for_the_answer_to_a_result() {
    let setup = Setup::new(PRINTS).with_pdf(0);
    let server = Coordinator::faulty(clear, |request| {
        if request["op"] == "finish" {
            thread::sleep(ms(3000));
        }
        plain(request)
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the result arrives", || server.count("finish") == 1);
    let start = Instant::now();
    setup.worker.pause(session);
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert!(start.elapsed() < ms(1000));
}

// Polls and outages

#[test]
fn polling_backs_off_during_an_outage_and_recovers() {
    let mut server = Coordinator::new(accepting);
    let setup = Setup::timed(PRINTS, |t| t.poll = (ms(300), ms(600))).with_pdf(0);
    let session = setup.worker.enable(&server.pair).unwrap();
    server.stop();
    for failures in 1..=4 {
        let reason = failure(setup.tick(session));
        assert_eq!(reason, "Coordinator unreachable. Trying again soon.");
        // The delays are 300, 600, 600 and 600 ms, give or take a quarter.
        let calls = setup.lines("calls");
        for _ in 0..3 {
            assert_eq!(failure(setup.tick(session)), reason);
        }
        assert_eq!(
            setup.lines("calls"),
            calls,
            "contacted Docker while waiting"
        );
        let logged = format!("poll attempt {failures} failed");
        assert!(setup.logged(&logged));
        if failures < 4 {
            thread::sleep(ms(760));
        }
    }
    server.start();
    eventually("recovery", || match setup.tick(session) {
        Step::Ended(Outcome::Completed) => true,
        step => failure(step).is_empty(),
    });
    assert!(setup.logged("poll recovered after 4 failures"));
    // Nothing was assigned while the coordinator was away, so nothing is released.
    assert_eq!(server.results(), ["poll", "finish"]);
}

#[test]
fn a_job_whose_poll_response_was_lost_is_released_first() {
    for act in [
        (|| Act::Lost) as fn() -> Act,
        || Act::Cut,
        || status(500),
        || Act::Raw("<html>"),
    ] {
        let polls = counter();
        let server = Coordinator::faulty(clear, move |request| {
            if request["op"] == "poll" && polls() == 0 {
                act()
            } else {
                plain(request)
            }
        });
        let setup = Setup::new(PRINTS).with_pdf(0);
        let session = setup.worker.enable(&server.pair).unwrap();
        failure(setup.tick(session));
        thread::sleep(ms(130));
        assert_eq!(setup.tick(session), Step::Ended(Outcome::Completed));
        assert_eq!(server.results(), ["poll", "pause", "poll", "finish"]);
    }
}

/// What each pause asked for, without the session.
fn pauses(server: &Coordinator) -> Vec<Value> {
    let seen = lock(&server.seen);
    let pauses = seen.iter().filter(|r| r["op"] == "pause");
    pauses
        .map(|request| {
            let mut request = request.clone();
            let fields = request.as_object_mut().unwrap();
            assert!(named(&fields.remove("session").unwrap()));
            fields.remove("op");
            request
        })
        .collect()
}

/// The coordinator accepts only names of this form.
fn named(session: &Value) -> bool {
    let name = session.as_str().unwrap();
    name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

#[test]
fn a_job_is_handed_back_by_its_lease_and_with_the_reason() {
    let lease = |reason: Option<&str>| {
        let mut pause = json!({"id":"job","lease":"lease"});
        if let Some(reason) = reason {
            pause["reason"] = reason.into();
        }
        vec![pause]
    };
    // The user pauses.
    let server = Coordinator::new(accepting);
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the build runs", || running(&setup.dir));
    setup.worker.pause(session);
    build.join().unwrap();
    assert_eq!(pauses(&server), lease(Some("user")));
    assert_eq!(
        server.last("pause")["session"],
        server.last("poll")["session"]
    );
    // The computer fails.
    let server = Coordinator::new(accepting);
    let setup = Setup::new("exit 1");
    let session = setup.worker.enable(&server.pair).unwrap();
    setup.tick(session);
    assert_eq!(pauses(&server), lease(Some("machine")));
    // The result is refused, which may be the document's fault.
    let server = Coordinator::faulty(clear, |request| match request["op"].as_str() {
        Some("finish") => status(400),
        _ => plain(request),
    });
    let setup = Setup::new(PRINTS).with_pdf(0);
    let session = setup.worker.enable(&server.pair).unwrap();
    setup.tick(session);
    assert_eq!(pauses(&server), lease(None));
}

#[test]
fn a_late_release_of_a_lost_job_cannot_name_the_next_one() {
    // The first poll and the first pause are handled, but no answer arrives.
    let (polls, releases) = (counter(), counter());
    let server = Coordinator::faulty(clear, move |request| match request["op"].as_str() {
        Some("poll") if polls() == 0 => Act::Lost,
        Some("pause") if releases() == 0 => Act::Lost,
        _ => plain(request),
    });
    let setup = Setup::new(PRINTS).with_pdf(0);
    let session = setup.worker.enable(&server.pair).unwrap();
    eventually("a build", || {
        setup.tick(session) == Step::Ended(Outcome::Completed)
    });
    assert_eq!(
        server.results(),
        ["poll", "pause", "pause", "poll", "finish"]
    );
    assert_eq!(pauses(&server), [json!({}), json!({})]);
    let names: Vec<Value> = lock(&server.seen)
        .iter()
        .filter(|r| r["op"] == "poll" || r["op"] == "pause")
        .map(|r| r["session"].clone())
        .collect();
    assert!(names[..3].iter().all(|name| *name == names[0]));
    assert_ne!(names[3], names[0]);
}

#[test]
fn an_idle_pause_is_reported_once_and_only_after_asking_for_work() {
    let server = Coordinator::new(|_| idle());
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    setup.worker.pause(session);
    assert!(server.ops().is_empty());
    let session = setup.worker.enable(&server.pair).unwrap();
    assert_eq!(setup.tick(session), Step::Available);
    setup.worker.pause(session);
    setup.worker.pause(session);
    setup.tick(session);
    assert_eq!(server.ops(), ["poll", "pause"]);
    assert_eq!(pauses(&server), [json!({"reason":"user"})]);
}

#[test]
fn a_refused_poll_ends_only_what_it_concerns() {
    // The lease went while the files were loaded. The session goes on.
    let polls = counter();
    let server = Coordinator::new(move |_| {
        if polls() == 0 {
            (409, json!({}))
        } else {
            idle()
        }
    });
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    assert_eq!(setup.tick(session), Step::Ended(Outcome::LeaseLost));
    assert_eq!(setup.tick(session), Step::Available);
    // Without access there is no reason to go on.
    let server = Coordinator::new(|_| (403, json!({})));
    let session = setup.worker.enable(&server.pair).unwrap();
    let denied = Step::Ended(Outcome::AccessDenied);
    assert_eq!(setup.tick(session), denied);
    assert_eq!(denied.report()["state"], "denied");
    assert_eq!(setup.tick(session), Step::Ended(Outcome::Stopped));
    assert_eq!(server.ops(), ["poll"]);
}

/// A coordinator whose job stops arriving after the first file name.
fn trickling() -> (Coordinator, mpsc::Sender<()>) {
    let (resume, signal) = mpsc::channel();
    let signal = Mutex::new(Some(signal));
    let server = Coordinator::faulty(clear, move |request| {
        if request["op"] != "poll" {
            return ok();
        }
        let head = r#"{"job":{"id":"job","lease":"lease","engine":"pdflatex","files":[{"path":"main.tex","#;
        let rest = r#""data":"YQ=="}]}}"#;
        Act::Slow(head.into(), lock(&signal).take().unwrap(), rest.into())
    });
    (server, resume)
}

#[test]
fn a_lease_is_renewed_while_its_files_are_still_arriving() {
    let setup = Setup::timed(PRINTS, |t| t.window = ms(500)).with_pdf(0);
    let (server, resume) = trickling();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    // Longer than the lease would last by itself.
    thread::sleep(ms(1000));
    assert!(server.count("beat") > 5);
    resume.send(()).unwrap();
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Completed));
}

#[test]
fn stopping_while_a_job_arrives_releases_it() {
    let setup = Setup::new(PRINTS).with_pdf(0);
    let (server, _resume) = trickling();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("a heartbeat", || server.count("beat") > 0);
    let start = Instant::now();
    setup.worker.pause(session);
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert!(start.elapsed() < ms(1000));
    assert_eq!(server.results(), ["poll", "pause"]);
    assert_eq!(setup.lines("builds"), 0);
}

#[test]
fn a_build_survives_a_short_restart_but_not_the_end_of_its_lease() {
    for short in [true, false] {
        let setup = Setup::timed(WAITS, |t| t.window = ms(1500)).with_pdf(0);
        let mut server = Coordinator::new(accepting);
        let session = setup.worker.enable(&server.pair).unwrap();
        let build = setup.background(session);
        eventually("the build runs", || running(&setup.dir));
        server.stop();
        eventually("a failure", || setup.logged("no connection"));
        if short {
            server.start();
            eventually("recovery", || setup.logged("heartbeat recovered"));
            setup.set("go", "");
            assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Completed));
            assert_eq!(server.results(), ["poll", "finish"]);
        } else {
            let reason = failure(build.join().unwrap());
            assert_eq!(reason, "Coordinator unreachable. Build stopped.");
            // The result would be ready now, but the lease is gone.
            setup.set("go", "");
            server.start();
            thread::sleep(ms(200));
            assert_eq!(server.count("finish"), 0);
        }
        assert_eq!(setup.lines("builds"), 1);
    }
}

#[test]
fn diagnostics_name_the_failure_and_nothing_private() {
    let setup = Setup::new(PRINTS);
    setup.set("result", r#"{"log":"private log","pdf":"JVBERi0="}"#);
    let acts = counter();
    let server = Coordinator::faulty(clear, move |request| match acts() {
        0 => status(503),
        1 | 2 => plain(request),
        _ if request["op"] == "finish" => status(503),
        _ => plain(request),
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    failure(setup.tick(session));
    thread::sleep(ms(130));
    assert_eq!(setup.tick(session), Step::Ended(Outcome::Unconfirmed));
    let log = lock(&setup.log).join("\n");
    for expected in [
        "poll attempt 1 failed: HTTP 503; next in",
        "poll recovered after 1 failures",
        "finish attempt 1 failed: HTTP 503; lease safe for",
        "giving up",
    ] {
        assert!(log.contains(expected), "{expected} not in\n{log}");
    }
    let (origin, key) = server.pair.split_once('#').unwrap();
    for private in [
        origin,
        key,
        "Bearer",
        "private log",
        "JVBER",
        "YQ==",
        "main.tex",
    ] {
        assert!(!log.contains(private), "{private} in\n{log}");
    }
}

#[test]
fn a_lease_counts_from_the_poll_and_not_from_its_response() {
    let setup = Setup::timed("exec sleep 30", |t| t.window = ms(1200));
    let server = Coordinator::faulty(clear, |request| match request["op"].as_str() {
        Some("poll") => {
            thread::sleep(ms(800));
            offer()
        }
        Some("beat") => status(503),
        _ => ok(),
    });
    let session = setup.worker.enable(&server.pair).unwrap();
    let start = Instant::now();
    failure(setup.tick(session));
    // Counting from the response would take 2000 ms.
    assert!(start.elapsed() < ms(1800), "{:?}", start.elapsed());
}

/// A worker for `scripts/worker-e2e.ts`: the production limits, real Docker and
/// whichever coordinator the pairing code names. It polls like the interface
/// does, prints every step and pauses when its input closes.
#[test]
#[ignore = "run by scripts/worker-e2e.ts"]
fn drives_a_real_worker() {
    let pair = std::env::var("KRAB_E2E_PAIR").expect("KRAB_E2E_PAIR");
    let worker = Arc::new(Worker {
        machine: crate::isolation::integration::cool(),
        ..Worker::default()
    });
    let session = worker.enable(&pair).unwrap();
    let paused = worker.clone();
    thread::spawn(move || {
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        paused.pause(session);
    });
    loop {
        let step = worker.tick(session).report();
        println!("\nSTEP {step}");
        let state = step["state"].as_str().unwrap();
        if [
            "completed",
            "compilation-failed",
            "stopped",
            "revoked",
            "denied",
        ]
        .contains(&state)
        {
            break;
        }
        thread::sleep(ms(5000));
    }
    eventually("containers are removed", || worker.machine.idle());
}

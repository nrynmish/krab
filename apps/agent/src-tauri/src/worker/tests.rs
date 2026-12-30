//! The real HTTP client and sandbox launcher, against a coordinator on loopback
//! and a shell script in place of Docker.
use super::*;
use crate::isolation::{eventually, fake};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
};

type Reply = (u16, Value);

/// What happens to a request that has been read in full.
enum Act {
    Reply(u16, Value),
    /// Handled, but the connection closes before the response.
    Lost,
    /// A success status whose body is cut off.
    Cut,
    Raw(&'static str),
    /// The start of a response at once, the rest after a signal.
    Slow(String, mpsc::Receiver<()>, String),
}

/// What happens to a request while its body arrives.
#[derive(Clone, Copy, PartialEq)]
enum Road {
    Clear,
    /// The connection is reset after half of the body.
    Reset,
    /// The start of the body is read and then nothing more.
    Stuck,
    /// Each 64 KiB takes this many milliseconds. Reading in small parts keeps
    /// the system from buffering the whole body, which would complete it.
    Slow(u64),
}

type Handler = dyn Fn(&Value) -> Act + Send + Sync;
type Roads = dyn Fn(usize) -> Road + Send + Sync;

struct Coordinator {
    pair: String,
    seen: Arc<Mutex<Vec<Value>>>,
    /// The Authorization headers of these requests.
    keys: Arc<Mutex<Vec<String>>>,
    /// Requests whose body never arrived in full.
    broken: Arc<Mutex<usize>>,
    handler: Arc<Handler>,
    roads: Arc<Roads>,
    address: SocketAddr,
    running: Option<(Arc<AtomicBool>, thread::JoinHandle<()>)>,
}

impl Coordinator {
    fn new(reply: impl Fn(&Value) -> Reply + Send + Sync + 'static) -> Self {
        Self::faulty(
            |_| Road::Clear,
            move |request| {
                let (status, body) = reply(request);
                Act::Reply(status, body)
            },
        )
    }

    /// `roads` decides by body size, before the operation is known.
    fn faulty(
        roads: impl Fn(usize) -> Road + Send + Sync + 'static,
        handler: impl Fn(&Value) -> Act + Send + Sync + 'static,
    ) -> Self {
        let mut server = Self {
            pair: String::new(),
            seen: Default::default(),
            keys: Default::default(),
            broken: Default::default(),
            handler: Arc::new(handler),
            roads: Arc::new(roads),
            address: "127.0.0.1:0".parse().unwrap(),
            running: None,
        };
        server.start();
        server.pair = format!("http://{}#{}", server.address, "k".repeat(43));
        server
    }

    /// Listen on the same port as before.
    fn start(&mut self) {
        let listener = TcpListener::bind(self.address).unwrap();
        self.address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let (seen, broken) = (self.seen.clone(), self.broken.clone());
        let keys = self.keys.clone();
        let (handler, roads) = (self.handler.clone(), self.roads.clone());
        let accept = move || {
            for stream in listener.incoming().flatten() {
                if stopped.load(Ordering::SeqCst) {
                    return;
                }
                let (seen, broken) = (seen.clone(), broken.clone());
                let keys = keys.clone();
                let (handler, roads) = (handler.clone(), roads.clone());
                thread::spawn(move || match read(&stream, &*roads) {
                    Some((request, key)) => {
                        lock(&seen).push(request.clone());
                        lock(&keys).push(key);
                        write(stream, handler(&request));
                    }
                    None => *lock(&broken) += 1,
                });
            }
        };
        self.running = Some((stop, thread::spawn(accept)));
    }

    /// Refuse connections.
    fn stop(&mut self) {
        if let Some((stop, thread)) = self.running.take() {
            stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(self.address);
            thread.join().unwrap();
        }
    }

    fn count(&self, op: &str) -> usize {
        lock(&self.seen).iter().filter(|r| r["op"] == op).count()
    }

    fn broken(&self) -> usize {
        *lock(&self.broken)
    }

    /// Operations in order, with a run of heartbeats shown once.
    fn ops(&self) -> Vec<String> {
        let seen = lock(&self.seen);
        let mut ops: Vec<String> = seen
            .iter()
            .map(|r| r["op"].as_str().unwrap().into())
            .collect();
        ops.dedup_by(|a, b| a == b && a == "beat");
        ops
    }

    /// The same without heartbeats, whose number depends on timing.
    fn results(&self) -> Vec<String> {
        self.ops().into_iter().filter(|op| op != "beat").collect()
    }

    fn last(&self, op: &str) -> Value {
        let seen = lock(&self.seen);
        seen.iter().rfind(|r| r["op"] == op).unwrap().clone()
    }
}

impl Drop for Coordinator {
    fn drop(&mut self) {
        self.stop();
    }
}

fn read(stream: &TcpStream, roads: &Roads) -> Option<(Value, String)> {
    let mut reader = BufReader::new(stream);
    let (mut length, mut key) = (0, String::new());
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        if line.trim().is_empty() {
            break;
        }
        if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap();
        }
        if line.to_lowercase().starts_with("authorization:") {
            key = line["authorization:".len()..].trim().into();
        }
    }
    let road = roads(length);
    let mut body = vec![0; length];
    match road {
        Road::Clear => reader.read_exact(&mut body).ok()?,
        Road::Reset => {
            // Closing a socket with unread data resets the connection.
            reader.read_exact(&mut body[..length / 2]).ok()?;
            return None;
        }
        Road::Stuck => {
            let start = length.min(64 * 1024);
            reader.read_exact(&mut body[..start]).ok()?;
            // Longer than any test needs to give up on the upload.
            thread::sleep(Duration::from_millis(3000));
            reader.read_exact(&mut body[start..]).ok()?;
        }
        Road::Slow(pause) => {
            for part in body.chunks_mut(64 * 1024) {
                reader.read_exact(part).ok()?;
                thread::sleep(Duration::from_millis(pause));
            }
        }
    }
    Some((serde_json::from_slice(&body).ok()?, key))
}

fn write(mut stream: TcpStream, act: Act) {
    let head = |status: u16, length: usize| {
        format!(
            "HTTP/1.1 {status} Test\r\ncontent-type: application/json\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n"
        )
    };
    let whole = |status, body: &str| head(status, body.len()) + body;
    let _ = match act {
        Act::Reply(status, body) => stream.write_all(whole(status, &body.to_string()).as_bytes()),
        Act::Lost => Ok(()),
        Act::Cut => stream.write_all((head(200, 100) + r#"{"job":"#).as_bytes()),
        Act::Raw(body) => stream.write_all(whole(200, body).as_bytes()),
        Act::Slow(start, signal, rest) => stream
            .write_all((head(200, start.len() + rest.len()) + &start).as_bytes())
            .and_then(|_| {
                let _ = signal.recv();
                stream.write_all(rest.as_bytes())
            }),
    };
}

fn job(data: &str) -> Reply {
    let files = json!([{"path":"main.tex","data":data}]);
    (
        200,
        json!({"job":{"id":"job","lease":"lease","engine":"pdflatex","files":files}}),
    )
}

/// What only a coordinator says, and only about a key that was taken back.
fn gone() -> Reply {
    (410, json!({"error":"Worker revoked","code":"revoked"}))
}

fn idle() -> Reply {
    (200, json!({"job":null}))
}

/// Offers a job on every poll and accepts everything else.
fn accepting(request: &Value) -> Reply {
    if request["op"] == "poll" {
        job("YQ==")
    } else {
        idle()
    }
}

/// Offers a job, then answers one operation with an error. Heartbeats count
/// only once the build is running.
fn failing(op: &'static str, status: u16, dir: PathBuf) -> impl Fn(&Value) -> Reply {
    refusing(op, (status, json!({})), dir)
}

fn refusing(op: &'static str, reply: Reply, dir: PathBuf) -> impl Fn(&Value) -> Reply {
    move |request| {
        if request["op"] == op && (op != "beat" || running(&dir)) {
            reply.clone()
        } else {
            accepting(request)
        }
    }
}

fn running(dir: &Path) -> bool {
    dir.join("builds").exists()
}

struct Setup {
    worker: Arc<Worker>,
    dir: PathBuf,
    log: Arc<Mutex<Vec<String>>>,
}

impl Setup {
    /// `build` is the script's behavior for a build container.
    fn new(build: &str) -> Self {
        Self::timed(build, |_| {})
    }

    fn timed(build: &str, adjust: impl FnOnce(&mut Timing)) -> Self {
        let (machine, dir) = fake(build);
        let (ms, log) = (Duration::from_millis, Arc::new(Mutex::new(Vec::new())));
        let mut timing = Timing {
            window: ms(10_000),
            renew: ms(20),
            beat: ms(2000),
            retry: (ms(5), ms(20)),
            poll: (ms(100), ms(400)),
            patience: (ms(1000), 3),
            connect: ms(1000),
            stall: ms(2000),
            reply: ms(5000),
            transfer: ms(20_000),
            attempts: 6,
            deliver: ms(20_000),
            release: ms(4000),
        };
        adjust(&mut timing);
        let lines = log.clone();
        let worker = Worker {
            machine,
            free_mib: || 8192,
            timing,
            log: Arc::new(move |line| lock(&lines).push(line.to_owned())),
            ..Worker::default()
        };
        Self {
            worker: Arc::new(worker),
            dir,
            log,
        }
    }

    fn running() -> Self {
        Self::new("exec sleep 30")
    }

    fn set(&self, file: &str, text: &str) {
        fs::write(self.dir.join(file), text).unwrap();
    }

    fn clear(&self, file: &str) {
        fs::remove_file(self.dir.join(file)).unwrap();
    }

    fn lines(&self, file: &str) -> usize {
        let text = fs::read_to_string(self.dir.join(file)).unwrap_or_default();
        text.lines().count()
    }

    fn tick(&self, session: u64) -> Step {
        let step = self.worker.tick(session);
        self.free(&step);
        step
    }

    fn free(&self, step: &Step) {
        let busy = self.worker.busy.load(Ordering::SeqCst);
        assert!(!busy, "busy after {step:?}");
    }

    /// Tick once Docker has removed the container of the previous build.
    fn settled(&self, session: u64) -> Step {
        eventually("containers are removed", || self.worker.machine.idle());
        self.tick(session)
    }

    fn background(&self, session: u64) -> thread::JoinHandle<Step> {
        let worker = self.worker.clone();
        thread::spawn(move || worker.tick(session))
    }
}

impl Drop for Setup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn machine_failure(step: Step) -> String {
    match step {
        Step::Ended(Outcome::MachineFailure(reason)) => reason,
        other => panic!("expected a machine failure, got {other:?}"),
    }
}

#[test]
fn success_and_latex_errors_are_reported_with_their_logs() {
    for (output, pdf, outcome) in [
        (
            r#"{"log":"fine","pdf":"JVBERi0="}"#,
            json!("JVBERi0="),
            Outcome::Completed,
        ),
        (
            r#"{"log":"! Undefined control sequence."}"#,
            Value::Null,
            Outcome::CompilationFailed,
        ),
        (
            r#"{"log":"Build timed out"}"#,
            Value::Null,
            Outcome::CompilationFailed,
        ),
    ] {
        let server = Coordinator::new(accepting);
        let setup = Setup::new(&format!("echo '{output}'"));
        let session = setup.worker.enable(&server.pair).unwrap();
        assert_eq!(setup.tick(session), Step::Ended(outcome));
        assert_eq!(server.results(), ["poll", "finish"]);
        let finish = server.last("finish");
        let expected: Value = serde_json::from_str(output).unwrap();
        assert_eq!(finish["log"], expected["log"]);
        assert_eq!(finish["pdf"], pdf);
        assert_eq!(
            (&finish["id"], &finish["lease"]),
            (&json!("job"), &json!("lease"))
        );
    }
}

#[test]
fn invalid_inputs_fail_the_build_without_starting_a_container() {
    let server = Coordinator::new(|r| if r["op"] == "poll" { job("?") } else { idle() });
    let setup = Setup::new("exit 1");
    let session = setup.worker.enable(&server.pair).unwrap();
    assert_eq!(setup.tick(session), Step::Ended(Outcome::CompilationFailed));
    assert!(server.last("finish")["log"]
        .as_str()
        .unwrap()
        .contains("base64"));
    assert_eq!(setup.lines("builds"), 0);
}

#[test]
fn an_unhealthy_docker_leaves_queued_jobs_alone_until_it_recovers() {
    let server = Coordinator::new(accepting);
    let setup = Setup::new(r#"echo '{"log":"ok"}'"#);
    let session = setup.worker.enable(&server.pair).unwrap();
    for (file, error, shown) in [
        (
            "down",
            "failed to connect to the docker API",
            "Docker is unavailable",
        ),
        (
            "down",
            "Error response from daemon: No such image: x",
            "Install the managed TeX Live image",
        ),
        ("hang", "", "did not respond"),
    ] {
        setup.set(file, error);
        for _ in 0..2 {
            match setup.tick(session) {
                Step::Waiting(message) => assert!(message.contains(shown), "{message}"),
                other => panic!("{other:?}"),
            }
        }
        setup.clear(file);
    }
    assert!(server.ops().is_empty());
    assert_eq!(setup.tick(session), Step::Ended(Outcome::CompilationFailed));
}

#[test]
fn docker_failures_during_a_build_release_the_job_and_pause_polling() {
    for (build, shown) in [
        // Docker stops, or the image disappears, between the check and the launch.
        ("echo gone > $0/down; exit 1", "Docker is unavailable"),
        (
            "echo No such image > $0/down; exit 125",
            "Install the managed TeX Live image",
        ),
        ("echo gone > $0/down; echo truncated", "invalid output"),
    ] {
        let server = Coordinator::new(accepting);
        let setup = Setup::new(build);
        let session = setup.worker.enable(&server.pair).unwrap();
        let reason = machine_failure(setup.tick(session));
        assert!(reason.contains(shown), "{reason}");
        assert_eq!(server.results(), ["poll", "pause"]);
        for _ in 0..3 {
            assert!(matches!(setup.tick(session), Step::Waiting(_)));
        }
        assert_eq!(server.results(), ["poll", "pause"]);
        setup.clear("down");
        machine_failure(setup.settled(session));
        assert_eq!(server.results(), ["poll", "pause", "poll", "pause"]);
    }
}

#[test]
fn a_launch_failure_requires_a_successful_launch_before_the_next_poll() {
    let server = Coordinator::new(accepting);
    // The daemon and image stay healthy, but containers no longer start.
    let setup = Setup::new(r#"touch "$0/taken"; exit 125"#);
    let session = setup.worker.enable(&server.pair).unwrap();
    assert!(machine_failure(setup.tick(session)).contains("could not run"));
    for _ in 0..3 {
        match setup.settled(session) {
            Step::Waiting(message) => assert!(message.contains("could not run"), "{message}"),
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(server.results(), ["poll", "pause"]);
    setup.clear("taken");
    machine_failure(setup.settled(session));
    assert_eq!(server.results(), ["poll", "pause", "poll", "pause"]);
}

#[test]
fn a_docker_that_stops_answering_during_a_build_cannot_hold_the_worker() {
    let server = Coordinator::new(accepting);
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the build runs", || running(&setup.dir));
    setup.set("hang", "");
    let start = Instant::now();
    setup.worker.pause(session);
    let step = build.join().unwrap();
    assert_eq!(step, Step::Ended(Outcome::Stopped));
    assert!(start.elapsed() < Duration::from_secs(2));
    setup.free(&step);
    assert_eq!(server.results(), ["poll", "pause"]);
}

#[test]
fn overheating_releases_the_job_and_waits_for_the_computer_to_cool() {
    let server = Coordinator::new(accepting);
    let setup = Setup::new("echo 85000 > $0/thermal_zone0/temp; exec sleep 30");
    let session = setup.worker.enable(&server.pair).unwrap();
    assert_eq!(
        machine_failure(setup.tick(session)),
        "The computer is too hot."
    );
    assert_eq!(
        setup.settled(session),
        Step::Waiting("Waiting for resources".into())
    );
    assert_eq!(setup.lines("removed"), 1);
    assert_eq!(server.results(), ["poll", "pause"]);
}

#[test]
fn a_revocation_is_reported_while_polling_building_releasing_or_finishing() {
    for (op, build, ops) in [
        ("poll", "exit 1", vec!["poll"]),
        ("beat", "exec sleep 30", vec!["poll"]),
        ("pause", "exit 1", vec!["poll", "pause"]),
        ("finish", r#"echo '{"log":"ok"}'"#, vec!["poll", "finish"]),
    ] {
        let setup = Setup::new(build);
        let server = Coordinator::new(refusing(op, gone(), setup.dir.clone()));
        let session = setup.worker.enable(&server.pair).unwrap();
        let revoked = Step::Ended(Outcome::PairingRevoked);
        assert_eq!(setup.tick(session), revoked, "{op}");
        assert_eq!(revoked.report()["state"], "revoked");
        assert!(revoked.report()["message"]
            .as_str()
            .unwrap()
            .starts_with("Pairing revoked"));
        // The credential is gone, so the coordinator is not contacted again.
        assert!(lock(&setup.worker.current).is_none());
        assert_eq!(setup.settled(session), Step::Ended(Outcome::Stopped));
        assert_eq!(server.results(), ops);
        assert_eq!(setup.lines("removed"), usize::from(op == "beat"));
    }
}

#[test]
fn a_lost_lease_and_an_unreachable_coordinator_are_told_apart() {
    let lost = Outcome::LeaseLost;
    let silent =
        Outcome::CoordinatorFailure("Coordinator not responding (HTTP 503). Build stopped.".into());
    for (status, outcome, after) in [
        (409, lost, vec!["poll"]),
        (503, silent, vec!["poll", "pause"]),
    ] {
        let setup = Setup::timed("exec sleep 30", |t| t.window = Duration::from_millis(500));
        let server = Coordinator::new(failing("beat", status, setup.dir.clone()));
        let session = setup.worker.enable(&server.pair).unwrap();
        assert_eq!(setup.tick(session), Step::Ended(outcome));
        assert_eq!(server.results(), after);
        eventually("removal", || setup.lines("removed") == 1);
    }
    let setup = Setup::new(r#"echo '{"log":"ok","pdf":"JVBERi0="}'"#);
    let server = Coordinator::new(failing("finish", 409, setup.dir.clone()));
    let session = setup.worker.enable(&server.pair).unwrap();
    assert_eq!(setup.tick(session), Step::Ended(Outcome::LeaseLost));
}

/// A coordinator that holds the heartbeat of a running build until told to answer.
fn held(
    (status, body): Reply,
    dir: PathBuf,
) -> (Coordinator, mpsc::Receiver<()>, mpsc::Sender<()>) {
    let (arrived, beat) = mpsc::channel();
    let (answer, wait) = mpsc::channel::<()>();
    let (arrived, wait) = (Mutex::new(arrived), Mutex::new(wait));
    let server = Coordinator::new(move |request| {
        if request["op"] != "beat" || !running(&dir) {
            return accepting(request);
        }
        let _ = lock(&arrived).send(());
        let _ = lock(&wait).recv();
        (status, body.clone())
    });
    (server, beat, answer)
}

#[test]
fn a_late_heartbeat_reply_cannot_affect_a_newer_session() {
    let plain = [401, 403, 409, 410, 503, 200].map(|status| (status, json!({"job":null})));
    for reply in plain.into_iter().chain([gone()]) {
        let status = reply.0;
        let setup = Setup::running();
        let (old, beat, answer) = held(reply, setup.dir.clone());
        let new = Coordinator::new(|_| idle());
        let first = setup.worker.enable(&old.pair).unwrap();
        let build = setup.background(first);
        beat.recv().unwrap();
        // The user disconnects and pairs again while the old response is pending.
        setup.worker.pause(first);
        let second = setup.worker.enable(&new.pair).unwrap();
        assert_ne!(first, second);
        // The pending heartbeat does not hold up stopping the build.
        assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
        assert_eq!(setup.settled(second), Step::Available);
        answer.send(()).unwrap();
        for _ in 0..3 {
            thread::sleep(Duration::from_millis(30));
            assert_eq!(setup.tick(second), Step::Available, "{status}");
        }
        assert_eq!(setup.lines("removed"), 1);
        assert_eq!(old.count("finish") + new.count("finish"), 0);
    }
}

#[test]
fn a_new_session_waits_while_the_previous_build_is_released() {
    // Hold the release, which happens after the container has been stopped.
    let (arrived, release) = mpsc::channel();
    let (answer, wait) = mpsc::channel::<()>();
    let (arrived, wait) = (Mutex::new(arrived), Mutex::new(wait));
    let old = Coordinator::new(move |request| {
        if request["op"] == "pause" {
            let _ = lock(&arrived).send(());
            let _ = lock(&wait).recv();
        }
        accepting(request)
    });
    let new = Coordinator::new(|_| idle());
    let setup = Setup::running();
    let first = setup.worker.enable(&old.pair).unwrap();
    let build = setup.background(first);
    eventually("the build runs", || running(&setup.dir));
    let second = setup.worker.enable(&new.pair).unwrap();
    release.recv().unwrap();
    let waiting = Step::Waiting("Waiting for previous build".into());
    assert_eq!(setup.worker.tick(second), waiting);
    answer.send(()).unwrap();
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.settled(second), Step::Available);
}

#[test]
fn a_revoked_pairing_can_be_replaced() {
    let setup = Setup::new(r#"echo '{"log":"ok","pdf":"JVBERi0="}'"#);
    let old = Coordinator::new(refusing("poll", gone(), setup.dir.clone()));
    let new = Coordinator::new(accepting);
    let first = setup.worker.enable(&old.pair).unwrap();
    assert_eq!(setup.tick(first), Step::Ended(Outcome::PairingRevoked));
    let second = setup.worker.enable(&new.pair).unwrap();
    // Late commands from the revoked session change nothing.
    setup.worker.pause(first);
    assert_eq!(setup.tick(first), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.tick(second), Step::Ended(Outcome::Completed));
    assert_eq!(old.results(), ["poll"]);
    assert_eq!(new.results(), ["poll", "finish"]);
}

#[test]
fn disconnecting_stops_the_build_and_retires_the_session() {
    let server = Coordinator::new(accepting);
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the build runs", || running(&setup.dir));
    setup.worker.pause(session);
    assert!(lock(&setup.worker.current).is_none());
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert_eq!(server.results(), ["poll", "pause"]);
    assert_eq!(setup.settled(session), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.lines("removed"), 1);
    assert_eq!(server.results(), ["poll", "pause"]);
}

#[test]
fn a_rapid_reconnect_stops_the_old_build_and_ignores_its_stale_commands() {
    let old = Coordinator::new(accepting);
    let new = Coordinator::new(|_| idle());
    let setup = Setup::running();
    let first = setup.worker.enable(&old.pair).unwrap();
    let build = setup.background(first);
    eventually("the build runs", || running(&setup.dir));
    // Reconnecting is enough, even if the pause never arrived.
    let second = setup.worker.enable(&new.pair).unwrap();
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert_eq!(old.results(), ["poll", "pause"]);
    // Commands still in flight from the old session change nothing.
    setup.worker.pause(first);
    assert_eq!(setup.tick(first), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.settled(second), Step::Available);
    assert_eq!(new.results(), ["poll"]);
    assert_eq!(old.results(), ["poll", "pause"]);
}

#[test]
fn a_failed_activation_cannot_poll_or_revive_the_previous_session() {
    let server = Coordinator::new(accepting);
    let setup = Setup::new("exit 1");
    let first = setup.worker.enable(&server.pair).unwrap();
    setup.set("down", "failed to connect");
    assert_eq!(
        setup.worker.enable(&server.pair),
        Err("Docker is unavailable.".into())
    );
    setup.clear("down");
    assert_eq!(setup.tick(first), Step::Ended(Outcome::Stopped));
    assert_eq!(setup.tick(first + 1), Step::Ended(Outcome::Stopped));
    assert!(server.ops().is_empty());
}

#[test]
fn shutdown_releases_the_job_and_removes_the_container() {
    let server = Coordinator::new(accepting);
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the build runs", || running(&setup.dir));
    setup.worker.shutdown(Duration::from_secs(8));
    // Everything is done by the time the application exits.
    assert_eq!(server.results(), ["poll", "pause"]);
    assert_eq!(setup.lines("removed"), 1);
    assert!(setup.worker.machine.idle());
    assert_eq!(build.join().unwrap(), Step::Ended(Outcome::Stopped));
    assert!(setup.worker.enable(&server.pair).is_err());
    assert_eq!(setup.lines("builds"), 1);
}

#[test]
fn shutdown_does_not_wait_for_a_docker_that_stopped_answering() {
    let server = Coordinator::new(accepting);
    let setup = Setup::running();
    let session = setup.worker.enable(&server.pair).unwrap();
    let build = setup.background(session);
    eventually("the build runs", || running(&setup.dir));
    setup.set("hang", "");
    let start = Instant::now();
    setup.worker.shutdown(Duration::from_millis(500));
    assert!(start.elapsed() < Duration::from_secs(1));
    build.join().unwrap();
}

#[test]
fn a_panic_clears_the_busy_flag() {
    let server = Coordinator::new(|_| idle());
    let mut setup = Setup::new("exit 1");
    let session = setup.worker.enable(&server.pair).unwrap();
    let worker = Arc::get_mut(&mut setup.worker).unwrap();
    worker.free_mib = || panic!("expected by this test");
    assert!(catch_unwind(AssertUnwindSafe(|| worker.tick(session))).is_err());
    assert!(!worker.busy.load(Ordering::SeqCst));
    worker.free_mib = || 8192;
    assert_eq!(setup.tick(session), Step::Available);
}

mod faults;
mod pairing;

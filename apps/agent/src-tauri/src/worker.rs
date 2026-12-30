mod coordinator;
mod lease;
mod pairing;

pub use pairing::Agent;

use crate::{
    input_limits,
    isolation::{lock, Failure, Machine},
};
use coordinator::{backoff, random, unique, Connection, Event, Events, Fault, Transfer};
use lease::{Heartbeat, Lease, Moment, Standing};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// How often a waiting thread checks whether it should stop.
const POLL: Duration = Duration::from_millis(50);

/// Time limits for requests. Tests shorten them.
#[derive(Clone)]
pub struct Timing {
    /// How long to rely on a lease after requesting it. The coordinator grants
    /// 30 seconds. The rest is for stopping the container.
    window: Duration,
    /// Between renewals.
    renew: Duration,
    /// Longest wait for one renewal.
    beat: Duration,
    /// First and longest delay before repeating a renewal or a result.
    retry: (Duration, Duration),
    /// The same for asking for work.
    poll: (Duration, Duration),
    /// How long to ask a coordinator that does not know this computer, and how
    /// often at least. Long enough for one version to replace another.
    patience: (Duration, u32),
    connect: Duration,
    /// Longest pause in a transfer.
    stall: Duration,
    /// Longest wait for the answer to a result. It includes data still leaving
    /// the socket's buffer and storing the PDF, which may take 20 seconds.
    reply: Duration,
    /// Longest single transfer, however steady.
    transfer: Duration,
    /// Limits on delivering one result.
    attempts: u32,
    deliver: Duration,
    /// Handing a job back. Short, because a new session waits for it.
    release: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        let seconds = Duration::from_secs;
        Self {
            window: seconds(25),
            renew: seconds(7),
            beat: seconds(8),
            retry: (Duration::from_millis(500), seconds(3)),
            poll: (seconds(5), seconds(60)),
            patience: (seconds(300), 5),
            connect: seconds(5),
            stall: seconds(15),
            reply: seconds(45),
            transfer: seconds(300),
            attempts: 6,
            deliver: seconds(300),
            release: seconds(4),
        }
    }
}

/// How a claimed build, or the session behind it, ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// The coordinator accepted a PDF.
    Completed,
    /// The document did not compile and the coordinator accepted the log.
    CompilationFailed,
    /// This computer could not run the build. The job was released.
    MachineFailure(String),
    /// The user paused or disconnected.
    Stopped,
    /// The build was cancelled, expired or given to another worker.
    LeaseLost,
    /// Somebody took the credential back. The only reason to forget it.
    PairingRevoked,
    /// The coordinator kept saying that it does not know the credential.
    Unrecognized,
    /// The server kept answering unlike a coordinator of this version.
    Incompatible,
    /// The coordinator does not let this worker in.
    AccessDenied,
    /// A request did not get through or was not understood. A build in progress
    /// was given up and its result, if any, was not accepted.
    CoordinatorFailure(String),
    /// The result was sent in full, but the coordinator never confirmed it and
    /// could not be asked.
    Unconfirmed,
}

#[derive(Debug, PartialEq)]
pub enum Step {
    Available,
    Waiting(String),
    Ended(Outcome),
}

impl Step {
    /// The interface acts on `state` and shows `message`.
    pub fn report(&self) -> Value {
        let (state, message) = match self {
            Step::Available => ("available", "Available for builds".into()),
            Step::Waiting(reason) => ("waiting", reason.clone()),
            Step::Ended(outcome) => match outcome {
                Outcome::Completed => ("completed", "Build completed".into()),
                Outcome::CompilationFailed => (
                    "compilation-failed",
                    "Document did not compile. Log sent to the project.".into(),
                ),
                Outcome::MachineFailure(reason) => (
                    "machine-failure",
                    format!("{} Build released.", problem(reason)),
                ),
                Outcome::Stopped => ("stopped", "Paused".into()),
                Outcome::LeaseLost => ("lease-lost", "Build cancelled or reassigned".into()),
                Outcome::PairingRevoked => (
                    "revoked",
                    "Pairing revoked. Enter a new pairing code.".into(),
                ),
                Outcome::Unrecognized => ("unrecognized", format!("{UNRECOGNIZED} {KEPT}")),
                Outcome::Incompatible => ("incompatible", format!("{INCOMPATIBLE} {KEPT}")),
                Outcome::AccessDenied => (
                    "denied",
                    "Access denied by the coordinator. Resume to try again.".into(),
                ),
                Outcome::CoordinatorFailure(reason) => ("coordinator-failure", reason.clone()),
                Outcome::Unconfirmed => (
                    "unconfirmed",
                    "Result sent but not confirmed. Check the build in the project.".into(),
                ),
            },
        };
        json!({"state":state,"message":message})
    }
}

const UNRECOGNIZED: &str = "The server does not recognize this computer.";
const INCOMPATIBLE: &str = "The server does not answer like KRAB, or is too old for this app.";
const KEPT: &str =
    "The pairing is kept. Resume later. If this stays, disconnect and connect again.";

fn problem(reason: &str) -> String {
    format!("Problem on this computer: {reason}")
}

/// One activation of one pairing. Work holds the session that started it, so
/// late responses can only end that session.
struct Session {
    id: u64,
    server: Connection,
    /// What the coordinator knows this session by. It is replaced after a job
    /// was lost on its way here, so that a late request to hand that job back
    /// cannot reach the next one.
    name: Mutex<String>,
    /// The coordinator has been asked for work and not yet told of a pause.
    announced: AtomicBool,
    /// Set once, by whatever ended the session first.
    ended: Mutex<Option<Outcome>>,
    /// Engines found by the last container launch. None requires a new launch
    /// before the next poll.
    versions: Mutex<Option<Value>>,
    timing: Timing,
    outage: Mutex<Option<Outage>>,
    /// A poll got no usable answer, so the coordinator may have assigned a job
    /// that this worker does not know about.
    unsettled: AtomicBool,
    log: Log,
}

pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// Polls that failed in a row.
struct Outage {
    failures: u32,
    retry: Moment,
    delay: Duration,
    reason: String,
    /// The first of these that was a refusal and how many there were. Failures
    /// of the network in between say nothing about the pairing.
    refused: Option<(Moment, u32)>,
}

impl Session {
    fn ended(&self) -> Option<Outcome> {
        lock(&self.ended).clone()
    }

    fn end(&self, outcome: Outcome) {
        lock(&self.ended).get_or_insert(outcome);
    }

    /// A refused credential ends the session, whichever request finds out.
    fn check<T>(&self, result: Result<T, Fault>) -> Result<T, Fault> {
        match result {
            Err(Fault::Revoked) => self.end(Outcome::PairingRevoked),
            Err(Fault::Forbidden) => self.end(Outcome::AccessDenied),
            _ => {}
        }
        result
    }

    fn beat(&self, lease: &Lease, limit: Duration) -> Result<bool, Fault> {
        self.check(self.server.beat(&lease.id, lease.key(), limit))
    }

    /// Hand a job back without a verdict. If this fails, the lease expires.
    /// Without a lease it means whatever this session was assigned. A reason
    /// tells the coordinator that the document is not to blame. Coordinators
    /// from before sessions release every job of this pairing, so this must be
    /// over before the next poll.
    fn release(&self, lease: Option<&Lease>, reason: Option<&str>) -> Result<(), Fault> {
        let mut pause = json!({"op":"pause","session":*lock(&self.name)});
        if let Some(lease) = lease {
            pause["id"] = lease.id.as_str().into();
            pause["lease"] = lease.key().into();
        }
        if let Some(reason) = reason {
            pause["reason"] = reason.into();
        }
        let result = self.check(self.server.pause(&pause));
        if let Err(fault) = &result {
            self.log(&format!("release failed: {fault}"));
        }
        result
    }

    /// Stop working for a session that has ended. Tells the coordinator once
    /// that the user paused.
    fn leave(&self, outcome: Outcome, lease: Option<&Lease>) -> Outcome {
        if outcome == Outcome::Stopped && self.announced.swap(false, Ordering::SeqCst) {
            let _ = self.release(lease, Some("user"));
        }
        outcome
    }

    /// Diagnostics never contain the credential, the server's address, a lease
    /// key or anything from a document.
    fn log(&self, line: &str) {
        (self.log)(&format!("session {}: {line}", self.id));
    }

    /// The reason to stay quiet, if the last poll failed recently.
    fn waiting(&self) -> Option<Step> {
        let outage = lock(&self.outage);
        let outage = outage.as_ref()?;
        (outage.retry.elapsed() < outage.delay).then(|| outage.step())
    }

    fn poll_failed(&self, fault: &Fault) -> Step {
        let refusal = match fault {
            Fault::Unknown => Some(Outcome::Unrecognized),
            fault if fault.foreign() => Some(Outcome::Incompatible),
            _ => None,
        };
        let mut outage = lock(&self.outage);
        let failures = outage.as_ref().map_or(0, |o| o.failures).saturating_add(1);
        let mut refused = outage.as_ref().and_then(|o| o.refused);
        if let Some(outcome) = refusal {
            let (since, count) = refused.unwrap_or((Moment::now(), 0));
            let (limit, least) = self.timing.patience;
            if since.elapsed() >= limit && count + 1 >= least {
                self.log(&format!(
                    "poll attempt {failures} failed: {fault}; giving up, the pairing is kept"
                ));
                self.end(outcome.clone());
                return Step::Ended(self.ended().unwrap_or(outcome));
            }
            refused = Some((since, count + 1));
        }
        let delay = backoff(self.timing.poll, failures, random());
        self.log(&format!(
            "poll attempt {failures} failed: {fault}; next in {:.1} s",
            delay.as_secs_f64()
        ));
        outage
            .insert(Outage {
                failures,
                retry: Moment::now(),
                delay,
                reason: fault.reason(),
                refused,
            })
            .step()
    }

    fn poll_succeeded(&self) {
        if let Some(outage) = lock(&self.outage).take() {
            self.log(&format!(
                "poll recovered after {} failures",
                outage.failures
            ));
        }
    }
}

impl Outage {
    fn step(&self) -> Step {
        let reason = format!("{}. Trying again soon.", self.reason);
        Step::Ended(Outcome::CoordinatorFailure(reason))
    }
}

/// Clears the flag on every exit, including a panic.
struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    fn claim(flag: &'a AtomicBool) -> Option<Self> {
        (!flag.swap(true, Ordering::SeqCst)).then_some(Self(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub struct Worker {
    pub machine: Machine,
    free_mib: fn() -> u64,
    timing: Timing,
    log: Log,
    next: AtomicU64,
    current: Mutex<Option<Arc<Session>>>,
    busy: AtomicBool,
}

impl Default for Worker {
    fn default() -> Self {
        Self {
            machine: Machine::default(),
            free_mib: || {
                let mut system = sysinfo::System::new();
                system.refresh_memory();
                system.available_memory() / (1024 * 1024)
            },
            timing: Timing::default(),
            log: Arc::new(|line| {
                // Unlike eprintln, this ignores a terminal that has gone away.
                let _ = writeln!(io::stderr(), "krab-worker: {line}");
            }),
            next: AtomicU64::new(1),
            current: Mutex::new(None),
            busy: AtomicBool::new(false),
        }
    }
}

impl Worker {
    /// Start a session and stop the one before it. Returns the ID that `tick`
    /// and `pause` need. The HTTP client blocks, even when dropped, so call all
    /// three from a blocking thread.
    pub fn enable(&self, pair: &str) -> Result<u64, String> {
        let session = Arc::new(Session {
            id: self.next.fetch_add(1, Ordering::SeqCst),
            server: Connection::new(pair, self.timing.clone())?,
            name: Mutex::new(unique()),
            announced: AtomicBool::new(false),
            ended: Mutex::new(None),
            versions: Mutex::new(None),
            timing: self.timing.clone(),
            outage: Mutex::new(None),
            unsettled: AtomicBool::new(false),
            log: self.log.clone(),
        });
        let previous = lock(&self.current).replace(session.clone());
        if let Some(previous) = previous {
            previous.end(Outcome::Stopped);
        }
        match self.launch(&session) {
            Ok(versions) => *lock(&session.versions) = Some(versions),
            Err(reason) => {
                self.pause(session.id);
                return Err(reason);
            }
        }
        Ok(session.id)
    }

    /// Stop one session and its build. Has no effect on any later session.
    pub fn pause(&self, id: u64) {
        if let Some(session) = self.detach(id) {
            session.end(Outcome::Stopped);
            // A tick in progress knows about its job and reports the pause.
            if let Some(_busy) = Busy::claim(&self.busy) {
                session.leave(Outcome::Stopped, None);
            }
        }
    }

    /// Forget a session and its credential. A build in progress keeps its own
    /// reference until it has stopped.
    fn detach(&self, id: u64) -> Option<Arc<Session>> {
        lock(&self.current).take_if(|s| s.id == id)
    }

    pub fn tick(&self, id: u64) -> Step {
        let Some(session) = self.session(id) else {
            return Step::Ended(Outcome::Stopped);
        };
        let Some(busy) = Busy::claim(&self.busy) else {
            return Step::Waiting("Waiting for previous build".into());
        };
        let step = self.step(&session);
        let settle = || {
            if let Some(outcome) = session.ended() {
                session.leave(outcome, None);
                self.detach(id);
            }
        };
        settle();
        drop(busy);
        // The session may have ended just before that and left it to this tick.
        settle();
        step
    }

    fn session(&self, id: u64) -> Option<Arc<Session>> {
        lock(&self.current).clone().filter(|s| s.id == id)
    }

    /// Stop all work and remove its containers before the application exits.
    /// Gives up after the limit. A container that is left then stops by itself
    /// because its input closes with this process.
    pub fn shutdown(&self, limit: Duration) {
        let current = lock(&self.current).take();
        if let Some(session) = current {
            session.end(Outcome::Stopped);
        }
        self.machine.close();
        let start = Instant::now();
        while (self.busy.load(Ordering::SeqCst) || !self.machine.idle()) && start.elapsed() < limit
        {
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn launch(&self, session: &Session) -> Result<Value, String> {
        let raw = self.machine.versions(|| session.ended().is_some())?;
        serde_json::from_str(&raw).map_err(|_| "No engines detected".into())
    }

    /// Check the machine before asking for work it could not do. After a
    /// machine failure, a container must also launch successfully.
    fn healthy(&self, session: &Session) -> Result<Value, String> {
        let known = lock(&session.versions).take();
        self.machine.health(|| session.ended().is_some())?;
        let versions = match known {
            Some(versions) => versions,
            None => self.launch(session)?,
        };
        *lock(&session.versions) = Some(versions.clone());
        Ok(versions)
    }

    fn step(&self, session: &Arc<Session>) -> Step {
        if let Some(outcome) = session.ended() {
            return Step::Ended(outcome);
        }
        if let Some(step) = session.waiting() {
            return step;
        }
        let free = (self.free_mib)();
        if free < 1536 || !self.machine.cool() {
            return Step::Waiting("Waiting for resources".into());
        }
        let versions = match self.healthy(session) {
            Ok(versions) => versions,
            Err(reason) => {
                return session
                    .ended()
                    .map_or_else(|| Step::Waiting(problem(&reason)), Step::Ended)
            }
        };
        if let Some(outcome) = session.ended() {
            return Step::Ended(outcome);
        }
        // A job that was assigned without reaching this worker blocks others
        // until it is given back.
        if session.unsettled.load(Ordering::SeqCst) {
            match session.release(None, None) {
                Err(fault) if fault.may_pass() => return session.poll_failed(&fault),
                _ => {
                    *lock(&session.name) = unique();
                    session.unsettled.store(false, Ordering::SeqCst);
                }
            }
        }
        let name = lock(&session.name).clone();
        let request = json!({"op":"poll","freeMiB":free,"versions":versions,"session":name});
        session.announced.store(true, Ordering::SeqCst);
        let result = self.poll(session, request);
        if let Some(outcome) = session.ended() {
            return Step::Ended(session.leave(outcome, None));
        }
        match result {
            Ok(claimed) => {
                session.poll_succeeded();
                match claimed {
                    Some((mut job, heartbeat)) => {
                        Step::Ended(self.build(session, &mut job, &heartbeat))
                    }
                    None => Step::Available,
                }
            }
            // The job was lost while its files were loaded. Others may be free.
            Err(Fault::Conflict) => {
                session.poll_succeeded();
                Step::Ended(Outcome::LeaseLost)
            }
            Err(fault) => {
                let handled = !matches!(
                    fault,
                    Fault::Unreachable | Fault::Rejected(_) | Fault::Unknown
                );
                session.unsettled.store(handled, Ordering::SeqCst);
                session.poll_failed(&fault)
            }
        }
    }

    /// Ask for a job. Its lease is renewed while its files are still arriving.
    fn poll(
        &self,
        session: &Arc<Session>,
        request: Value,
    ) -> Result<Option<(Value, Heartbeat)>, Fault> {
        let timing = &session.timing;
        let slow = |what: &str| Fault::Transient(format!("{what} timed out"));
        let transfer = Transfer::new();
        let (events, incoming): (Events<Value>, _) = mpsc::channel();
        let sent = Moment::now();
        let hold = |id, key| {
            let lease = Lease::new(id, key, sent, timing.window);
            Heartbeat::start(session.clone(), lease)
        };
        let (owner, progress) = (session.clone(), transfer.clone());
        thread::spawn(move || {
            let claimed = |id, key| drop(events.send(Event::Claimed(id, key)));
            let result = owner.server.poll(&request, &progress, &claimed);
            let _ = events.send(Event::Done(owner.check(result)));
        });
        let mut heartbeat: Option<Heartbeat> = None;
        let result = loop {
            match incoming.recv_timeout(POLL) {
                Ok(Event::Claimed(id, key)) => heartbeat = Some(hold(id, key)),
                Ok(Event::Done(result)) => break result,
                Err(mpsc::RecvTimeoutError::Disconnected) => break Err(slow("request")),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if session.ended().is_some() {
                        break Err(slow("request"));
                    }
                    match heartbeat.as_ref().map(|h| h.lease.standing()) {
                        // Files that arrive after this could not be used.
                        None if sent.elapsed() >= timing.window => break Err(slow("request")),
                        Some(_) if transfer.idle() >= timing.stall => break Err(slow("download")),
                        None | Some(Standing::Held(_)) => {}
                        Some(Standing::Refused(fault)) => break Err(fault),
                        Some(_) => break Err(slow("download")),
                    }
                }
            }
        };
        transfer.abandon();
        let mut job = result?["job"].take();
        if job.is_null() {
            return Ok(None);
        }
        let heartbeat = match heartbeat {
            Some(heartbeat) => heartbeat,
            None => match (job["id"].take(), job["lease"].take()) {
                (Value::String(id), Value::String(key)) => hold(id, key),
                _ => return Err(Fault::Malformed("Invalid coordinator response".into())),
            },
        };
        Ok(Some((job, heartbeat)))
    }

    fn build(&self, session: &Arc<Session>, job: &mut Value, heartbeat: &Heartbeat) -> Outcome {
        let lease = &heartbeat.lease;
        let result = match runner_input(job) {
            Ok(input) => self
                .machine
                .execute(input, || session.ended().is_none() && lease.held())
                .and_then(|bytes| verdict(&bytes)),
            // Route validation errors through finish without a PDF so rejection
            // is terminal for this lease and the sandbox is never started.
            Err(message) => Ok(json!({"log":message})),
        };
        if let Some(outcome) = session.ended() {
            return session.leave(outcome, Some(lease));
        }
        let mut output = match result {
            Ok(output) => output,
            Err(Failure::Unauthorized) => {
                return match lease.standing() {
                    // The application is closing.
                    Standing::Held(_) => session.leave(Outcome::Stopped, Some(lease)),
                    standing => lost(session, lease, standing, false),
                };
            }
            Err(Failure::Machine(reason)) => {
                *lock(&session.versions) = None;
                let _ = session.release(Some(lease), Some("machine"));
                return session.ended().unwrap_or(Outcome::MachineFailure(reason));
            }
        };
        let mut finish =
            json!({"op":"finish","id":lease.id,"lease":lease.key(),"log":output["log"].take()});
        let outcome = if output["pdf"].is_string() {
            finish["pdf"] = output["pdf"].take();
            Outcome::Completed
        } else {
            Outcome::CompilationFailed
        };
        // Keep only the encoded result, which every attempt shares.
        let bytes = Arc::new(finish.to_string().into_bytes());
        drop(finish);
        deliver(session, heartbeat, bytes, outcome)
    }
}

/// Send a result until the coordinator confirms it. The lease is renewed
/// meanwhile, and nothing is sent once it has ended.
fn deliver(
    session: &Arc<Session>,
    heartbeat: &Heartbeat,
    bytes: Arc<Vec<u8>>,
    verdict: Outcome,
) -> Outcome {
    let (timing, lease) = (&session.timing, &heartbeat.lease);
    let start = Instant::now();
    // An attempt has reached the coordinator in full without a usable answer, so
    // it may have been accepted.
    let mut submitted = false;
    let mut attempt = 0;
    loop {
        attempt += 1;
        if let Some(outcome) = session.ended() {
            return session.leave(outcome, Some(lease));
        }
        match lease.standing() {
            Standing::Held(_) => {}
            Standing::Accepted if submitted => return verdict,
            standing => return lost(session, lease, standing, submitted),
        }
        let (fault, sent) = match submit(session, lease, &bytes, submitted) {
            Ok(()) => {
                if attempt > 1 {
                    session.log(&format!("finish confirmed at attempt {attempt}"));
                }
                return verdict;
            }
            Err(failed) => failed,
        };
        // Also covers a credential that this request found to be refused.
        if let Some(outcome) = session.ended() {
            return session.leave(outcome, Some(lease));
        }
        let earlier = submitted;
        submitted |= sent && matches!(fault, Fault::Transient(_) | Fault::Malformed(_));
        let last = !(fault.may_pass() || (earlier && fault == Fault::Conflict))
            || attempt >= timing.attempts
            || start.elapsed() >= timing.deliver;
        let left = match lease.standing() {
            Standing::Held(left) => left,
            _ => Duration::ZERO,
        };
        session.log(&format!(
            "finish attempt {attempt} failed: {fault}; lease safe for {:.1} s; {}",
            left.as_secs_f64(),
            if last { "giving up" } else { "retrying" }
        ));
        if fault == Fault::Conflict && !earlier {
            return Outcome::LeaseLost;
        }
        let (asked, delay) = (Instant::now(), backoff(timing.retry, attempt, random()));
        // The heartbeat learns whether the result was accepted, which saves
        // sending it again. It also learns why an upload was cut short, because
        // a refusal that arrives before the last byte does not reach us here.
        heartbeat.wake();
        // Wait for that answer as well as for the delay. The lease bounds both.
        while session.ended().is_none()
            && lease.held()
            && ((!last && asked.elapsed() < delay) || (submitted && !lease.confirmed_after(asked)))
        {
            thread::sleep(POLL.min(delay));
        }
        if last && session.ended().is_none() {
            return match lease.standing() {
                Standing::Accepted if submitted => verdict,
                Standing::Held(_) => give_up(session, lease, &fault.reason(), submitted),
                standing => lost(session, lease, standing, submitted),
            };
        }
    }
}

/// One attempt to send a result. On failure, also tells whether all of it was
/// sent. Returns as soon as the attempt is no longer worth waiting for.
fn submit(
    session: &Arc<Session>,
    lease: &Arc<Lease>,
    bytes: &Arc<Vec<u8>>,
    submitted: bool,
) -> Result<(), (Fault, bool)> {
    let timing = &session.timing;
    let transfer = Transfer::new();
    let (events, incoming): (Events<()>, _) = mpsc::channel();
    let (owner, held) = (session.clone(), lease.clone());
    let (bytes, progress) = (bytes.clone(), transfer.clone());
    thread::spawn(move || {
        let sender = owner.clone();
        let permitted = move || sender.ended().is_none() && held.held();
        let result = owner.server.finish(bytes, progress, permitted);
        let _ = events.send(Event::Done(owner.check(result)));
    });
    let slow = |what: &str| Fault::Transient(format!("{what} timed out"));
    let fault = loop {
        match incoming.recv_timeout(POLL) {
            Ok(Event::Done(Ok(()))) => return Ok(()),
            Ok(Event::Done(Err(fault))) => break fault,
            Ok(Event::Claimed(..)) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break slow("request"),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let sent = transfer.submitted();
                let limit = if sent { timing.reply } else { timing.stall };
                if session.ended().is_some() {
                    break slow("request");
                }
                match lease.standing() {
                    Standing::Accepted if sent || submitted => return Ok(()),
                    Standing::Held(_) => {}
                    // The coordinator closes a lease when it accepts the result,
                    // so the answer to this request settles what happened.
                    _ if sent => {}
                    _ => break slow("upload"),
                }
                if transfer.idle() >= limit {
                    break slow(if sent { "response" } else { "upload" });
                }
            }
        }
    };
    Err((fault, transfer.abandon()))
}

/// The lease ended before the result was confirmed.
fn lost(session: &Session, lease: &Lease, standing: Standing, submitted: bool) -> Outcome {
    let reason = match standing {
        Standing::Refused(Fault::Conflict) if submitted => return Outcome::Unconfirmed,
        Standing::Refused(Fault::Conflict) => return Outcome::LeaseLost,
        Standing::Refused(fault) | Standing::Expired(Some(fault)) => fault.reason(),
        Standing::Expired(None) => "The build could not be kept reserved in time".into(),
        Standing::Held(_) | Standing::Accepted => "Invalid coordinator response".into(),
    };
    give_up(session, lease, &reason, submitted)
}

fn give_up(session: &Session, lease: &Lease, reason: &str, submitted: bool) -> Outcome {
    let _ = session.release(Some(lease), None);
    if let Some(outcome) = session.ended() {
        outcome
    } else if submitted {
        Outcome::Unconfirmed
    } else {
        Outcome::CoordinatorFailure(format!("{reason}. Build stopped."))
    }
}

fn runner_input(job: &mut Value) -> Result<Vec<u8>, String> {
    let files = job
        .get_mut("files")
        .ok_or("Missing compilation inputs")?
        .take();
    let entries = files.as_array().ok_or("Invalid compilation inputs")?;
    input_limits::validate_files(entries.iter().map(|f| f["data"].as_str()))?;
    let mut payload = json!({"engine":job["engine"]});
    payload["files"] = files;
    let input = serde_json::to_vec(&payload).map_err(|_| "Invalid compilation inputs")?;
    if input.len() > input_limits::MAX_TRANSPORT_BYTES {
        return Err(input_limits::TRANSPORT_ERROR.into());
    }
    Ok(input)
}

/// The runner always reports a log. Without one it never reached the document.
fn verdict(bytes: &[u8]) -> Result<Value, Failure> {
    serde_json::from_slice(bytes)
        .ok()
        .filter(|output: &Value| output["log"].is_string())
        .ok_or_else(|| Failure::Machine("The isolated container returned invalid output.".into()))
}

#[cfg(all(test, unix))]
mod tests;

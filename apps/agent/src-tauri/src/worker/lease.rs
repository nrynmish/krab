//! What the worker knows about its right to run one job.
use super::{
    coordinator::{backoff, random, Fault},
    Session,
};
use crate::isolation::lock;
use std::{
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime},
};

/// A point in time that also counts the time the computer was asleep, which
/// `Instant` leaves out on some systems. If the two clocks disagree, the longer
/// time counts.
#[derive(Clone, Copy)]
pub struct Moment(Instant, SystemTime);

impl Moment {
    pub fn now() -> Self {
        Self(Instant::now(), SystemTime::now())
    }

    pub fn elapsed(&self) -> Duration {
        self.0.elapsed().max(self.1.elapsed().unwrap_or_default())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Standing {
    /// Safe to work for this long.
    Held(Duration),
    /// The coordinator has the result.
    Accepted,
    Refused(Fault),
    /// Not renewed in time, with the last reason if there was one.
    Expired(Option<Fault>),
}

pub struct Lease {
    pub id: String,
    key: String,
    window: Duration,
    state: Mutex<State>,
}

struct State {
    since: Moment,
    fault: Option<Fault>,
    ended: Option<Standing>,
}

impl State {
    /// Once a lease has ended, no later reply can bring it back.
    fn standing(&mut self, window: Duration) -> Standing {
        if let Some(ended) = &self.ended {
            return ended.clone();
        }
        let left = window.saturating_sub(self.since.elapsed());
        if !left.is_zero() {
            return Standing::Held(left);
        }
        let expired = Standing::Expired(self.fault.clone());
        self.ended.insert(expired).clone()
    }
}

impl Lease {
    /// `since` is when the request that obtained the lease was sent. The
    /// coordinator starts its own clock later, so this one always ends first.
    pub fn new(id: String, key: String, since: Moment, window: Duration) -> Arc<Self> {
        Arc::new(Self {
            id,
            key,
            window,
            state: Mutex::new(State {
                since,
                fault: None,
                ended: None,
            }),
        })
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    pub fn standing(&self) -> Standing {
        lock(&self.state).standing(self.window)
    }

    pub fn held(&self) -> bool {
        matches!(self.standing(), Standing::Held(_))
    }

    /// True if a request sent after this moment has confirmed the lease.
    pub fn confirmed_after(&self, asked: Instant) -> bool {
        lock(&self.state).since.0 >= asked
    }

    /// The coordinator confirmed a renewal that was requested at `sent`.
    fn renew(&self, sent: Moment) -> bool {
        let mut state = lock(&self.state);
        let held = matches!(state.standing(self.window), Standing::Held(_));
        if held {
            state.since = sent;
            state.fault = None;
        }
        held
    }

    fn note(&self, fault: Fault) {
        lock(&self.state).fault = Some(fault);
    }

    fn end(&self, standing: Standing) {
        let mut state = lock(&self.state);
        if !matches!(state.standing(self.window), Standing::Refused(_)) {
            state.ended = Some(standing);
        }
    }
}

/// Renews a lease from its own thread, one request at a time, so neither a slow
/// coordinator nor an upload can delay stopping the build. Ends with the lease,
/// or soon after it is dropped.
pub struct Heartbeat {
    pub lease: Arc<Lease>,
    wake: mpsc::Sender<()>,
}

impl Heartbeat {
    /// Renews at once, because the lease has been running since it was granted.
    pub fn start(session: Arc<Session>, lease: Arc<Lease>) -> Self {
        let (wake, woken) = mpsc::channel();
        let held = lease.clone();
        thread::spawn(move || beat(&session, &held, &woken));
        Self { lease, wake }
    }

    /// Ask for a renewal now.
    pub fn wake(&self) {
        let _ = self.wake.send(());
    }
}

fn beat(session: &Session, lease: &Lease, woken: &mpsc::Receiver<()>) {
    let timing = &session.timing;
    let (mut failures, mut wait) = (0, Duration::ZERO);
    while !matches!(
        woken.recv_timeout(wait),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ) {
        let left = match lease.standing() {
            Standing::Held(left) => left,
            Standing::Expired(_) => {
                return session.log(&format!(
                    "heartbeat gave up after {failures} failures: the lease expired, stopping"
                ))
            }
            _ => return,
        };
        // Leave time for another attempt while there is enough of it.
        let limit = (left / 2).max(left.min(Duration::from_secs(2)));
        let sent = Moment::now();
        let fault = match session.beat(lease, limit.min(timing.beat)) {
            Ok(true) => return lease.end(Standing::Accepted),
            Ok(false) if lease.renew(sent) => {
                if failures > 0 {
                    session.log(&format!("heartbeat recovered after {failures} failures"));
                }
                (failures, wait) = (0, timing.renew);
                continue;
            }
            Ok(false) => return session.log("heartbeat confirmed too late, lease given up"),
            Err(fault) => fault,
        };
        failures += 1;
        let Standing::Held(left) = lease.standing() else {
            return session.log(&format!(
                "heartbeat attempt {failures} failed: {fault}; the lease expired, stopping"
            ));
        };
        let stopping = !fault.may_pass();
        wait = backoff(timing.retry, failures, random()).min(left);
        session.log(&format!(
            "heartbeat attempt {failures} failed: {fault}; lease safe for {:.1} s; {}",
            left.as_secs_f64(),
            if stopping { "stopping" } else { "retrying" }
        ));
        if stopping {
            return lease.end(Standing::Refused(fault));
        }
        lease.note(fault);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOW: Duration = Duration::from_secs(25);

    fn lease(since: Moment) -> Arc<Lease> {
        Lease::new("job".into(), "lease".into(), since, WINDOW)
    }

    fn ago(seconds: u64) -> Moment {
        let past = Duration::from_secs(seconds);
        Moment(Instant::now() - past, SystemTime::now() - past)
    }

    #[test]
    fn a_lease_counts_from_when_its_request_was_sent() {
        let lease = lease(ago(20));
        let Standing::Held(left) = lease.standing() else {
            panic!()
        };
        assert!(left <= Duration::from_secs(5));
        assert!(lease.renew(ago(10)));
        let Standing::Held(left) = lease.standing() else {
            panic!()
        };
        assert!(left <= Duration::from_secs(15) && left > Duration::from_secs(14));
    }

    #[test]
    fn a_late_confirmation_cannot_revive_a_lease() {
        let lease = lease(ago(26));
        assert!(!lease.renew(Moment::now()));
        assert_eq!(lease.standing(), Standing::Expired(None));
        // The same when nobody had looked at it in between.
        let lease = self::lease(ago(26));
        lease.note(Fault::Unreachable);
        assert!(!lease.renew(ago(1)));
        let expired = Standing::Expired(Some(Fault::Unreachable));
        assert_eq!(lease.standing(), expired);
        // Nor can one that was refused be renewed or accepted.
        let lease = self::lease(Moment::now());
        lease.end(Standing::Refused(Fault::Conflict));
        lease.end(Standing::Accepted);
        assert!(!lease.renew(Moment::now()));
        assert_eq!(lease.standing(), Standing::Refused(Fault::Conflict));
    }

    #[test]
    fn a_lease_expires_while_the_computer_sleeps() {
        let asleep = Duration::from_secs(60);
        let lease = lease(Moment(Instant::now(), SystemTime::now() - asleep));
        assert!(!lease.held());
        // A clock that was set back does not extend it.
        let since = Moment(Instant::now() - WINDOW, SystemTime::now() + asleep);
        assert!(!self::lease(since).held());
    }
}

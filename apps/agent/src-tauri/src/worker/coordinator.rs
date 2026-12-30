//! Requests to the coordinator and what the worker may conclude from them.
//! Nothing here retries. The callers decide that, because only they know what a
//! repeated request would mean.
use super::Timing;
use crate::{input_limits, isolation::lock};
use reqwest::{
    blocking::{Body, Client, Response},
    redirect::Policy,
    Url,
};
use serde_json::{json, Value};
use std::{
    collections::hash_map::RandomState,
    fmt,
    hash::{BuildHasher, Hasher},
    io::{self, Read},
    sync::{mpsc::Sender, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Why a request did not succeed.
#[derive(Clone, Debug, PartialEq)]
pub enum Fault {
    /// 410 with the code that only a revocation has. Somebody took the
    /// credential back for good.
    Revoked,
    /// 401. The coordinator does not know the credential now. During an update,
    /// or after one was undone, it may know it again later.
    Unknown,
    /// 403. This worker may not use the coordinator.
    Forbidden,
    /// 409. The lease is not held.
    Conflict,
    /// Any other refusal. Repeating the request would not help.
    Rejected(u16),
    /// A success status with a reply that no coordinator sends.
    Malformed(String),
    /// No connection was made, so the coordinator never saw the request.
    Unreachable,
    /// The coordinator or the network failed. The request may have been handled.
    Transient(String),
}

impl Fault {
    pub fn may_pass(&self) -> bool {
        matches!(
            self,
            Fault::Unreachable | Fault::Transient(_) | Fault::Unknown
        )
    }

    /// Not how a KRAB coordinator of this version answers. Another server may be
    /// standing in for it, or an older version.
    pub fn foreign(&self) -> bool {
        match self {
            Fault::Rejected(status) => matches!(status, 300..=399 | 404 | 405 | 410),
            Fault::Malformed(reason) => reason == INVALID,
            _ => false,
        }
    }

    /// For the user.
    pub fn reason(&self) -> String {
        match self {
            Fault::Revoked => "Pairing revoked".into(),
            Fault::Unknown => "The server does not recognize this computer right now".into(),
            Fault::Forbidden => "Access denied by the coordinator".into(),
            Fault::Conflict => "Build cancelled or reassigned".into(),
            Fault::Rejected(status) if self.foreign() => {
                format!("The server does not answer like KRAB (HTTP {status})")
            }
            Fault::Rejected(status) => format!("Request rejected (HTTP {status})"),
            Fault::Malformed(_) if self.foreign() => "The server does not answer like KRAB".into(),
            Fault::Malformed(reason) => reason.clone(),
            Fault::Unreachable => "Coordinator unreachable".into(),
            Fault::Transient(cause) => format!("Coordinator not responding ({cause})"),
        }
    }

    fn status(status: u16) -> Self {
        match status {
            401 => Fault::Unknown,
            403 => Fault::Forbidden,
            409 => Fault::Conflict,
            408 | 425 | 429 | 500..=599 => Fault::Transient(format!("HTTP {status}")),
            _ => Fault::Rejected(status),
        }
    }

    /// The category only. The error's own text includes the server address.
    fn network(error: reqwest::Error) -> Self {
        if error.is_connect() {
            Fault::Unreachable
        } else if error.is_timeout() {
            Fault::Transient("timed out".into())
        } else {
            Fault::Transient("connection lost".into())
        }
    }
}

/// For the diagnostic log.
impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Fault::Revoked => write!(f, "HTTP 410, revoked"),
            Fault::Unknown => write!(f, "HTTP 401"),
            Fault::Forbidden => write!(f, "HTTP 403"),
            Fault::Conflict => write!(f, "HTTP 409"),
            Fault::Rejected(status) => write!(f, "HTTP {status}"),
            Fault::Malformed(_) => write!(f, "invalid response"),
            Fault::Unreachable => write!(f, "no connection"),
            Fault::Transient(cause) => write!(f, "{cause}"),
        }
    }
}

const INVALID: &str = "Invalid coordinator response";

/// The delay before the next attempt after a number of failures in a row. It
/// doubles from the first value to the second. `random` in 0..1 spreads workers
/// by a quarter either way, so they do not return at the same moment.
pub fn backoff((base, cap): (Duration, Duration), failures: u32, random: f64) -> Duration {
    let doubled = base.saturating_mul(1 << failures.saturating_sub(1).min(16));
    doubled.min(cap).mul_f64(0.75 + random / 2.0)
}

fn number() -> u64 {
    RandomState::new().build_hasher().finish()
}

pub fn random() -> f64 {
    number() as f64 / u64::MAX as f64
}

/// A name that no other session has. It need not be hard to guess, because it
/// grants nothing without the credential.
pub fn unique() -> String {
    let time = SystemTime::now().duration_since(UNIX_EPOCH);
    let time = time.map_or(0, |t| t.as_nanos() as u64);
    format!("{:016x}{:016x}", number(), number() ^ time)
}

/// The progress of one large request. Its caller watches from another thread,
/// because a blocking request cannot be interrupted.
pub struct Transfer(Mutex<Progress>);

struct Progress {
    moved: Instant,
    /// The whole body has been handed over, so the coordinator may act on it.
    submitted: bool,
    abandoned: bool,
}

impl Transfer {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(Progress {
            moved: Instant::now(),
            submitted: false,
            abandoned: false,
        })))
    }

    /// Let no more data through. Returns whether the whole body was already gone.
    pub fn abandon(&self) -> bool {
        let mut progress = lock(&self.0);
        progress.abandoned = true;
        progress.submitted
    }

    pub fn submitted(&self) -> bool {
        lock(&self.0).submitted
    }

    pub fn idle(&self) -> Duration {
        lock(&self.0).moved.elapsed()
    }
}

/// A result on its way out. Every attempt reads the same bytes. `permitted` is
/// asked before each part, so the last one never leaves after the lease is lost.
struct Upload<P> {
    bytes: Arc<Vec<u8>>,
    at: usize,
    transfer: Arc<Transfer>,
    permitted: P,
}

impl<P: Fn() -> bool> Read for Upload<P> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let permitted = (self.permitted)();
        let mut progress = lock(&self.transfer.0);
        if progress.abandoned || !permitted {
            return Err(io::Error::other("abandoned"));
        }
        let count = (&self.bytes[self.at..]).read(buffer)?;
        self.at += count;
        progress.moved = Instant::now();
        progress.submitted = self.at == self.bytes.len();
        Ok(count)
    }
}

/// A job on its way in. The lease runs while the files are still arriving, so
/// its ID and key are passed on as soon as they have been read.
struct Download<'a, R> {
    input: R,
    transfer: &'a Transfer,
    head: Option<Vec<u8>>,
    claimed: &'a dyn Fn(String, String),
}

impl<R: Read> Read for Download<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.input.read(buffer)?;
        {
            let mut progress = lock(&self.transfer.0);
            if progress.abandoned {
                return Err(io::Error::other("abandoned"));
            }
            progress.moved = Instant::now();
        }
        if let Some(mut head) = self.head.take() {
            head.extend_from_slice(&buffer[..count]);
            match claim(&head) {
                Some((id, key)) => (self.claimed)(id, key),
                None if head.len() < 4096 => self.head = Some(head),
                None => {}
            }
        }
        Ok(count)
    }
}

/// Read a job's ID and lease from the start of a response, which the
/// coordinator writes before the files.
fn claim(head: &[u8]) -> Option<(String, String)> {
    const FILES: &[u8] = br#""files":["#;
    let end = head.windows(FILES.len()).position(|w| w == FILES)?;
    let whole = [&head[..end], FILES, b"]}}"].concat();
    let response: Value = serde_json::from_slice(&whole).ok()?;
    let text = |key: &str| Some(response["job"][key].as_str()?.to_owned());
    Some((text("id")?, text("lease")?))
}

/// Every response is an object with a job, which is null unless work was asked
/// for. A response that was cut off says nothing about the request.
fn parse(input: impl Read) -> Result<Value, Fault> {
    let mut cut = false;
    let value: Value = input_limits::read_response(input, |reader| {
        serde_json::from_reader(reader).inspect_err(|e: &serde_json::Error| cut = e.is_io())
    })
    .map_err(|reason| match cut {
        true => Fault::Transient("response cut off".into()),
        false => Fault::Malformed(reason),
    })?;
    match value.get("job") {
        Some(Value::Null | Value::Object(_)) => Ok(value),
        _ => Err(Fault::Malformed(INVALID.into())),
    }
}

fn revoked(answer: impl Read) -> bool {
    serde_json::from_reader(answer.take(10_000))
        .is_ok_and(|answer: Value| answer["code"] == "revoked")
}

/// Whether a code can be redeemed once. Otherwise it is a permanent key. The two
/// differ in length, so neither can be taken for the other.
fn single_use(secret: &str) -> Option<bool> {
    let safe = |text: &str| {
        text.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    match (secret.len(), secret.strip_prefix("pair_")) {
        (43, _) if safe(secret) => Some(false),
        (27, Some(code)) if safe(code) => Some(true),
        _ => None,
    }
}

/// A pairing code: the server's origin, and a key or a code for one use.
pub struct Code {
    pub origin: Url,
    pub secret: String,
    pub single_use: bool,
}

impl Code {
    pub fn parse(pair: &str) -> Result<Self, String> {
        let (origin, secret) = pair
            .trim()
            .split_once('#')
            .ok_or("Paste the pairing code from KRAB")?;
        let origin = Url::parse(origin).map_err(|_| "Invalid server address")?;
        let secure = origin.scheme() == "https"
            || (origin.scheme() == "http" && origin.host_str() == Some("127.0.0.1"));
        match single_use(secret) {
            Some(single_use)
                if secure
                    && origin.username().is_empty()
                    && origin.password().is_none()
                    && origin.path() == "/"
                    && origin.query().is_none() =>
            {
                Ok(Self {
                    origin,
                    secret: secret.to_owned(),
                    single_use,
                })
            }
            _ => Err("Invalid pairing code".into()),
        }
    }

    /// Exchange a code for this computer's own key.
    pub fn redeem(self, name: &str, timing: Timing) -> Result<String, Fault> {
        let limit = timing.stall;
        let body = json!({"op":"pair","code":self.secret,"name":name});
        let server = Connection::open(self.origin, None, timing).map_err(|_| Fault::Unreachable)?;
        let response = server.send(body.to_string(), limit)?;
        let reply: Value = serde_json::from_reader(response.take(10_000))
            .map_err(|_| Fault::Transient("invalid response".into()))?;
        match reply["key"].as_str() {
            Some(key) if single_use(key) == Some(false) => Ok(key.to_owned()),
            _ => Err(Fault::Transient("invalid response".into())),
        }
    }
}

pub struct Connection {
    client: Client,
    url: Url,
    /// None only while pairing.
    key: Option<String>,
    timing: Timing,
}

impl Connection {
    pub fn new(pair: &str, timing: Timing) -> Result<Self, String> {
        let code = Code::parse(pair)?;
        if code.single_use {
            return Err("Invalid pairing code".into());
        }
        Self::open(code.origin, Some(code.secret), timing)
    }

    fn open(mut url: Url, key: Option<String>, timing: Timing) -> Result<Self, String> {
        url.set_path("/api/worker");
        // Every request sets its own limit.
        let client = Client::builder()
            .timeout(None)
            .connect_timeout(timing.connect)
            .redirect(Policy::none())
            .build()
            .map_err(|_| "Network client unavailable")?;
        Ok(Self {
            client,
            url,
            key,
            timing,
        })
    }

    fn send(&self, body: impl Into<Body>, limit: Duration) -> Result<Response, Fault> {
        let mut request = self.client.post(self.url.clone());
        if let Some(key) = &self.key {
            request = request.bearer_auth(key);
        }
        let response = request
            .header("content-type", "application/json")
            .body(body)
            .timeout(limit)
            .send()
            .map_err(Fault::network)?;
        match response.status().as_u16() {
            200..=299 => Ok(response),
            // The status alone may come from any server.
            410 if revoked(response) => Err(Fault::Revoked),
            status => Err(Fault::status(status)),
        }
    }

    /// Renew a lease. True if its result has already been accepted.
    pub fn beat(&self, id: &str, lease: &str, limit: Duration) -> Result<bool, Fault> {
        let beat = json!({"op":"beat","id":id,"lease":lease}).to_string();
        Ok(parse(self.send(beat, limit)?)?["finished"] == true)
    }

    /// Give up a job, stop asking for work, or both.
    pub fn pause(&self, pause: &Value) -> Result<(), Fault> {
        parse(self.send(pause.to_string(), self.timing.release)?).map(drop)
    }

    /// Remove this computer from its person's account.
    pub fn leave(&self) -> Result<(), Fault> {
        let leave = json!({"op":"leave"}).to_string();
        parse(self.send(leave, self.timing.release)?).map(drop)
    }

    pub fn poll(
        &self,
        request: &Value,
        transfer: &Transfer,
        claimed: &dyn Fn(String, String),
    ) -> Result<Value, Fault> {
        let input = self.send(request.to_string(), self.timing.transfer)?;
        parse(Download {
            input,
            transfer,
            head: Some(Vec::new()),
            claimed,
        })
    }

    pub fn finish(
        &self,
        bytes: Arc<Vec<u8>>,
        transfer: Arc<Transfer>,
        permitted: impl Fn() -> bool + Send + 'static,
    ) -> Result<(), Fault> {
        let length = bytes.len() as u64;
        let upload = Upload {
            bytes,
            at: 0,
            transfer,
            permitted,
        };
        parse(self.send(Body::sized(upload, length), self.timing.transfer)?).map(drop)
    }
}

/// What a request on another thread reports.
pub enum Event<T> {
    Claimed(String, String),
    Done(Result<T, Fault>),
}

pub type Events<T> = Sender<Event<T>>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_its_cap_within_the_jitter() {
        let range = (Duration::from_secs(5), Duration::from_secs(60));
        let seconds = |failures, random| backoff(range, failures, random).as_secs_f64();
        assert_eq!(
            [1, 2, 3, 4, 5, 6].map(|n| seconds(n, 0.5)),
            [5.0, 10.0, 20.0, 40.0, 60.0, 60.0]
        );
        assert_eq!((seconds(1, 0.0), seconds(1, 1.0)), (3.75, 6.25));
        assert_eq!(seconds(u32::MAX, 1.0), 75.0);
        assert!((0..100).all(|_| (0.0..=1.0).contains(&random())));
    }

    #[test]
    fn codes_are_told_apart_and_sent_to_safe_addresses_only() {
        let (key, code) = ("k".repeat(43), format!("pair_{}", "c".repeat(22)));
        let parse = |pair: String| Code::parse(&pair).map(|c| c.single_use);
        for origin in [
            "https://krab.example",
            "https://krab.example:8443/",
            "http://127.0.0.1:1",
        ] {
            assert_eq!(parse(format!(" {origin}#{key}\n")), Ok(false));
            assert_eq!(parse(format!("{origin}#{code}")), Ok(true));
        }
        for origin in [
            "http://krab.example",
            "http://127.0.0.1.krab.example",
            "https://user@krab.example",
            "https://krab.example/path",
            "https://krab.example?query",
            "file:///",
        ] {
            assert!(parse(format!("{origin}#{key}")).is_err(), "{origin}");
            assert!(parse(format!("{origin}#{code}")).is_err(), "{origin}");
        }
        // A permanent key that happens to start like a code is still a key.
        let similar = format!("pair_{}", "c".repeat(38));
        assert_eq!(parse(format!("https://a#{similar}")), Ok(false));
        for secret in [
            "",
            "pair_",
            &key[1..],
            &code[1..],
            &format!("{}+", &key[1..]),
        ] {
            assert!(parse(format!("https://a#{secret}")).is_err(), "{secret}");
        }
        // A code cannot be used as a key.
        assert!(Connection::new(&format!("https://a#{code}"), Timing::default()).is_err());
    }

    #[test]
    fn statuses_are_retried_only_when_the_fault_may_pass() {
        for status in [401, 408, 425, 429, 500, 502, 503, 504] {
            assert!(Fault::status(status).may_pass(), "{status}");
        }
        for status in [301, 400, 403, 404, 409, 410, 413, 422] {
            assert!(!Fault::status(status).may_pass(), "{status}");
        }
        for status in 0..=999 {
            assert_ne!(Fault::status(status), Fault::Revoked, "{status}");
        }
    }

    #[test]
    fn only_the_code_makes_a_revocation() {
        assert!(revoked(
            &br#"{"error":"Worker revoked","code":"revoked"}"#[..]
        ));
        for other in [
            "",
            "{}",
            "<html>revoked</html>",
            r#""revoked""#,
            r#"["code","revoked"]"#,
            r#"{"error":"revoked"}"#,
            r#"{"code":"unknown"}"#,
            r#"{"code":"revoked""#,
        ] {
            assert!(!revoked(other.as_bytes()), "{other}");
        }
    }

    #[test]
    fn a_response_that_was_cut_off_is_not_an_invalid_one() {
        struct Cut(&'static [u8]);
        impl Read for Cut {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                match self.0.read(buffer)? {
                    0 => Err(io::ErrorKind::ConnectionReset.into()),
                    count => Ok(count),
                }
            }
        }
        assert!(parse(Cut(br#"{"job":"#)).unwrap_err().may_pass());
        for invalid in ["<html>", "", "{}", "null", r#"{"job":"#, r#"{"job":1}"#] {
            let fault = parse(invalid.as_bytes()).unwrap_err();
            assert!(matches!(fault, Fault::Malformed(_)), "{invalid}");
        }
        assert!(parse(&br#"{"job":null,"finished":true}"#[..]).is_ok());
    }

    #[test]
    fn the_last_part_of_a_result_is_withheld_without_a_lease_or_after_giving_up() {
        for abandon in [true, false] {
            let transfer = Transfer::new();
            let permitted = std::cell::Cell::new(true);
            let mut upload = Upload {
                bytes: Arc::new(vec![1; 10]),
                at: 0,
                transfer: transfer.clone(),
                permitted: || permitted.get(),
            };
            let mut part = [0; 6];
            assert_eq!(upload.read(&mut part).unwrap(), 6);
            if abandon {
                assert!(!transfer.abandon());
            } else {
                permitted.set(false);
            }
            assert!(upload.read(&mut part).is_err());
            assert!(!transfer.submitted());
        }
        // Afterwards it is too late, and the caller is told.
        let transfer = Transfer::new();
        let mut upload = Upload {
            bytes: Arc::new(vec![1; 10]),
            at: 0,
            transfer: transfer.clone(),
            permitted: || true,
        };
        assert_eq!(upload.read(&mut [0; 16]).unwrap(), 10);
        assert!(transfer.abandon());
    }

    #[test]
    fn a_claim_is_known_before_the_files_arrive() {
        let head = br#"{"job":{"id":"a","lease":"b","hash":"c","revision":1,"engine":"pdflatex","files":[{"path":"ma"#;
        assert_eq!(claim(head), Some(("a".into(), "b".into())));
        assert_eq!(claim(&head[..60]), None);
        assert_eq!(claim(br#"{"job":null}"#), None);
        assert_eq!(claim(br#"{"job":{"files":[{"id":"a","lease":"b"#), None);
    }
}

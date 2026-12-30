//! What the buttons of the window do. The credential is kept in a file, so that
//! this computer stays paired when the app or the computer restarts.
use super::{
    coordinator::{Code, Connection, Fault},
    Outcome, Step, Worker,
};
use crate::isolation::lock;
use serde_json::{json, Value};
use std::{
    fs::{self, DirBuilder, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};

#[derive(Clone, PartialEq)]
struct Pairing {
    /// The server's origin.
    origin: String,
    key: String,
    /// This computer as the website shows it. None for a project's own code,
    /// which other computers may use too.
    name: Option<String>,
}

impl Pairing {
    fn code(&self) -> String {
        format!("{}#{}", self.origin, self.key)
    }

    fn parse(text: &str) -> Option<Self> {
        let saved: Value = serde_json::from_str(text).ok()?;
        let pairing = Self {
            origin: saved["origin"].as_str()?.into(),
            key: saved["key"].as_str()?.into(),
            name: saved["name"].as_str().map(Into::into),
        };
        let code = Code::parse(&pairing.code()).ok()?;
        (!code.single_use).then_some(pairing)
    }

    /// For the window. Never contains the key.
    fn report(&self) -> Value {
        let host = self.origin.split_once("://").map_or("", |(_, host)| host);
        json!({"host":host,"name":self.name})
    }
}

pub struct Agent {
    pub worker: Arc<Worker>,
    file: PathBuf,
    /// What to call this computer when it is paired.
    name: String,
    paired: Mutex<Option<Pairing>>,
    /// The latest session of this pairing. Lock `paired` first.
    session: Mutex<Option<u64>>,
    /// Held while the pairing changes, on disk and at the server. Lock it before
    /// the others.
    changing: Mutex<()>,
    /// There was a saved pairing at the start, but not one that can be used.
    unreadable: bool,
}

impl Agent {
    pub fn new(worker: Arc<Worker>, file: PathBuf) -> Self {
        let saved = match fs::read_to_string(&file) {
            Ok(text) => Pairing::parse(&text).map(Some),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Some(None),
            Err(_) => None,
        };
        // It may have been copied here with other permissions.
        #[cfg(unix)]
        if let Some(Some(_)) = &saved {
            let _ = fs::set_permissions(&file, permissions());
        }
        let name = sysinfo::System::host_name().filter(|name| !name.is_empty());
        let name = name.unwrap_or_else(|| "Computer".into());
        Self {
            worker,
            file,
            name: name.chars().take(90).collect(),
            unreadable: saved.is_none(),
            paired: Mutex::new(saved.flatten()),
            session: Mutex::new(None),
            changing: Mutex::new(()),
        }
    }

    /// Whether this computer is paired, and with which server.
    pub fn paired(&self) -> Value {
        match &*lock(&self.paired) {
            Some(pairing) => pairing.report(),
            None => json!({"host":null,"unreadable":self.unreadable}),
        }
    }

    /// Use a pairing code and keep what it stands for.
    pub fn connect(&self, code: &str) -> Result<Value, String> {
        let _changing = lock(&self.changing);
        if lock(&self.paired).is_some() {
            return Err("Disconnect this computer first".into());
        }
        let code = Code::parse(code)?;
        let origin = code.origin.origin().ascii_serialization();
        let pairing = if code.single_use {
            let timing = self.worker.timing.clone();
            let key = code.redeem(&self.name, timing).map_err(|fault| {
                self.log(&format!("pairing failed: {fault}"));
                refused(&fault)
            })?;
            let name = Some(self.name.clone());
            Pairing { origin, key, name }
        } else {
            let (key, name) = (code.secret, None);
            Pairing { origin, key, name }
        };
        if let Err(error) = self.save(&pairing) {
            self.log(&format!("pairing not saved: {}", error.kind()));
            // Leave no credential behind that nobody holds.
            let left = self.leave(&pairing);
            return Err(match left {
                Ok(()) => "The pairing could not be saved on this computer".into(),
                Err(_) => format!("The pairing could not be saved. {REMOVE}"),
            });
        }
        let report = pairing.report();
        *lock(&self.paired) = Some(pairing);
        Ok(report)
    }

    /// Start a session. See `Worker::enable`.
    pub fn enable(&self) -> Result<u64, String> {
        let Some(pairing) = lock(&self.paired).clone() else {
            return Err("Enter a pairing code".into());
        };
        let id = self.worker.enable(&pairing.code())?;
        let paired = lock(&self.paired);
        if paired.as_ref() == Some(&pairing) {
            *lock(&self.session) = Some(id);
            return Ok(id);
        }
        drop(paired);
        self.worker.pause(id);
        Err("Disconnected".into())
    }

    pub fn tick(&self, id: u64) -> Step {
        let step = self.worker.tick(id);
        if step == Step::Ended(Outcome::PairingRevoked) {
            let _changing = lock(&self.changing);
            let mut paired = lock(&self.paired);
            // A late answer to an earlier session says nothing about this one.
            if lock(&self.session).take_if(|s| *s == id).is_some() {
                *paired = None;
                if let Err(error) = self.forget() {
                    self.log(&format!("pairing not deleted: {}", error.kind()));
                }
            }
        }
        step
    }

    /// Stop working, give up the credential and forget it, whether or not the
    /// server can be reached. Returns what the user should know.
    pub fn disconnect(&self) -> Result<String, String> {
        let _changing = lock(&self.changing);
        let (pairing, session) = {
            let mut paired = lock(&self.paired);
            (paired.take(), lock(&self.session).take())
        };
        if let Some(id) = session {
            self.worker.pause(id);
        }
        let left = pairing.as_ref().map(|p| self.leave(p));
        self.forget().map_err(|error| {
            self.log(&format!("pairing not deleted: {}", error.kind()));
            format!("Delete {} to finish disconnecting.", self.file.display())
        })?;
        Ok(match (pairing.and_then(|p| p.name), left) {
            (_, None) | (Some(_), Some(Ok(()))) => "Disconnected".into(),
            (Some(_), Some(Err(_))) => format!("Disconnected here only. {REMOVE}"),
            (None, _) => "Disconnected. The project's code works until an owner revokes it.".into(),
        })
    }

    /// Remove this computer from the account. Nothing to do for a project's code.
    fn leave(&self, pairing: &Pairing) -> Result<(), Fault> {
        if pairing.name.is_none() {
            return Ok(());
        }
        let result = Connection::new(&pairing.code(), self.worker.timing.clone())
            .map_err(|_| Fault::Unreachable)?
            .leave();
        match result {
            // Removed already.
            Err(Fault::Revoked) => Ok(()),
            Err(fault) => {
                self.log(&format!("disconnecting failed: {fault}"));
                Err(fault)
            }
            Ok(()) => Ok(()),
        }
    }

    /// Replace the file as a whole. Only this user may read it.
    fn save(&self, pairing: &Pairing) -> io::Result<()> {
        let mut folder = DirBuilder::new();
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
            folder.mode(0o700);
            options.mode(0o600);
        }
        if let Some(parent) = self.file.parent() {
            folder.recursive(true).create(parent)?;
        }
        let part = self.file.with_extension("part");
        // Left by a crash, perhaps with other permissions.
        let _ = fs::remove_file(&part);
        let text = json!({"origin":pairing.origin,"key":pairing.key,"name":pairing.name});
        let result = options
            .write(true)
            .create_new(true)
            .open(&part)
            .and_then(|mut file| {
                file.write_all(text.to_string().as_bytes())?;
                file.sync_all()
            })
            .and_then(|_| fs::rename(&part, &self.file));
        if result.is_err() {
            let _ = fs::remove_file(&part);
        }
        result
    }

    fn forget(&self) -> io::Result<()> {
        match fs::remove_file(&self.file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    fn log(&self, line: &str) {
        (self.worker.log)(line);
    }
}

const REMOVE: &str = "Remove this computer under Computers on the website.";

#[cfg(unix)]
fn permissions() -> fs::Permissions {
    std::os::unix::fs::PermissionsExt::from_mode(0o600)
}

/// Why a code was not accepted, for the user.
fn refused(fault: &Fault) -> String {
    match fault {
        Fault::Unknown => {
            "Pairing code expired or used. Create a new one on the website.".into()
        }
        Fault::Unreachable => {
            "The server cannot be reached. Check your connection and try again.".into()
        }
        // The code may have been used up without this computer learning its key.
        Fault::Transient(_) => "The server did not confirm the pairing. If the website lists this computer, remove it there. Then create a new code.".into(),
        _ => fault.reason(),
    }
}

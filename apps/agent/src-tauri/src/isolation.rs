use std::{
    collections::HashMap,
    env, fs, io,
    io::{Read, Write},
    path::PathBuf,
    process::{Child, Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, MutexGuard, PoisonError,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

pub const IMAGE: &str = "ghcr.io/nrynmish/krab-texlive@sha256:f6230672f0f2dacc4d1a1393dfb6e70a43ee5713276d6863fb3f2197ac1ba1ef";
const RUNNER: &str = include_str!("../../sandbox/runner.py");
const MAX_OUTPUT: u64 = 20_000_000;

const NO_DOCKER: &str = "Docker is unavailable.";
const NO_IMAGE: &str = "Install the managed TeX Live image first.";
const SLOW: &str = "Docker did not respond in time.";
const POLL: Duration = Duration::from_millis(50);

/// Why a build produced no verdict on the document. The runner exits with zero
/// and prints JSON even when LaTeX fails, so anything else is the machine's fault.
#[derive(Debug, PartialEq)]
pub enum Failure {
    Machine(String),
    /// The caller withdrew permission to continue.
    Unauthorized,
}

/// Upper bounds on Docker commands. A command is killed when its time is up.
#[derive(Clone)]
struct Limits {
    /// Commands that only ask the daemon something or remove a container.
    command: Duration,
    /// Starting a container that has nothing to do.
    launch: Duration,
    /// A whole build. Longer than both limits inside the container.
    build: Duration,
    pull: Duration,
    /// How often to check that the daemon still answers during a pull.
    pulse: Duration,
}

/// The Docker command and sensors a worker relies on. Tests replace both.
/// Clones share the same containers.
#[derive(Clone)]
pub struct Machine {
    program: PathBuf,
    prefix: Vec<String>,
    thermal: PathBuf,
    limits: Limits,
    /// Containers of this process that are not known to be gone. True once
    /// removal has been given up until Docker answers again.
    containers: Arc<Mutex<HashMap<String, bool>>>,
    closing: Arc<AtomicBool>,
}

impl Default for Machine {
    fn default() -> Self {
        Self {
            program: docker_path(),
            prefix: Vec::new(),
            thermal: "/sys/class/thermal".into(),
            limits: Limits {
                command: Duration::from_secs(10),
                launch: Duration::from_secs(60),
                build: Duration::from_secs(125),
                pull: Duration::from_secs(3 * 60 * 60),
                pulse: Duration::from_secs(30),
            },
            containers: Default::default(),
            closing: Default::default(),
        }
    }
}

/// Why a Docker command has no result.
#[derive(Debug, PartialEq)]
enum Halt {
    Missing,
    Slow,
    Stopped,
}

impl Halt {
    fn reason(&self) -> &'static str {
        match self {
            Halt::Missing => NO_DOCKER,
            Halt::Slow => SLOW,
            Halt::Stopped => "Stopped.",
        }
    }
}

// Every value behind these locks is replaced whole, so a panic elsewhere cannot
// leave it half written.
pub fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Read up to a limit without letting the caller block on the pipe, which a
/// killed command's own children may still hold open.
fn collect(stream: impl Read + Send + 'static, limit: u64) -> mpsc::Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let mut stream = stream;
        let mut bytes = Vec::new();
        let _ = stream.by_ref().take(limit).read_to_end(&mut bytes);
        let _ = send.send(bytes);
        let _ = io::copy(&mut stream, &mut io::sink());
    });
    receive
}

/// Unique across builds, restarts and other workers on this computer.
fn unique_name() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    format!(
        "krab-{}-{:x}-{}",
        std::process::id(),
        now.as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

/// A launched container. Dropping it, for any reason, removes the container in
/// the background, so the caller never waits for a slow daemon.
struct Container {
    machine: Machine,
    name: String,
    client: Option<Child>,
    launched: Instant,
}

impl Container {
    fn exited(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        self.client.as_mut().unwrap().try_wait()
    }

    /// The client reported success, which includes the removal.
    fn finished(mut self) {
        self.client = None;
        lock(&self.machine.containers).remove(&self.name);
    }
}

impl Drop for Container {
    fn drop(&mut self) {
        let Some(mut client) = self.client.take() else {
            return;
        };
        let (machine, name) = (self.machine.clone(), std::mem::take(&mut self.name));
        let launched = self.launched;
        thread::spawn(move || {
            // Until its client exits, Docker may still be creating the
            // container, so one removal could come too early. A client that
            // has had time to launch is only given a moment to notice.
            let limits = &machine.limits;
            let left = limits.launch.saturating_sub(launched.elapsed());
            let (start, left) = (Instant::now(), left.max(limits.command));
            while matches!(client.try_wait(), Ok(None)) && start.elapsed() < left {
                machine.remove(&name);
                thread::sleep(POLL * 4);
            }
            let _ = client.kill();
            let _ = client.wait();
            // Docker refuses while its own cleanup is still running.
            let gone = (0..5).any(|_| {
                let gone = machine.remove(&name);
                if !gone {
                    thread::sleep(POLL * 2);
                }
                gone
            });
            let mut containers = lock(&machine.containers);
            if gone {
                containers.remove(&name);
            } else {
                containers.insert(name, true);
            }
        });
    }
}

fn docker_path() -> PathBuf {
    let mut paths = vec![
        PathBuf::from("/usr/bin/docker"),
        PathBuf::from("/usr/local/bin/docker"),
        PathBuf::from("/Applications/Docker.app/Contents/Resources/bin/docker"),
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
    ];
    if let Some(home) = env::var_os("HOME") {
        paths.push(PathBuf::from(home).join(".docker/bin/docker"));
    }
    paths
        .into_iter()
        .find(|p| p.is_file())
        .unwrap_or_else(|| "docker".into())
}

pub fn detects_tex() -> bool {
    let mut paths = vec![
        PathBuf::from("/Library/TeX/texbin"),
        PathBuf::from("/usr/bin"),
    ];
    if let Some(p) = env::var_os("PATH") {
        paths.extend(env::split_paths(&p));
    }
    for parent in ["/usr/local/texlive", "C:/texlive"] {
        if let Ok(entries) = fs::read_dir(parent) {
            for year in entries.flatten() {
                let bin = year.path().join("bin");
                if let Ok(entries) = fs::read_dir(bin) {
                    paths.extend(entries.flatten().map(|e| e.path()));
                }
            }
        }
    }
    paths
        .iter()
        .any(|p| p.join("pdflatex").is_file() || p.join("pdflatex.exe").is_file())
}

fn flags() -> Vec<&'static str> {
    vec![
        "run",
        "--rm",
        "--pull=never",
        "-i",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--env=HOME=/tmp",
        "--env=TEXMFVAR=/tmp/texmf-var",
        "--env=XDG_CACHE_HOME=/tmp/cache",
        "--cpus=0.4",
        "--memory=1024m",
        "--memory-swap=1024m",
        "--pids-limit=64",
        "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=384m,mode=1777",
        "--log-driver=none",
    ]
}

impl Machine {
    fn docker(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.prefix);
        command
    }

    /// Run a short command to its end, its limit or the caller's request.
    fn run(
        &self,
        args: &[&str],
        limit: Duration,
        stop: &mut dyn FnMut() -> bool,
    ) -> Result<Output, Halt> {
        let mut child = self
            .docker()
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| Halt::Missing)?;
        let stdout = collect(child.stdout.take().unwrap(), 65536);
        let stderr = collect(child.stderr.take().unwrap(), 65536);
        let start = Instant::now();
        let halt = loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let read = |pipe: mpsc::Receiver<Vec<u8>>| {
                        pipe.recv_timeout(Duration::from_secs(1))
                            .unwrap_or_default()
                    };
                    return Ok(Output {
                        status,
                        stdout: read(stdout),
                        stderr: read(stderr),
                    });
                }
                Err(_) => break Halt::Missing,
                Ok(None) if stop() => break Halt::Stopped,
                Ok(None) if start.elapsed() >= limit => break Halt::Slow,
                Ok(None) => thread::sleep(POLL),
            }
        };
        let _ = child.kill();
        let _ = child.wait();
        Err(halt)
    }

    /// True once Docker confirms that the container is gone.
    fn remove(&self, name: &str) -> bool {
        self.run(&["rm", "-f", name], self.limits.command, &mut || false)
            .is_ok_and(|output| output.status.success() || says(&output, "no such container"))
    }

    fn closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    /// Stop everything and start nothing more. Containers are gone once `idle`
    /// returns true.
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    pub fn idle(&self) -> bool {
        lock(&self.containers).is_empty()
    }

    pub fn install(&self) -> Result<(), String> {
        match self.probe(&mut || self.closing()) {
            Err(reason) if reason == NO_IMAGE => {}
            other => return other,
        }
        // A download can take hours, but not after the daemon has gone away.
        let (mut checked, mut misses) = (Instant::now(), 0);
        let output = self
            .run(&["pull", IMAGE], self.limits.pull, &mut || {
                if self.closing() {
                    return true;
                }
                if checked.elapsed() >= self.limits.pulse {
                    let lost = self
                        .probe(&mut || self.closing())
                        .is_err_and(|reason| reason != NO_IMAGE);
                    misses = if lost { misses + 1 } else { 0 };
                    checked = Instant::now();
                }
                misses >= 3
            })
            .map_err(|halt| match halt {
                Halt::Stopped => SLOW,
                halt => halt.reason(),
            })?;
        if output.status.success() {
            Ok(())
        } else {
            Err("Could not download the managed TeX Live image.".into())
        }
    }

    pub fn cool(&self) -> bool {
        if let Ok(zones) = fs::read_dir(&self.thermal) {
            for zone in zones.flatten() {
                if !zone
                    .file_name()
                    .to_string_lossy()
                    .starts_with("thermal_zone")
                {
                    continue;
                }
                if let Ok(temp) = fs::read_to_string(zone.path().join("temp")) {
                    if temp.trim().parse::<i32>().unwrap_or(0) >= 85000 {
                        return false;
                    }
                }
            }
        }
        true
    }

    /// The daemon answers and has the image.
    fn probe(&self, stop: &mut dyn FnMut() -> bool) -> Result<(), String> {
        let output = self
            .run(
                &["image", "inspect", "--format", "{{.Id}}", IMAGE],
                self.limits.command,
                stop,
            )
            .map_err(|halt| halt.reason())?;
        if output.status.success() {
            return Ok(());
        }
        Err(if says(&output, "no such image") {
            NO_IMAGE
        } else {
            NO_DOCKER
        }
        .into())
    }

    /// Cheap enough for every poll. Also requires that no earlier container is
    /// left, so a build never runs beside one that could not be removed.
    pub fn health(&self, mut stop: impl FnMut() -> bool) -> Result<(), String> {
        self.probe(&mut stop)?;
        let abandoned: Vec<String> = lock(&self.containers)
            .iter()
            .filter(|(_, abandoned)| **abandoned)
            .map(|(name, _)| name.clone())
            .collect();
        for name in abandoned {
            if stop() || !self.remove(&name) {
                break;
            }
            lock(&self.containers).remove(&name);
        }
        if self.idle() {
            Ok(())
        } else {
            Err("The previous container is still being removed.".into())
        }
    }

    /// Launches a container with the build flags and reports its engines.
    pub fn versions(&self, mut stop: impl FnMut() -> bool) -> Result<String, String> {
        let result = self.contain(
            "import json,subprocess; print(json.dumps({e:subprocess.check_output([e,'--version']).decode().splitlines()[0] for e in ['pdflatex','xelatex','lualatex']}))",
            Vec::new(),
            self.limits.launch,
            || stop().then_some(Failure::Unauthorized),
        );
        match result {
            Ok(bytes) => String::from_utf8(bytes).map_err(|_| "Invalid version response".into()),
            Err(Failure::Machine(reason)) => Err(reason),
            Err(Failure::Unauthorized) => Err(Halt::Stopped.reason().into()),
        }
    }

    pub fn execute(
        &self,
        mut input: Vec<u8>,
        mut authorized: impl FnMut() -> bool,
    ) -> Result<Vec<u8>, Failure> {
        // The runner reads one line. The input then stays open, see `contain`.
        input.push(b'\n');
        // Some sensors are slow to read.
        let mut measured: Option<Instant> = None;
        self.contain(RUNNER, input, self.limits.build, || {
            if !authorized() {
                return Some(Failure::Unauthorized);
            }
            if measured.is_some_and(|at| at.elapsed() < Duration::from_millis(300)) {
                return None;
            }
            measured = Some(Instant::now());
            (!self.cool()).then(|| Failure::Machine("The computer is too hot.".into()))
        })
    }

    /// Run a Python program in a new container and return what it prints.
    fn contain(
        &self,
        program: &str,
        input: Vec<u8>,
        limit: Duration,
        mut stop: impl FnMut() -> Option<Failure>,
    ) -> Result<Vec<u8>, Failure> {
        let machine = |reason: &str| Failure::Machine(reason.into());
        if self.closing() {
            return Err(Failure::Unauthorized);
        }
        if let Some(failure) = stop() {
            return Err(failure);
        }
        let name = unique_name();
        let mut client = self
            .docker()
            .args(flags())
            .args(["--name", &name, IMAGE, "python3", "-c", program])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| machine(NO_DOCKER))?;
        let mut stdin = client.stdin.take().unwrap();
        let output = collect(client.stdout.take().unwrap(), MAX_OUTPUT + 1);
        lock(&self.containers).insert(name.clone(), false);
        let mut container = Container {
            machine: self.clone(),
            name,
            client: Some(client),
            launched: Instant::now(),
        };
        // The runner exits when its input closes. Holding it open until this
        // function returns ties the container to this process, even if the
        // process is killed and cannot clean up.
        let (_open, closed) = mpsc::channel::<()>();
        thread::spawn(move || {
            let _ = stdin.write_all(&input);
            let _ = stdin.flush();
            let _ = closed.recv();
        });
        let start = Instant::now();
        loop {
            match container.exited() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => {
                    let reason = self.probe(&mut || self.closing()).err();
                    return Err(machine(
                        reason
                            .as_deref()
                            .unwrap_or("Docker could not run the isolated container."),
                    ));
                }
                Err(_) => return Err(machine("The isolated container could not be monitored.")),
                Ok(None) => {}
            }
            if self.closing() {
                return Err(Failure::Unauthorized);
            }
            if let Some(failure) = stop() {
                return Err(failure);
            }
            if start.elapsed() >= limit {
                return Err(machine(SLOW));
            }
            thread::sleep(POLL);
        }
        container.finished();
        output
            .recv_timeout(Duration::from_secs(5))
            .ok()
            .filter(|bytes| bytes.len() as u64 <= MAX_OUTPUT)
            .ok_or_else(|| machine("The isolated container returned invalid output."))
    }
}

fn says(output: &Output, text: &str) -> bool {
    String::from_utf8_lossy(&output.stderr)
        .to_lowercase()
        .contains(text)
}

/// A machine whose Docker is a shell script that keeps one file per container.
/// `build` is what a build container runs. These files in the returned
/// directory change its behavior: `down` makes every command but `rm` fail with
/// the file's text, `hang` makes every command wait, `taken` makes launches fail
/// and `slow` delays creating a container by its number of seconds.
#[cfg(all(test, unix))]
pub fn fake(build: &str) -> (Machine, PathBuf) {
    let dir = env::temp_dir().join(format!("test-{}", unique_name()));
    fs::create_dir_all(dir.join("thermal_zone0")).unwrap();
    fs::create_dir_all(dir.join("containers")).unwrap();
    fs::write(dir.join("thermal_zone0/temp"), "50000").unwrap();
    let script = format!(
        r#"echo "$1" >> "$0/calls"
        if [ -e "$0/hang" ]; then exec sleep 60; fi
        if [ "$1" != rm ] && [ -e "$0/down" ]; then cat "$0/down" >&2; exit 1; fi
        case "$1" in
          rm)
            if [ -e "$0/containers/$3" ]; then
              kill -9 $(cat "$0/containers/$3"); rm "$0/containers/$3"
              echo "$3" >> "$0/removed"
            fi;;
          run)
            for arg; do [ "$last" = --name ] && name=$arg; last=$arg; done
            if [ -e "$0/taken" ]; then exit 125; fi
            if [ -e "$0/slow" ]; then sleep $(cat "$0/slow"); fi
            echo $$ > "$0/containers/$name"
            trap 'rm -f "$0/containers/$name"' EXIT
            case "$*" in *check_output*) echo '{{"pdflatex":"test"}}'; exit;; esac
            echo "$name" >> "$0/builds"
            {build};;
        esac"#
    );
    let machine = Machine {
        program: "/bin/sh".into(),
        prefix: vec!["-c".into(), script, dir.display().to_string()],
        thermal: dir.clone(),
        limits: Limits {
            command: Duration::from_millis(500),
            launch: Duration::from_secs(3),
            build: Duration::from_secs(20),
            pull: Duration::from_secs(20),
            pulse: Duration::from_millis(50),
        },
        ..Machine::default()
    };
    (machine, dir)
}

/// Wait for work on another thread. Fails instead of hanging.
#[cfg(all(test, unix))]
pub fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(10), "{what}");
        thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_and_isolation_flags() {
        let args = flags();
        for required in [
            "--rm",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cpus=0.4",
            "--memory=1024m",
            "--memory-swap=1024m",
            "--pids-limit=64",
            "--security-opt=no-new-privileges",
            "--user=65534:65534",
            "--cap-drop=ALL",
        ] {
            assert!(args.contains(&required));
        }
        assert!(!args
            .iter()
            .any(|s| s.starts_with("--mount") || s.starts_with("-v") || *s == "--privileged"));
    }

    #[test]
    fn no_launch_without_authorization() {
        let result = Machine::default().execute(Vec::new(), || false);
        assert_eq!(result, Err(Failure::Unauthorized));
    }

    #[test]
    fn container_names_are_unique() {
        let names: std::collections::HashSet<_> = (0..1000).map(|_| unique_name()).collect();
        assert_eq!(names.len(), 1000);
    }

    /// Behavior that needs Docker's side of the conversation.
    #[cfg(unix)]
    mod docker {
        use super::*;

        struct Fake {
            machine: Machine,
            dir: PathBuf,
        }

        impl Fake {
            fn new(build: &str) -> Self {
                let (machine, dir) = fake(build);
                Self { machine, dir }
            }

            fn set(&self, file: &str, text: &str) {
                fs::write(self.dir.join(file), text).unwrap();
            }

            fn clear(&self, file: &str) {
                fs::remove_file(self.dir.join(file)).unwrap();
            }

            fn lines(&self, file: &str) -> Vec<String> {
                let text = fs::read_to_string(self.dir.join(file)).unwrap_or_default();
                text.lines().map(Into::into).collect()
            }

            fn containers(&self) -> usize {
                fs::read_dir(self.dir.join("containers")).unwrap().count()
            }

            fn build(&self) -> Result<Vec<u8>, Failure> {
                self.machine.execute(Vec::new(), || true)
            }

            fn reason(&self) -> String {
                match self.build() {
                    Err(Failure::Machine(reason)) => reason,
                    other => panic!("expected a machine failure, got {other:?}"),
                }
            }

            fn settled(&self) {
                eventually("containers are removed", || self.machine.idle());
                assert_eq!(self.containers(), 0);
            }
        }

        impl Drop for Fake {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.dir);
            }
        }

        #[test]
        fn a_runner_verdict_is_returned_unchanged() {
            let fake = Fake::new("printf verdict");
            assert_eq!(fake.build(), Ok(b"verdict".to_vec()));
            // The client has already removed it. There is nothing to wait for.
            assert!(fake.machine.idle());
        }

        #[test]
        fn docker_problems_are_machine_failures() {
            let mut missing = Fake::new("");
            missing.machine.program = "/nonexistent/docker".into();
            assert_eq!(missing.reason(), NO_DOCKER);
            assert_eq!(missing.machine.health(|| false), Err(NO_DOCKER.into()));

            let fake = Fake::new("exit 1");
            for (error, shown) in [
                ("failed to connect to the docker API", NO_DOCKER),
                ("Error response from daemon: No such image: x", NO_IMAGE),
            ] {
                fake.set("down", error);
                assert_eq!(fake.reason(), shown);
                fake.clear("down");
            }
            // Docker and the image are fine, but the container does not launch
            // (125 to 127) or is killed (137).
            for code in [125, 126, 127, 137] {
                let fake = Fake::new(&format!("exit {code}"));
                assert!(fake.reason().contains("could not run"));
                fake.settled();
            }
        }

        #[test]
        fn overheating_stops_the_container_as_a_machine_failure() {
            let fake = Fake::new("echo 85000 > $0/thermal_zone0/temp; exec sleep 30");
            assert_eq!(fake.reason(), "The computer is too hot.");
            fake.settled();
            // Still hot: nothing is launched.
            assert_eq!(fake.reason(), "The computer is too hot.");
            assert_eq!(fake.lines("builds").len(), 1);
        }

        #[test]
        fn a_build_that_outlives_the_host_limit_is_stopped_and_removed() {
            let mut fake = Fake::new("exec sleep 30");
            fake.machine.limits.build = Duration::from_millis(300);
            let start = Instant::now();
            assert_eq!(fake.reason(), SLOW);
            assert!(start.elapsed() < Duration::from_secs(2));
            fake.settled();
            assert_eq!(fake.lines("removed"), fake.lines("builds"));
        }

        #[test]
        fn every_command_is_stopped_when_docker_does_not_answer() {
            let mut fake = Fake::new("");
            fake.machine.limits.launch = Duration::from_millis(300);
            fake.machine.limits.build = Duration::from_millis(300);
            fake.set("hang", "");
            let start = Instant::now();
            assert_eq!(fake.machine.health(|| false), Err(SLOW.into()));
            assert_eq!(fake.machine.versions(|| false), Err(SLOW.into()));
            assert_eq!(fake.machine.install(), Err(SLOW.into()));
            assert_eq!(fake.reason(), SLOW);
            assert!(!fake.machine.remove("anything"));
            assert!(start.elapsed() < Duration::from_secs(6));
            // A request to stop is not held up by the limit either.
            fake.machine.limits.command = Duration::from_secs(60);
            let start = Instant::now();
            assert!(fake.machine.health(|| true).is_err());
            assert!(start.elapsed() < Duration::from_secs(1));
        }

        #[test]
        fn a_download_stops_when_the_daemon_goes_away() {
            let fake = Fake::new("");
            fake.set("down", "No such image: x");
            // The pull itself fails at once.
            assert!(fake.machine.install().unwrap_err().contains("download"));
            // Already installed: nothing to download.
            fake.clear("down");
            assert_eq!(fake.machine.install(), Ok(()));
            assert_eq!(
                fake.lines("calls").iter().filter(|c| *c == "pull").count(),
                1
            );

            let (mut machine, dir) = super::super::fake("");
            machine.prefix[1] = r#"if [ "$1" = pull ]; then touch $0/pulling; exec sleep 30; fi
                [ -e $0/pulling ] && echo gone >&2 || echo No such image >&2; exit 1"#
                .into();
            let start = Instant::now();
            assert_eq!(machine.install(), Err(SLOW.into()));
            assert!(start.elapsed() < Duration::from_secs(5));
            fs::remove_dir_all(dir).unwrap();
        }

        #[test]
        fn cancelling_while_docker_creates_the_container_leaves_nothing_behind() {
            let fake = Fake::new("exec sleep 30");
            fake.set("slow", "0.6");
            let mut checks = 0;
            let start = Instant::now();
            let result = fake.machine.execute(Vec::new(), || {
                checks += 1;
                checks < 3
            });
            assert_eq!(result, Err(Failure::Unauthorized));
            // The caller is free long before the container even exists.
            assert!(start.elapsed() < Duration::from_millis(500));
            assert_eq!(fake.containers(), 0);
            assert!(!fake.machine.idle());
            assert!(fake.machine.health(|| false).is_err());
            fake.settled();
            assert_eq!(fake.lines("removed").len(), 1);
            assert_eq!(fake.machine.health(|| false), Ok(()));
        }

        #[test]
        fn cancelling_removes_only_the_containers_of_this_worker() {
            let mine = Fake::new("exec sleep 30");
            // A second worker on the same Docker.
            let other = Machine {
                containers: Default::default(),
                closing: Default::default(),
                ..mine.machine.clone()
            };
            let (stop, stopped) = mpsc::channel::<()>();
            let theirs =
                thread::spawn(move || other.execute(Vec::new(), || stopped.try_recv().is_err()));
            eventually("the other build runs", || mine.containers() == 1);
            let name = mine.lines("builds").remove(0);
            let start = Instant::now();
            let result = mine
                .machine
                .execute(Vec::new(), || start.elapsed() < Duration::from_millis(300));
            assert_eq!(result, Err(Failure::Unauthorized));
            eventually("removal", || mine.machine.idle());
            assert_eq!(mine.containers(), 1);
            assert!(!mine.lines("removed").contains(&name));
            stop.send(()).unwrap();
            assert_eq!(theirs.join().unwrap(), Err(Failure::Unauthorized));
            eventually("their removal", || mine.lines("removed").contains(&name));
        }

        #[test]
        fn a_container_left_by_a_stuck_daemon_blocks_new_work_until_it_is_removed() {
            let mut fake = Fake::new("exec sleep 30");
            fake.machine.limits.launch = Duration::from_millis(300);
            let start = Instant::now();
            let result = fake.machine.execute(Vec::new(), || {
                if start.elapsed() < Duration::from_millis(300) {
                    return true;
                }
                fake.set("hang", "");
                false
            });
            assert_eq!(result, Err(Failure::Unauthorized));
            assert!(start.elapsed() < Duration::from_secs(1));
            eventually("removal is given up", || {
                lock(&fake.machine.containers)
                    .values()
                    .any(|abandoned| *abandoned)
            });
            assert_eq!(fake.containers(), 1);
            assert!(fake.machine.health(|| false).is_err());
            // Docker answers again. The next health check cleans up first.
            fake.clear("hang");
            assert_eq!(fake.machine.health(|| false), Ok(()));
            fake.settled();
        }

        #[test]
        fn a_client_that_never_returns_does_not_delay_recovery() {
            let fake = Fake::new("");
            fake.set("hang", "");
            assert_eq!(fake.machine.versions(|| false), Err(SLOW.into()));
            fake.clear("hang");
            // The client has used up the time to launch and still waits.
            let start = Instant::now();
            fake.settled();
            assert!(start.elapsed() < Duration::from_secs(2));
            assert_eq!(fake.machine.health(|| false), Ok(()));
        }

        #[test]
        fn closing_stops_work_and_starts_nothing_more() {
            let fake = Fake::new("exec sleep 30");
            let machine = fake.machine.clone();
            let build = thread::spawn(move || machine.execute(Vec::new(), || true));
            eventually("the build runs", || fake.containers() == 1);
            fake.machine.close();
            assert_eq!(build.join().unwrap(), Err(Failure::Unauthorized));
            fake.settled();
            assert!(fake.machine.versions(|| false).is_err());
            assert_eq!(fake.build(), Err(Failure::Unauthorized));
            assert_eq!(fake.lines("builds").len(), 1);
        }
    }
}

/// Real Docker with the managed image.
#[cfg(test)]
pub mod integration {
    use super::*;

    const HELLO: &str =
        "XGRvY3VtZW50Y2xhc3N7YXJ0aWNsZX0KXGJlZ2lue2RvY3VtZW50fQpLUkFCClxlbmR7ZG9jdW1lbnR9Cg==";

    fn job(engine: &str, data: &str) -> Vec<u8> {
        format!(r#"{{"engine":"{engine}","files":[{{"path":"main.tex","data":"{data}"}}]}}"#)
            .into_bytes()
    }

    /// `\def\x{\x}\x`, a loop that does not grow.
    fn endless() -> Vec<u8> {
        job("pdflatex", "XGRlZlx4e1x4fVx4")
    }

    pub fn cool() -> Machine {
        Machine {
            thermal: "/nonexistent".into(),
            ..Machine::default()
        }
    }

    fn exists(machine: &Machine, name: &str) -> bool {
        let filter = format!("name={name}");
        let output = machine
            .docker()
            .args(["ps", "-aq", "--filter", &filter])
            .output()
            .unwrap();
        !output.stdout.is_empty()
    }

    fn wait(what: &str, mut done: impl FnMut() -> bool) {
        let start = Instant::now();
        while !done() {
            assert!(start.elapsed() < Duration::from_secs(20), "{what}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    #[ignore = "requires Docker and the managed TeX Live image"]
    fn all_engines_produce_pdf() {
        for engine in ["pdflatex", "xelatex", "lualatex"] {
            let raw = cool().execute(job(engine, HELLO), || true).unwrap();
            let output = String::from_utf8(raw).unwrap();
            assert!(output.contains("JVBERi0"), "{} failed: {}", engine, output);
        }
    }

    #[test]
    #[ignore = "requires Docker and the managed TeX Live image"]
    fn cancelling_at_any_moment_leaves_no_container() {
        for delay in [0, 20, 40, 60, 80, 120, 200, 400, 900] {
            let machine = cool();
            let mut name = String::new();
            let start = Instant::now();
            let result = machine.execute(endless(), || {
                if let Some(current) = lock(&machine.containers).keys().next() {
                    name = current.clone();
                }
                start.elapsed() < Duration::from_millis(delay) || name.is_empty()
            });
            assert_eq!(result, Err(Failure::Unauthorized));
            assert!(start.elapsed() < Duration::from_millis(delay + 400));
            wait("removal", || machine.idle());
            assert!(!exists(&machine, &name), "left after {delay} ms");
        }
    }

    #[test]
    #[ignore = "requires Docker and the managed TeX Live image"]
    fn both_limits_inside_the_container_end_a_build_with_a_verdict() {
        for (from, to) in [
            ("COMPILE_SECONDS = 110", "COMPILE_SECONDS = 2"),
            // The alarm alone, as if the first limit had not worked.
            ("TOTAL_SECONDS = 120", "TOTAL_SECONDS = 3"),
        ] {
            assert!(RUNNER.contains(from));
            let mut input = endless();
            input.push(b'\n');
            let start = Instant::now();
            let raw = cool()
                .contain(
                    &RUNNER.replace(from, to),
                    input,
                    Duration::from_secs(30),
                    || None,
                )
                .unwrap();
            assert!(String::from_utf8(raw).unwrap().contains("Build timed out"));
            assert!(start.elapsed() < Duration::from_secs(15));
        }
    }

    #[test]
    #[ignore = "requires Docker and the managed TeX Live image"]
    fn the_container_ends_when_its_input_closes() {
        let machine = cool();
        let name = unique_name();
        let mut client = machine
            .docker()
            .args(flags())
            .args(["--name", &name, IMAGE, "python3", "-c", RUNNER])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = client.stdin.take().unwrap();
        stdin.write_all(&endless()).unwrap();
        stdin.write_all(b"\n").unwrap();
        wait("start", || exists(&machine, &name));
        thread::sleep(Duration::from_secs(1));
        assert!(exists(&machine, &name));
        drop(stdin);
        wait("exit", || !exists(&machine, &name));
        client.wait().unwrap();
    }
}

use std::{
    env, fs,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub const IMAGE: &str = "ghcr.io/nrynmish/krab-texlive@sha256:f6230672f0f2dacc4d1a1393dfb6e70a43ee5713276d6863fb3f2197ac1ba1ef";
const RUNNER: &str = include_str!("../../sandbox/runner.py");
const MAX_OUTPUT: u64 = 20_000_000;

pub fn docker() -> Command {
    let mut paths = vec![
        PathBuf::from("/usr/bin/docker"),
        PathBuf::from("/usr/local/bin/docker"),
        PathBuf::from("/Applications/Docker.app/Contents/Resources/bin/docker"),
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
    ];
    if let Some(home) = env::var_os("HOME") {
        paths.push(PathBuf::from(home).join(".docker/bin/docker"));
    }
    Command::new(
        paths
            .into_iter()
            .find(|p| p.is_file())
            .unwrap_or_else(|| "docker".into()),
    )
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

pub fn install() -> Result<(), String> {
    let status = docker()
        .args(["pull", IMAGE])
        .status()
        .map_err(|_| "Docker is unavailable")?;
    if status.success() {
        Ok(())
    } else {
        Err("Could not download the managed TeX Live image.".into())
    }
}

pub fn cool() -> bool {
    if let Ok(zones) = fs::read_dir("/sys/class/thermal") {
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

pub fn versions() -> Result<String, String> {
    let output = docker().args(flags()).args([IMAGE, "python3", "-c",
        "import json,subprocess; print(json.dumps({e:subprocess.check_output([e,'--version']).decode().splitlines()[0] for e in ['pdflatex','xelatex','lualatex']}))"])
        .output().map_err(|_| "Docker is unavailable")?;
    if !output.status.success() {
        return Err("Install the managed TeX Live image first.".into());
    }
    String::from_utf8(output.stdout).map_err(|_| "Invalid version response".into())
}

pub fn execute(input: Vec<u8>, mut authorized: impl FnMut() -> bool) -> Result<Vec<u8>, String> {
    if !cool() || !authorized() {
        return Err("Worker unavailable".into());
    }
    let name = format!("krab-{}", std::process::id());
    let mut child = docker()
        .args(flags())
        .args(["--name", &name, IMAGE, "python3", "-c", RUNNER])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "Unable to start isolated build")?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(MAX_OUTPUT + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err("Isolated build failed".into()),
            Ok(None) if start.elapsed().as_secs() < 125 && cool() && authorized() => {
                thread::sleep(Duration::from_millis(300));
            }
            _ => {
                let _ = docker().args(["rm", "-f", &name]).status();
                let _ = child.kill();
                let _ = child.wait();
                return Err("Build stopped".into());
            }
        }
    }
    match reader.join() {
        Ok(Ok(bytes)) if bytes.len() as u64 <= MAX_OUTPUT => Ok(bytes),
        _ => Err("Invalid worker output".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resource_and_isolation_flags() {
        let args = flags();
        for required in [
            "--network=none",
            "--read-only",
            "--cpus=0.4",
            "--memory=1024m",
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
        assert!(execute(Vec::new(), || false).is_err());
    }
}

#[cfg(test)]
mod integration {
    use super::*;

    #[test]
    #[ignore = "requires Docker and the managed TeX Live image"]
    fn all_engines_produce_pdf() {
        let data =
            "XGRvY3VtZW50Y2xhc3N7YXJ0aWNsZX0KXGJlZ2lue2RvY3VtZW50fQpLUkFCClxlbmR7ZG9jdW1lbnR9Cg==";
        for engine in ["pdflatex", "xelatex", "lualatex"] {
            let job = format!(
                r#"{{"engine":"{engine}","files":[{{"path":"main.tex","data":"{data}"}}]}}"#
            );
            let raw = execute(job.into_bytes(), || true).unwrap();
            let output = String::from_utf8(raw).unwrap();
            assert!(output.contains("JVBERi0"), "{} failed: {}", engine, output);
        }
    }
}

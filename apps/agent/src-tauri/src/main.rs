#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod isolation;

use reqwest::{blocking::Client, redirect::Policy, Url};
use serde_json::{json, Value};
use std::{
    io::Read,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

static ACTIVE: AtomicBool = AtomicBool::new(false);
static BUSY: AtomicBool = AtomicBool::new(false);

struct Connection {
    client: Client,
    url: Url,
    key: String,
}

impl Connection {
    fn new(pair: &str) -> Result<Self, String> {
        let (origin, key) = pair.trim().split_once('#').ok_or("Paste the pairing code from KRAB")?;
        let mut url = Url::parse(origin).map_err(|_| "Invalid server address")?;
        if !(url.scheme() == "https" || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
            || key.len() != 43 || !url.username().is_empty() || url.password().is_some()
            || url.path() != "/" || url.query().is_some() {
            return Err("Invalid pairing code".into());
        }
        url.set_path("/api/worker");
        let client = Client::builder().timeout(Duration::from_secs(12)).redirect(Policy::none())
            .build().map_err(|_| "Network client unavailable")?;
        Ok(Self { client, url, key: key.to_owned() })
    }

    fn post(&self, data: Value) -> Result<Value, String> {
        let response = self.client.post(self.url.clone()).bearer_auth(&self.key).json(&data)
            .send().map_err(|_| "Coordinator unreachable")?;
        if response.status().as_u16() == 401 {
            ACTIVE.store(false, Ordering::SeqCst);
            return Err("Pairing revoked. Disconnect and pair again.".into());
        }
        if !response.status().is_success() { return Err("Request rejected".into()); }
        serde_json::from_reader(response.take(72_000_000)).map_err(|_| "Invalid coordinator response".into())
    }
}

fn active() -> bool { ACTIVE.load(Ordering::SeqCst) }

fn poll(pair: String, versions: Value) -> Result<String, String> {
    let server = Connection::new(&pair)?;
    if !active() { return Ok("Paused".into()); }
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    let free = system.available_memory() / (1024 * 1024);
    if free < 1536 || !isolation::cool() { return Ok("Waiting for resources".into()); }
    let response = server.post(json!({"op":"poll","freeMiB":free,"versions":versions}))?;
    let job = &response["job"];
    if job.is_null() { return Ok("Available for builds".into()); }
    let id = &job["id"];
    let lease = &job["lease"];
    let beat = json!({"op":"beat","id":id,"lease":lease});
    let mut last = Instant::now();
    let mut lost = false;
    let input = serde_json::to_vec(&json!({"engine":job["engine"],"files":job["files"]}))
        .map_err(|_| "Invalid job")?;
    let result = isolation::execute(input, || {
        if !active() { return false; }
        if last.elapsed().as_secs() >= 7 {
            lost = server.post(beat.clone()).is_err();
            last = Instant::now();
        }
        !lost
    });
    if !active() || lost {
        let _ = server.post(json!({"op":"pause"}));
        return Ok("Lease released".into());
    }
    let output: Value = match result {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(json!({"log":"Invalid build result"})),
        Err(message) => json!({"log":message}),
    };
    let mut finish = json!({"op":"finish","id":id,"lease":lease,"log":output["log"].as_str().unwrap_or("Build failed")});
    if let Some(pdf) = output["pdf"].as_str() { finish["pdf"] = json!(pdf); }
    server.post(finish)?;
    Ok("Build reported".into())
}

#[tauri::command]
fn pause() { ACTIVE.store(false, Ordering::SeqCst); }

#[tauri::command]
fn detect() -> bool { isolation::detects_tex() }

#[tauri::command]
async fn install() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(isolation::install).await.map_err(|_| "Installation stopped")?
}

#[tauri::command]
async fn enable() -> Result<Value, String> {
    let raw = tauri::async_runtime::spawn_blocking(isolation::versions).await
        .map_err(|_| "Detection stopped")??;
    let versions = serde_json::from_str(&raw).map_err(|_| "No engines detected")?;
    ACTIVE.store(true, Ordering::SeqCst);
    Ok(versions)
}

#[tauri::command]
async fn tick(pair: String, versions: Value) -> Result<String, String> {
    if BUSY.swap(true, Ordering::SeqCst) { return Err("Waiting for previous build".into()); }
    let result = tauri::async_runtime::spawn_blocking(move || poll(pair, versions)).await;
    BUSY.store(false, Ordering::SeqCst);
    result.map_err(|_| "Worker stopped")?
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![detect, install, enable, pause, tick])
        .run(tauri::generate_context!())
        .expect("Could not start KRAB Worker");
}

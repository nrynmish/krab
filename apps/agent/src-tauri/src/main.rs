#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod input_limits;
mod isolation;
mod worker;

use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tauri::{async_runtime::spawn_blocking, Manager, RunEvent, State};
use worker::{Agent, Worker};

type Shared<'a> = State<'a, Arc<Agent>>;

/// Everything here may wait for Docker, the network or the disk.
async fn blocking<T: Send + 'static>(
    agent: Shared<'_>,
    run: impl FnOnce(&Agent) -> T + Send + 'static,
) -> Result<T, String> {
    let agent = agent.inner().clone();
    spawn_blocking(move || run(&agent))
        .await
        .map_err(|_| "Worker stopped".into())
}

#[tauri::command]
fn detect() -> bool {
    isolation::detects_tex()
}

#[tauri::command]
async fn install(agent: Shared<'_>) -> Result<(), String> {
    blocking(agent, |a| a.worker.machine.install()).await?
}

#[tauri::command]
fn paired(agent: Shared<'_>) -> Value {
    agent.paired()
}

#[tauri::command]
async fn connect(agent: Shared<'_>, code: String) -> Result<Value, String> {
    blocking(agent, move |a| a.connect(&code)).await?
}

#[tauri::command]
async fn disconnect(agent: Shared<'_>) -> Result<String, String> {
    blocking(agent, Agent::disconnect).await?
}

#[tauri::command]
async fn enable(agent: Shared<'_>) -> Result<u64, String> {
    blocking(agent, Agent::enable).await?
}

#[tauri::command]
async fn pause(agent: Shared<'_>, session: u64) -> Result<(), String> {
    blocking(agent, move |a| a.worker.pause(session)).await
}

#[tauri::command]
async fn tick(agent: Shared<'_>, session: u64) -> Result<Value, String> {
    blocking(agent, move |a| a.tick(session).report()).await
}

fn main() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            detect, install, paired, connect, disconnect, enable, pause, tick
        ])
        .build(tauri::generate_context!())
        .expect("Could not start KRAB Worker");
    // The window opens when the app runs, so it always finds the agent.
    let folder = app
        .path()
        .app_config_dir()
        .expect("No folder for the settings of this user");
    app.manage(Arc::new(Agent::new(
        Arc::new(Worker::default()),
        folder.join("pairing.json"),
    )));
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<Arc<Agent>>()
                .worker
                .shutdown(Duration::from_secs(8));
        }
    });
}

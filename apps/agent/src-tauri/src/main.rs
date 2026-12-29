#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod input_limits;
mod isolation;
mod worker;

use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tauri::{async_runtime::spawn_blocking, Manager, RunEvent, State};
use worker::Worker;

#[tauri::command]
async fn pause(worker: State<'_, Arc<Worker>>, session: u64) -> Result<(), String> {
    let worker = worker.inner().clone();
    spawn_blocking(move || worker.pause(session))
        .await
        .map_err(|_| "Worker stopped".into())
}

#[tauri::command]
fn detect() -> bool {
    isolation::detects_tex()
}

#[tauri::command]
async fn install(worker: State<'_, Arc<Worker>>) -> Result<(), String> {
    let worker = worker.inner().clone();
    spawn_blocking(move || worker.machine.install())
        .await
        .map_err(|_| "Installation stopped")?
}

#[tauri::command]
async fn enable(worker: State<'_, Arc<Worker>>, pair: String) -> Result<u64, String> {
    let worker = worker.inner().clone();
    spawn_blocking(move || worker.enable(&pair))
        .await
        .map_err(|_| "Detection stopped")?
}

#[tauri::command]
async fn tick(worker: State<'_, Arc<Worker>>, session: u64) -> Result<Value, String> {
    let worker = worker.inner().clone();
    spawn_blocking(move || worker.tick(session).report())
        .await
        .map_err(|_| "Worker stopped".into())
}

fn main() {
    tauri::Builder::default()
        .manage(Arc::new(Worker::default()))
        .invoke_handler(tauri::generate_handler![
            detect, install, enable, pause, tick
        ])
        .build(tauri::generate_context!())
        .expect("Could not start KRAB Worker")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Arc<Worker>>().shutdown(Duration::from_secs(8));
            }
        });
}

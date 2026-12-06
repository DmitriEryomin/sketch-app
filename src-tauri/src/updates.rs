use std::{ffi::OsStr, time::Duration};
use tauri::{async_runtime::Mutex, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub type PendingUpdate = Mutex<Option<Update>>;

pub fn supported() -> bool {
    std::env::current_exe().is_ok_and(|exe| {
        exe.ancestors().nth(3).and_then(|path| path.extension()) == Some(OsStr::new("app"))
    })
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<String>, String> {
    if !supported() {
        return Ok(None);
    }
    let mut pending = pending.lock().await;
    *pending = None;
    let update = app
        .updater_builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?;
    let version = update.as_ref().map(|update| update.version.clone());
    *pending = update;
    Ok(version)
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
    version: String,
) -> Result<(), String> {
    let mut pending = pending.lock().await;
    let update = pending
        .take()
        .filter(|update| update.version == version)
        .ok_or("Check for updates again before installing.")?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| error.to_string())?;
    app.request_restart();
    Ok(())
}

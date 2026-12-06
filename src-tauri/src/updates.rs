use std::time::Duration;
use tauri::{async_runtime::Mutex, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub type PendingUpdate = Mutex<Option<Update>>;

#[cfg(target_os = "macos")]
pub fn supported() -> bool {
    std::env::current_exe().is_ok_and(|exe| {
        exe.ancestors()
            .nth(3)
            .and_then(|path| path.extension())
            .is_some_and(|extension| extension == "app")
    })
}

#[cfg(windows)]
pub fn supported() -> bool {
    use tauri::utils::{config::BundleType, platform::bundle_type};

    matches!(bundle_type(), Some(BundleType::Nsis))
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
    // On Windows the NSIS updater restarts the app after the installer finishes.
    if cfg!(target_os = "macos") {
        app.request_restart();
    }
    Ok(())
}

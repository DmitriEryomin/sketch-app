#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{fs, io::Write};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
struct ProjectFile {
    name: String,
    contents: String,
}

#[tauri::command]
async fn open_project(app: tauri::AppHandle) -> Result<Option<ProjectFile>, String> {
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("Sketch project", &["sk", "json"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let contents = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Untitled".into());
    Ok(Some(ProjectFile { name, contents }))
}

#[tauri::command]
async fn save_project(
    app: tauri::AppHandle,
    name: String,
    contents: String,
) -> Result<Option<String>, String> {
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("Sketch project", &["sk"])
        .set_file_name(format!("{name}.sk"))
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(
        path.parent().ok_or("The chosen folder is unavailable.")?,
    )
    .map_err(|error| error.to_string())?;
    temporary
        .write_all(contents.as_bytes())
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    temporary.persist(&path).map_err(|error| error.to_string())?;
    Ok(path.file_name().map(|name| name.to_string_lossy().into_owned()))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![open_project, save_project])
        .run(tauri::generate_context!())
        .expect("failed to run Sketch");
}

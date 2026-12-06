#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{fs, io::Write};
use tauri::{
    menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    AppHandle, Emitter, Manager,
};
use tauri_plugin_dialog::DialogExt;

#[cfg(target_os = "macos")]
mod tablet;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(windows, target_arch = "x86_64")
))]
mod updates;

#[tauri::command]
async fn native_pointer_available(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                let result = tablet::install(target).map_err(|error| error.to_string());
                let _ = sender.try_send(result);
            })
            .map_err(|error| error.to_string())?;
        receiver.recv().await.ok_or("Could not access AppKit.")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(false)
    }
}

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

#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(windows, target_arch = "x86_64")
))]
fn add_update_menu_item(app: &AppHandle, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
    if !updates::supported() {
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    let destination = menu.items()?.into_iter().next();
    #[cfg(windows)]
    let destination = menu.get(tauri::menu::HELP_SUBMENU_ID);

    if let Some(MenuItemKind::Submenu(submenu)) = destination {
        let check = MenuItem::with_id(
            app,
            "check-for-updates",
            "Check for Updates…",
            true,
            None::<&str>,
        )?;
        submenu.insert(&check, 1)?;
    }
    Ok(())
}

fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(windows, target_arch = "x86_64")
    ))]
    add_update_menu_item(app, &menu)?;
    let new = MenuItem::with_id(app, "project-new", "New", true, Some("CmdOrCtrl+N"))?;
    let open = MenuItem::with_id(app, "project-open", "Open…", true, Some("CmdOrCtrl+O"))?;
    let save = MenuItem::with_id(app, "project-save", "Save…", true, Some("CmdOrCtrl+S"))?;

    for item in menu.items()? {
        if let MenuItemKind::Submenu(submenu) = item {
            if submenu.text()? == "File" {
                let separator = PredefinedMenuItem::separator(app)?;
                submenu.insert_items(&[&new, &open, &save, &separator], 0)?;
                return Ok(menu);
            }
        }
    }

    let file = Submenu::with_items(app, "File", true, &[&new, &open, &save])?;
    menu.insert(&file, 0)?;
    Ok(menu)
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(windows, target_arch = "x86_64")
    ))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::PendingUpdate::default());

    builder
        .plugin(tauri_plugin_dialog::init())
        .menu(app_menu)
        .on_menu_event(|app, event| {
            let action = match event.id().as_ref() {
                "project-new" => "new",
                "project-open" => "open",
                "project-save" => "save",
                "check-for-updates" => "check-for-updates",
                _ => return,
            };
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = window.emit("project-menu", action) {
                    eprintln!("Could not deliver File menu action: {error}");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_project,
            save_project,
            native_pointer_available,
            #[cfg(any(
                all(target_os = "macos", target_arch = "aarch64"),
                all(windows, target_arch = "x86_64")
            ))]
            updates::check_update,
            #[cfg(any(
                all(target_os = "macos", target_arch = "aarch64"),
                all(windows, target_arch = "x86_64")
            ))]
            updates::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Sketch")
        .run(|_, _event| {
            #[cfg(target_os = "macos")]
            if matches!(_event, tauri::RunEvent::Exit) {
                tablet::uninstall();
            }
        });
}

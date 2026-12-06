mod backend;

use backend::{ensure_backend, BackendGuard};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, RunEvent, WindowEvent,
};

struct AppState(Mutex<Option<BackendGuard>>);

fn duiying_root() -> PathBuf {
    if let Ok(r) = std::env::var("DUIYING_ROOT") {
        return PathBuf::from(r);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(desktop) = exe.parent().and_then(|p| p.parent()) {
            if let Some(root) = desktop.parent() {
                if root.join("server.py").is_file() {
                    return root.to_path_buf();
                }
            }
        }
    }
    PathBuf::from(".")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let root = duiying_root();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .setup(move |app| {
            let guard = ensure_backend(&root)
                .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
            app.manage(AppState(Mutex::new(Some(guard))));

            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }

            let show_i = MenuItem::with_id(app, "show", "显示对影", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出对影", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .tooltip("对影")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("build tauri")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<AppState>() {
                    if let Ok(mut g) = state.0.lock() {
                        g.take();
                    }
                }
            }
        });
}

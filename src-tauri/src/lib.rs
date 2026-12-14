mod recent;

use tauri::{DragDropEvent, Manager, WebviewEvent};
use tauri_plugin_fs::FsExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            app.manage(recent::load(app.handle()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            recent::recent_files,
            recent::remember_recent,
            recent::forget_recent,
            recent::allow_recent,
        ])
        // The frontend may only read files the user chose. Files picked in the
        // Open dialog are added to the fs scope by the dialog plugin; do the
        // same, one file at a time, for PDFs dropped onto the window.
        .on_webview_event(|webview, event| {
            if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                let scope = webview.fs_scope();
                for path in paths {
                    let is_pdf = path
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
                    if is_pdf && path.is_file() {
                        let _ = scope.allow_file(path);
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

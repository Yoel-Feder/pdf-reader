use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, DragDropEvent, Emitter, Manager, State, WebviewEvent};
use tauri_plugin_fs::FsExt;

/// Event sent to the UI when Windows hands an already running app a PDF to open
/// (double-click in Explorer while a window is open).
const OPEN_FILE_EVENT: &str = "open-file";

/// The PDF this process was launched with, kept until the UI asks for it.
/// The UI may not be listening yet at launch, so it pulls this once on load.
#[derive(Default)]
struct LaunchFile(Mutex<Option<String>>);

fn is_pdf(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        && path.is_file()
}

/// Finds the PDF in a command line such as `"PDF Reader.exe" "C:\Docs\file.pdf"`.
/// Arguments are resolved against `cwd`. Anything that is not an existing .pdf
/// file is ignored.
fn pdf_from_args<I: IntoIterator<Item = String>>(args: I, cwd: &Path) -> Option<PathBuf> {
    args.into_iter()
        .skip(1) // the executable itself
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| {
            let p = PathBuf::from(arg);
            if p.is_absolute() { p } else { cwd.join(p) }
        })
        .find(|p| is_pdf(p))
}

/// Lets the UI read exactly this one file, and nothing else, then returns the
/// path as the UI should pass it to `readFile`.
fn allow(app: &AppHandle, path: &Path) -> Option<String> {
    app.fs_scope().allow_file(path).ok()?;
    Some(path.to_string_lossy().into_owned())
}

/// Called once by the UI on startup: the PDF the app was opened with, if any.
#[tauri::command]
fn take_launch_file(state: State<'_, LaunchFile>) -> Option<String> {
    state.0.lock().ok()?.take()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be the first plugin. When a PDF is double-clicked while the app
        // is already open, Windows starts a second copy; this plugin stops it
        // and hands its command line to the running copy instead.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Some(path) = pdf_from_args(argv, Path::new(&cwd)).and_then(|p| allow(app, &p)) {
                let _ = app.emit_to("main", OPEN_FILE_EVENT, path);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(LaunchFile::default())
        .setup(|app| {
            // First launch: e.g. a PDF double-clicked in Explorer with no window open.
            let cwd = std::env::current_dir().unwrap_or_default();
            if let Some(path) = pdf_from_args(std::env::args(), &cwd).and_then(|p| allow(app.handle(), &p)) {
                *app.state::<LaunchFile>().0.lock().unwrap() = Some(path);
            }
            Ok(())
        })
        // The frontend may only read files the user chose. Files picked in the
        // Open dialog are added to the fs scope by the dialog plugin; do the
        // same, one file at a time, for PDFs dropped onto the window and for
        // the PDF the app was launched with (above).
        .on_webview_event(|webview, event| {
            if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                let scope = webview.fs_scope();
                for path in paths {
                    if is_pdf(path) {
                        let _ = scope.allow_file(path);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![take_launch_file])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_only_existing_pdfs() {
        let dir = std::env::temp_dir().join("pdf-reader-args-test");
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("Report Q4.PDF");
        let txt = dir.join("notes.txt");
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        std::fs::write(&txt, b"x").unwrap();

        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let exe = "PDF Reader.exe";

        // Absolute path, as Explorer passes it.
        assert_eq!(pdf_from_args(args(&[exe, pdf.to_str().unwrap()]), Path::new("/")), Some(pdf.clone()));
        // Relative path, resolved against the second instance's cwd.
        assert_eq!(pdf_from_args(args(&[exe, "Report Q4.PDF"]), &dir), Some(pdf.clone()));
        // Not a PDF, missing file, flags, or nothing at all.
        assert_eq!(pdf_from_args(args(&[exe, txt.to_str().unwrap()]), &dir), None);
        assert_eq!(pdf_from_args(args(&[exe, "missing.pdf"]), &dir), None);
        assert_eq!(pdf_from_args(args(&[exe, "--flag"]), &dir), None);
        assert_eq!(pdf_from_args(args(&[exe]), &dir), None);
        // The executable itself is never taken, even if it ends in .pdf.
        assert_eq!(pdf_from_args(args(&[pdf.to_str().unwrap()]), &dir), None);
    }
}

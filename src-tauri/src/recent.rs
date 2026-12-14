//! Recently opened PDFs.
//!
//! The UI may only read files the user chose (picked, dropped, or opened from
//! Explorer). Reopening a recent file from an earlier session needs read access
//! again, so the list is kept here on the native side: a path is only added
//! while the user's choice is already in the fs scope, and only paths on that
//! list can be put back into the scope later. The UI cannot add arbitrary paths.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_fs::FsExt;

const MAX_RECENT: usize = 15;
const FILE_NAME: &str = "recent.json";

#[derive(Default)]
pub struct Recent(Mutex<Vec<String>>);

fn store_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(FILE_NAME))
}

/// Load the saved list at startup. A missing or unreadable file means an empty list.
pub fn load<R: Runtime>(app: &AppHandle<R>) -> Recent {
    let list = store_path(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|p| is_pdf(Path::new(p)))
        .take(MAX_RECENT)
        .collect();
    Recent(Mutex::new(list))
}

fn save<R: Runtime>(app: &AppHandle<R>, list: &[String]) {
    let Some(path) = store_path(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec_pretty(list) {
        let _ = std::fs::write(path, json);
    }
}

fn is_pdf(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// Windows paths are case-insensitive.
fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

/// The recent list, newest first, leaving out files that no longer exist.
#[tauri::command]
pub fn recent_files(state: State<'_, Recent>) -> Vec<String> {
    let list = state.0.lock().unwrap();
    list.iter().filter(|p| Path::new(p).is_file()).cloned().collect()
}

/// Put a PDF the user just opened at the top of the list. Ignored unless the
/// UI is already allowed to read it, i.e. the user chose it.
#[tauri::command]
pub fn remember_recent<R: Runtime>(app: AppHandle<R>, state: State<'_, Recent>, path: String) -> Vec<String> {
    let mut list = state.0.lock().unwrap();
    if is_pdf(Path::new(&path)) && app.fs_scope().is_allowed(&path) {
        list.retain(|p| !same_path(p, &path));
        list.insert(0, path);
        list.truncate(MAX_RECENT);
        save(&app, &list);
    }
    list.clone()
}

/// Remove one file from the list (for example after it failed to open).
#[tauri::command]
pub fn forget_recent<R: Runtime>(app: AppHandle<R>, state: State<'_, Recent>, path: String) -> Vec<String> {
    let mut list = state.0.lock().unwrap();
    list.retain(|p| !same_path(p, &path));
    save(&app, &list);
    list.clone()
}

/// Let the UI read a file from the recent list again. Returns false for any
/// path that is not on the list, is not a PDF, or no longer exists.
#[tauri::command]
pub fn allow_recent<R: Runtime>(app: AppHandle<R>, state: State<'_, Recent>, path: String) -> bool {
    let list = state.0.lock().unwrap();
    let Some(entry) = list.iter().find(|p| same_path(p, &path)) else { return false };
    let file = Path::new(entry);
    is_pdf(file) && file.is_file() && app.fs_scope().allow_file(file).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_extension_check() {
        assert!(is_pdf(Path::new("C:\\docs\\a.PDF")));
        assert!(is_pdf(Path::new("/x/b.pdf")));
        assert!(!is_pdf(Path::new("/x/b.pdf.exe")));
        assert!(!is_pdf(Path::new("/x/secrets")));
    }
}

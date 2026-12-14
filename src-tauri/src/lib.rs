use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{DragDropEvent, Manager, State, WebviewEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;

#[cfg(windows)]
mod share;

/// Where the current export goes. Chosen by the user in a Save or folder
/// dialog shown from Rust, and kept on the Rust side so the frontend never gets
/// general write access: it can only hand over the exported bytes, and Rust
/// checks their type and decides the file name.
enum ExportTarget {
    /// One file picked in the Save dialog.
    File { path: PathBuf, kind: ExportKind },
    /// A folder for page images, plus the base name for the files.
    Folder { dir: PathBuf, stem: String },
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum ExportKind {
    Docx,
    Png,
}

impl ExportKind {
    fn ext(self) -> &'static str {
        match self {
            ExportKind::Docx => "docx",
            ExportKind::Png => "png",
        }
    }
    fn label(self) -> &'static str {
        match self {
            ExportKind::Docx => "Word document",
            ExportKind::Png => "PNG image",
        }
    }
    /// Check the file signature so only real exports get written.
    fn matches(self, bytes: &[u8]) -> bool {
        match self {
            ExportKind::Docx => bytes.starts_with(b"PK\x03\x04"),
            ExportKind::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        }
    }
}

#[derive(Default)]
struct Export(Mutex<Option<ExportTarget>>);

/// Strip characters Windows does not allow in file names.
fn safe_file_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() {
        "document".into()
    } else {
        trimmed.chars().take(120).collect()
    }
}

/// Show the Save dialog for a .docx or .png export. Returns the chosen path,
/// or `None` if the user cancelled.
#[tauri::command]
async fn pick_export_file(
    window: tauri::WebviewWindow,
    export: State<'_, Export>,
    kind: ExportKind,
    suggested_name: String,
) -> Result<Option<String>, String> {
    *export.0.lock().unwrap() = None;
    let picked = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(format!("Save as {}", kind.label()))
        .set_file_name(format!(
            "{}.{}",
            safe_file_stem(&suggested_name),
            kind.ext()
        ))
        .add_filter(kind.label(), &[kind.ext()])
        .blocking_save_file();
    let Some(path) = picked else { return Ok(None) };
    let mut path = path.into_path().map_err(|e| e.to_string())?;
    let has_ext = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(kind.ext()));
    if !has_ext {
        path.as_mut_os_string().push(format!(".{}", kind.ext()));
    }
    let shown = path.display().to_string();
    *export.0.lock().unwrap() = Some(ExportTarget::File { path, kind });
    Ok(Some(shown))
}

/// Show the folder picker for "All pages" image export. Returns the folder,
/// or `None` if the user cancelled.
#[tauri::command]
async fn pick_export_folder(
    window: tauri::WebviewWindow,
    export: State<'_, Export>,
    base_name: String,
) -> Result<Option<String>, String> {
    *export.0.lock().unwrap() = None;
    let picked = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a folder for the page images")
        .blocking_pick_folder();
    let Some(dir) = picked else { return Ok(None) };
    let dir = dir.into_path().map_err(|e| e.to_string())?;
    let shown = dir.display().to_string();
    let stem = safe_file_stem(&base_name);
    *export.0.lock().unwrap() = Some(ExportTarget::Folder { dir, stem });
    Ok(Some(shown))
}

/// Pick a file name in `dir` that does not exist yet: "name.png", then
/// "name (2).png", "name (3).png", ...
fn unused_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() {
        return first;
    }
    (2..)
        .map(|i| dir.join(format!("{stem} ({i}).{ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

/// Write exported bytes (raw request body) to the place picked with
/// `pick_export_file` or `pick_export_folder`. For a folder, header `x-page`
/// gives the page number and `x-page-digits` the zero-pad width, so files sort
/// in page order in Explorer. Returns the path written.
#[tauri::command]
async fn write_export(
    request: tauri::ipc::Request<'_>,
    export: State<'_, Export>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw file bytes".into());
    };
    let header =
        |name: &str| -> Option<u32> { request.headers().get(name)?.to_str().ok()?.parse().ok() };
    let path = match &*export.0.lock().unwrap() {
        None => return Err("no export location chosen".into()),
        Some(ExportTarget::File { path, kind }) => {
            if !kind.matches(bytes) {
                return Err(format!("not a {}", kind.label()));
            }
            path.clone()
        }
        Some(ExportTarget::Folder { dir, stem }) => {
            if !ExportKind::Png.matches(bytes) {
                return Err("not a PNG image".into());
            }
            let page = header("x-page").ok_or("missing page number")?;
            let digits = header("x-page-digits").unwrap_or(1).clamp(1, 6) as usize;
            unused_path(dir, &format!("{stem} - page {page:0digits$}"), "png")
        }
    };
    std::fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

/// Open the Windows share sheet for the PDF at `path`. Only files the user
/// opened in this app (and so are in the fs read scope) can be shared.
#[tauri::command]
async fn share_file(window: tauri::WebviewWindow, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    let is_pdf = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if !is_pdf || !path.is_file() || !window.fs_scope().is_allowed(&path) {
        return Err("Only the open PDF can be shared.".into());
    }
    #[cfg(windows)]
    {
        share::show_share_sheet(window, path).await
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("Sharing is only available on Windows.".into())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            app.manage(Export::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_export_file,
            pick_export_folder,
            write_export,
            share_file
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_stem_is_made_safe() {
        assert_eq!(safe_file_stem("report.v2"), "report.v2");
        assert_eq!(safe_file_stem("a/b\\c:d*?"), "a_b_c_d__");
        assert_eq!(safe_file_stem("..\\..\\evil"), ".._.._evil");
        assert_eq!(safe_file_stem("  ...  "), "document");
        assert_eq!(safe_file_stem(""), "document");
    }

    #[test]
    fn export_kind_checks_signature() {
        assert!(ExportKind::Png.matches(b"\x89PNG\r\n\x1a\nrest"));
        assert!(!ExportKind::Png.matches(b"PK\x03\x04"));
        assert!(ExportKind::Docx.matches(b"PK\x03\x04rest"));
        assert!(!ExportKind::Docx.matches(b"%PDF-1.7"));
    }

    #[test]
    fn unused_path_adds_counter() {
        let dir = std::env::temp_dir().join(format!("pdf-reader-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = unused_path(&dir, "x - page 1", "png");
        assert_eq!(a, dir.join("x - page 1.png"));
        std::fs::write(&a, b"").unwrap();
        assert_eq!(
            unused_path(&dir, "x - page 1", "png"),
            dir.join("x - page 1 (2).png")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

//! Saving edited PDFs. The UI never gets file write access: it asks Rust for
//! a target (the PDF it already has open, or a new file picked in a Save
//! dialog shown from here), then hands over the bytes, which are written only
//! if they look like a PDF.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::State;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;

use crate::safe_file_stem;

/// Where the next `write_pdf` goes. Cleared after each write.
#[derive(Default)]
pub struct SaveTarget(Mutex<Option<PathBuf>>);

fn has_pdf_ext(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}

/// Save over a PDF that is open in the app. Only files the user opened (and
/// so are in the read scope) can be overwritten, and only .pdf files.
#[tauri::command]
pub fn set_save_target(
    window: tauri::WebviewWindow,
    target: State<'_, SaveTarget>,
    path: String,
) -> Result<(), String> {
    let path = PathBuf::from(path);
    *target.0.lock().unwrap() = None;
    if !has_pdf_ext(&path) || !path.is_file() || !window.fs_scope().is_allowed(&path) {
        return Err("Only an open PDF can be saved over.".into());
    }
    *target.0.lock().unwrap() = Some(path);
    Ok(())
}

/// Show the Save As dialog. Returns the chosen path, or `None` if cancelled.
/// The new file becomes readable by the UI, like a file picked in Open.
#[tauri::command]
pub async fn pick_save_pdf(
    window: tauri::WebviewWindow,
    target: State<'_, SaveTarget>,
    suggested_name: String,
) -> Result<Option<String>, String> {
    *target.0.lock().unwrap() = None;
    let picked = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Save PDF as")
        .set_file_name(format!("{}.pdf", safe_file_stem(&suggested_name)))
        .add_filter("PDF document", &["pdf"])
        .blocking_save_file();
    let Some(path) = picked else { return Ok(None) };
    let mut path = path.into_path().map_err(|e| e.to_string())?;
    if !has_pdf_ext(&path) {
        path.as_mut_os_string().push(".pdf");
    }
    window
        .fs_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    let shown = path.to_string_lossy().into_owned();
    *target.0.lock().unwrap() = Some(path);
    Ok(Some(shown))
}

/// Write the PDF bytes (raw request body) to the chosen target. The file is
/// written next to the target first and then moved over it, so a failed save
/// never leaves a half-written PDF behind.
#[tauri::command]
pub async fn write_pdf(
    request: tauri::ipc::Request<'_>,
    target: State<'_, SaveTarget>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw file bytes".into());
    };
    if !is_pdf_bytes(bytes) {
        return Err("not a PDF".into());
    }
    let path = target
        .0
        .lock()
        .unwrap()
        .take()
        .ok_or("no save location chosen")?;
    write_replacing(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

fn is_pdf_bytes(bytes: &[u8]) -> bool {
    // Allow a little junk before the header, as PDF readers do.
    bytes.len() > 8 && bytes[..bytes.len().min(1024)].windows(5).any(|w| w == b"%PDF-")
}

fn write_replacing(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = path.with_file_name(format!(".{name}.saving"));
    std::fs::write(&tmp, bytes)?;
    // On Windows, rename replaces an existing file (MoveFileEx with REPLACE_EXISTING).
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_pdf_signature() {
        assert!(is_pdf_bytes(b"%PDF-1.7\n%..."));
        assert!(is_pdf_bytes(b"\xef\xbb\xbf%PDF-1.4 rest"));
        assert!(!is_pdf_bytes(b"PK\x03\x04 not a pdf"));
        assert!(!is_pdf_bytes(b"%PDF-"));
    }

    #[test]
    fn replaces_existing_file() {
        let dir = std::env::temp_dir().join(format!("folio-save-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.pdf");
        std::fs::write(&p, b"old").unwrap();
        write_replacing(&p, b"%PDF-new").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"%PDF-new");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "temp file left behind");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

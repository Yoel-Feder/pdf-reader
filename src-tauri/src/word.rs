//! Word document to PDF, using Microsoft Word itself when it is installed, so
//! the PDF looks exactly like the document.
//!
//! Safety:
//! - Only a file the user picked in the Open dialog (so it is in the read
//!   scope) can be converted, and only Word document types.
//! - Word runs hidden, opens the file read only, with macros forced off and
//!   without adding it to Word's recent files. A dummy password makes a
//!   protected document fail instead of showing a hidden prompt.
//! - The PowerShell script is fixed text. The file paths reach it only as
//!   environment variables, never as part of the script, so a file name can't
//!   inject commands. PowerShell is started by its full path in System32.
//! - The PDF goes to a temporary file, is read back, checked to be a PDF and
//!   deleted. The UI then saves it through the usual Save dialog.

use std::path::{Path, PathBuf};

use tauri::ipc::Response;
use tauri_plugin_fs::FsExt;

/// Error text the UI recognizes to fall back to its own simple conversion.
pub const NO_WORD: &str = "WORD_NOT_INSTALLED";

const WORD_EXT: &[&str] = &["doc", "docx", "rtf", "odt"];

fn is_word_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| WORD_EXT.iter().any(|w| e.eq_ignore_ascii_case(w)))
}

#[tauri::command]
pub async fn word_to_pdf(window: tauri::WebviewWindow, path: String) -> Result<Response, String> {
    let path = PathBuf::from(path);
    if !is_word_file(&path) || !path.is_file() || !window.fs_scope().is_allowed(&path) {
        return Err("Only a Word document you picked can be converted.".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || convert(&path))
        .await
        .map_err(|e| e.to_string())??;
    if !bytes.starts_with(b"%PDF") {
        return Err("Word did not produce a PDF.".into());
    }
    Ok(Response::new(bytes))
}

#[cfg(windows)]
const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
try { $word = New-Object -ComObject Word.Application } catch { exit 3 }
$code = 0
try {
  $word.Visible = $false
  $word.DisplayAlerts = 0
  $word.AutomationSecurity = 3
  $doc = $word.Documents.Open($env:FOLIO_IN, $false, $true, $false, 'folio-no-password')
  $doc.ExportAsFixedFormat($env:FOLIO_OUT, 17)
  $doc.Close($false)
} catch { $code = 4 }
finally { $word.Quit() }
exit $code
"#;

/// Base64 of the script as UTF-16LE, for PowerShell's -EncodedCommand.
#[cfg(any(windows, test))]
fn encode_command(script: &str) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

#[cfg(windows)]
fn convert(input: &Path) -> Result<Vec<u8>, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const TIMEOUT: Duration = Duration::from_secs(180);

    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let powershell = root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let out = std::env::temp_dir().join(format!("folio-word-{}-{nanos}.pdf", std::process::id()));

    let mut child = Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encode_command(SCRIPT)])
        .env("FOLIO_IN", input)
        .env("FOLIO_OUT", &out)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|_| NO_WORD.to_string())?;
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if start.elapsed() > TIMEOUT {
            let _ = child.kill();
            let _ = std::fs::remove_file(&out);
            return Err("Word took too long to convert this file.".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    let result = match status.code() {
        Some(0) => std::fs::read(&out).map_err(|_| "Word did not produce a PDF.".to_string()),
        Some(3) => Err(NO_WORD.to_string()),
        _ => Err("Word could not convert this file (it may be damaged or password protected).".into()),
    };
    let _ = std::fs::remove_file(&out);
    result
}

#[cfg(not(windows))]
fn convert(_input: &Path) -> Result<Vec<u8>, String> {
    Err(NO_WORD.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_word_documents() {
        assert!(is_word_file(Path::new(r"C:\a\Report.DOCX")));
        assert!(is_word_file(Path::new("x.rtf")));
        assert!(!is_word_file(Path::new("x.docm"))); // macro-enabled
        assert!(!is_word_file(Path::new("x.exe")));
        assert!(!is_word_file(Path::new("docx")));
    }

    #[test]
    fn encodes_like_powershell_expects() {
        // "ab" as UTF-16LE is 61 00 62 00.
        assert_eq!(encode_command("ab"), "YQBiAA==");
        assert_eq!(encode_command("a"), "YQA=");
    }
}

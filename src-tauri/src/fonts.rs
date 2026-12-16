//! Windows fonts for "Edit text". New text is written into the PDF in the
//! Windows font that best matches the original, so the UI asks for that
//! font's file here.
//!
//! Read only, and only from the Windows Fonts folder: the UI names a file
//! from a fixed list of the fonts that come with Windows, never a path, so it
//! cannot read anything else.

use std::path::PathBuf;

use tauri::ipc::Response;

/// The font files the UI may ask for (Windows' own fonts, regular, bold,
/// italic and bold italic).
const ALLOWED: &[&str] = &[
    "arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf",
    "times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf",
    "cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf",
    "calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf",
    "verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf",
    "tahoma.ttf", "tahomabd.ttf",
    "georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf",
    "segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf",
    "trebuc.ttf", "trebucbd.ttf", "trebucit.ttf", "trebucbi.ttf",
    "consola.ttf", "consolab.ttf", "consolai.ttf", "consolaz.ttf",
    "comic.ttf", "comicbd.ttf", "comici.ttf", "comicz.ttf",
    "pala.ttf", "palab.ttf", "palai.ttf", "palabi.ttf",
    "constan.ttf", "constanb.ttf", "constani.ttf", "constanz.ttf",
    "corbel.ttf", "corbelb.ttf", "corbeli.ttf", "corbelz.ttf",
    "candara.ttf", "candarab.ttf", "candarai.ttf", "candaraz.ttf",
    "impact.ttf", "lucon.ttf",
    // Hebrew (Windows' Hebrew supplemental fonts, when installed).
    "david.ttf", "davidbd.ttf", "frank.ttf", "mriam.ttf", "gisha.ttf", "gishabd.ttf", "nrkis.ttf",
];

/// Larger than any font that ships with Windows.
const MAX_FONT_BYTES: u64 = 40 * 1024 * 1024;

fn is_allowed(file: &str) -> bool {
    ALLOWED.contains(&file)
}

/// TrueType or OpenType data, by its first four bytes.
fn looks_like_font(bytes: &[u8]) -> bool {
    matches!(bytes.get(..4), Some([0, 1, 0, 0]) | Some(b"OTTO") | Some(b"true"))
}

fn fonts_dir() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("Fonts")
}

/// The bytes of one Windows font file, named from the list above.
#[tauri::command]
pub fn system_font(file: String) -> Result<Response, String> {
    let file = file.to_ascii_lowercase();
    if !is_allowed(&file) {
        return Err("That font is not available.".into());
    }
    let path = fonts_dir().join(&file);
    let size = std::fs::metadata(&path).map_err(|_| "Font not found.".to_string())?.len();
    if size > MAX_FONT_BYTES {
        return Err("Font file is too large.".into());
    }
    let bytes = std::fs::read(&path).map_err(|_| "Could not read the font.".to_string())?;
    if !looks_like_font(&bytes) {
        return Err("Not a font file.".into());
    }
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_font_files() {
        assert!(is_allowed("arial.ttf"));
        assert!(!is_allowed("../win.ini"));
        assert!(!is_allowed(r"..\..\Users\me\secret.txt"));
        assert!(!is_allowed("arial.ttf/../../x"));
        assert!(!is_allowed(""));
        assert!(ALLOWED.iter().all(|f| !f.contains(['/', '\\', ':']) && f.ends_with(".ttf")));
    }

    #[test]
    fn font_signature() {
        assert!(looks_like_font(&[0, 1, 0, 0, 9]));
        assert!(looks_like_font(b"OTTO...."));
        assert!(!looks_like_font(b"MZ\x90\x00"));
        assert!(!looks_like_font(b"ab"));
    }
}

//! Windows fonts for "Edit text". New text is written into the PDF in the
//! Windows font that best matches the original, so the UI asks for that
//! font's file here.
//!
//! Read only, and only from the Windows Fonts folders (the system one and the
//! signed-in user's own): the UI names a bare file name, never a path, and
//! only .ttf/.otf files that are really in one of those folders are read, so
//! nothing else on the PC can be reached.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;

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

/// Fonts installed for the signed-in user only (Settings > Fonts, "Install for me").
fn user_fonts_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Fonts"))
}

fn font_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![fonts_dir()];
    dirs.extend(user_fonts_dir());
    dirs
}

/// A bare .ttf or .otf file name: no folders, drive letters or "..".
fn is_font_file_name(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    !file.is_empty()
        && file.len() <= 255
        && !file.contains(['/', '\\', ':', '\0'])
        && !file.starts_with('.')
        && (lower.ends_with(".ttf") || lower.ends_with(".otf"))
}

/// Where an installed font file is: in one of the font folders itself (not
/// through a link to somewhere else).
fn find_font(file: &str) -> Option<PathBuf> {
    if !is_font_file_name(file) {
        return None;
    }
    font_dirs().into_iter().find_map(|dir| {
        let path = dir.join(file);
        let real = path.canonicalize().ok()?;
        let real_dir = dir.canonicalize().ok()?;
        (real.parent() == Some(real_dir.as_path()) && real.is_file()).then_some(real)
    })
}

/// The bytes of one installed font file, by its file name.
#[tauri::command]
pub fn system_font(file: String) -> Result<Response, String> {
    let lower = file.to_ascii_lowercase();
    // Windows' own fonts by their fixed names; any other installed font (or one
    // of those installed only for this user) must be found in a font folder.
    let system = fonts_dir().join(&lower);
    let path = if is_allowed(&lower) && system.is_file() {
        system
    } else {
        find_font(&file).ok_or_else(|| "That font is not available.".to_string())?
    };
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

/// One installed font file, as the UI needs it to match a PDF's font.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FontInfo {
    /// The family name (as Windows shows it, e.g. "Guttman Frank").
    pub family: String,
    /// The PostScript name (e.g. "GuttmanFrank-Bold"), what PDFs usually name.
    pub postscript: String,
    pub bold: bool,
    pub italic: bool,
    /// Has Hebrew letters.
    pub hebrew: bool,
    pub file: String,
}

/// The fonts installed on this PC (system-wide and for this user), read from
/// each file's name table only: quick even with hundreds of fonts.
#[tauri::command]
pub async fn installed_fonts() -> Vec<FontInfo> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut out = Vec::new();
        for dir in font_dirs() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !is_font_file_name(&name) || !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                if let Some(info) = read_font_info(&entry.path(), name) {
                    out.push(info);
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

const MAX_TABLE: u32 = 1 << 20;

fn read_font_info(path: &Path, file: String) -> Option<FontInfo> {
    let mut f = File::open(path).ok()?;
    let mut head = [0u8; 12];
    f.read_exact(&mut head).ok()?;
    if !looks_like_font(&head) {
        return None;
    }
    let count = u16::from_be_bytes([head[4], head[5]]).min(64) as usize;
    let mut dir = vec![0u8; count * 16];
    f.read_exact(&mut dir).ok()?;
    let mut table = |tag: &[u8; 4]| -> Option<Vec<u8>> {
        let rec = dir.chunks_exact(16).find(|r| &r[..4] == tag)?;
        // (A table too short to hold anything is treated as missing.)
        let offset = u32::from_be_bytes(rec[8..12].try_into().ok()?);
        let len = u32::from_be_bytes(rec[12..16].try_into().ok()?);
        if !(4..=MAX_TABLE).contains(&len) {
            return None;
        }
        f.seek(SeekFrom::Start(offset as u64)).ok()?;
        let mut buf = vec![0u8; len as usize];
        f.read_exact(&mut buf).ok()?;
        Some(buf)
    };
    let names = table(b"name")?;
    let os2 = table(b"OS/2");
    let font_head = table(b"head");
    let (family, subfamily, postscript) = parse_names(&names)?;
    let mac_style = font_head.as_deref().and_then(|h| h.get(44..46)).map(|b| u16::from_be_bytes([b[0], b[1]])).unwrap_or(0);
    let fs_selection = os2.as_deref().and_then(|o| o.get(62..64)).map(|b| u16::from_be_bytes([b[0], b[1]])).unwrap_or(0);
    let sub = subfamily.to_ascii_lowercase();
    let bold = fs_selection & 0x20 != 0 || mac_style & 1 != 0 || sub.contains("bold");
    let italic = fs_selection & 1 != 0 || mac_style & 2 != 0 || sub.contains("italic") || sub.contains("oblique");
    // OS/2 code page bit 5 is Hebrew (1255).
    let hebrew = os2
        .as_deref()
        .filter(|o| o.get(0..2).is_some_and(|v| u16::from_be_bytes([v[0], v[1]]) >= 1))
        .and_then(|o| o.get(78..82))
        .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]) & (1 << 5) != 0)
        .unwrap_or(false);
    Some(FontInfo { family, postscript, bold, italic, hebrew, file })
}

/// Family (name 1), subfamily (2) and PostScript name (6), English Windows names preferred.
fn parse_names(t: &[u8]) -> Option<(String, String, String)> {
    let u16at = |i: usize| t.get(i..i + 2).map(|b| u16::from_be_bytes([b[0], b[1]]));
    let count = u16at(2)? as usize;
    let strings = u16at(4)? as usize;
    // (score, text) per name id.
    let mut best: [(i32, String); 3] = Default::default();
    for i in 0..count.min(512) {
        let r = 6 + i * 12;
        let (platform, encoding, lang, id, len, off) = (u16at(r)?, u16at(r + 2)?, u16at(r + 4)?, u16at(r + 6)?, u16at(r + 8)? as usize, u16at(r + 10)? as usize);
        let slot = match id { 1 => 0, 2 => 1, 6 => 2, _ => continue };
        let Some(raw) = t.get(strings + off..strings + off + len) else { continue };
        let (score, text) = match (platform, encoding) {
            (3, 0) | (3, 1) | (0, _) => {
                let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                (if platform == 3 && lang == 0x409 { 3 } else { 2 }, String::from_utf16_lossy(&units))
            }
            (1, 0) => (1, raw.iter().map(|&b| if b.is_ascii() { b as char } else { '?' }).collect()),
            _ => continue,
        };
        if score > best[slot].0 && !text.trim().is_empty() {
            best[slot] = (score, text.trim().to_string());
        }
    }
    let [(_, family), (_, sub), (_, ps)] = best;
    (!family.is_empty()).then_some((family, sub, ps))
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
    fn only_bare_font_file_names() {
        assert!(is_font_file_name("GuttmanFrank.ttf"));
        assert!(is_font_file_name("my font.OTF"));
        assert!(!is_font_file_name("../x.ttf"));
        assert!(!is_font_file_name(r"..\x.ttf"));
        assert!(!is_font_file_name(r"C:\x.ttf"));
        assert!(!is_font_file_name("C:x.ttf"));
        assert!(!is_font_file_name("..ttf"));
        assert!(!is_font_file_name("secret.txt"));
        assert!(!is_font_file_name("x.ttc"));
        assert!(!is_font_file_name(""));
        assert!(find_font("../../etc/passwd.ttf").is_none());
    }

    #[test]
    fn reads_names_from_a_real_font() {
        // Any TrueType font on a Linux test machine will do.
        let candidates = ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/freefont/FreeSerif.ttf"];
        let Some(path) = candidates.iter().map(Path::new).find(|p| p.exists()) else { return };
        let info = read_font_info(path, "x.ttf".into()).expect("parsed");
        assert!(!info.family.is_empty());
        assert!(!info.postscript.is_empty());
        if info.family == "DejaVu Sans" {
            assert!(info.bold);
            assert_eq!(info.postscript, "DejaVuSans-Bold");
        }
    }

    /// A tiny font file: just a name table (family "Test") and an OS/2 table of `os2_len` bytes.
    fn tiny_font(os2_len: usize) -> Vec<u8> {
        let family: Vec<u8> = "Test".encode_utf16().flat_map(|u| u.to_be_bytes()).collect();
        let mut name = vec![0, 0, 0, 1, 0, 18];
        name.extend([0, 3, 0, 1, 0x04, 0x09, 0, 1, 0, family.len() as u8, 0, 0]);
        name.extend(&family);
        let mut f = vec![0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0];
        let name_off = 12 + 2 * 16;
        let os2_off = name_off + name.len();
        for (tag, off, len) in [(b"name", name_off, name.len()), (b"OS/2", os2_off, os2_len)] {
            f.extend(tag);
            f.extend([0; 4]);
            f.extend((off as u32).to_be_bytes());
            f.extend((len as u32).to_be_bytes());
        }
        f.extend(&name);
        f.extend(vec![0; os2_len]);
        f
    }

    #[test]
    fn broken_tables_do_not_panic() {
        let dir = std::env::temp_dir().join(format!("folio-font-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for len in [0, 1, 2, 3, 70, 100] {
            let path = dir.join(format!("t{len}.ttf"));
            std::fs::write(&path, tiny_font(len)).unwrap();
            let info = read_font_info(&path, "t.ttf".into()).expect("name table read");
            assert_eq!(info.family, "Test");
            assert!(!info.hebrew);
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn font_signature() {
        assert!(looks_like_font(&[0, 1, 0, 0, 9]));
        assert!(looks_like_font(b"OTTO...."));
        assert!(!looks_like_font(b"MZ\x90\x00"));
        assert!(!looks_like_font(b"ab"));
    }
}

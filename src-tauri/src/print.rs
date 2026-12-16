//! Printing from Folio's own print window (src/print-dialog.ts).
//!
//! The UI lays the pages out in a hidden area that only shows when printing,
//! then asks Rust to print the window with the settings the user picked. On
//! Windows that goes through WebView2's print API, straight to the chosen
//! printer, so Edge's print preview (which shows the page too big to fit on
//! screen) never opens. "More printer settings" opens the Windows print dialog
//! instead.
//!
//! Only the printer name, copies, paper size, orientation, two-sided and
//! colour reach WebView2, and each is checked here first.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Printers {
    pub names: Vec<String>,
    /// The Windows default printer, if there is one.
    pub default: Option<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Duplex {
    One,
    Long,
    Short,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PrintJob {
    /// Empty for the Windows default printer.
    pub printer: String,
    pub copies: u32,
    pub landscape: bool,
    pub duplex: Duplex,
    pub color: bool,
    /// Paper size in inches, portrait (width is the short side).
    pub paper_width: f64,
    pub paper_height: f64,
}

impl PrintJob {
    /// Rejects anything the print window could not have sent.
    pub fn check(&self, printers: &[String]) -> Result<(), String> {
        if !(1..=999).contains(&self.copies) {
            return Err("Copies must be from 1 to 999.".into());
        }
        let ok = |v: f64| v.is_finite() && (2.0..=50.0).contains(&v);
        if !ok(self.paper_width) || !ok(self.paper_height) {
            return Err("Unknown paper size.".into());
        }
        if !self.printer.is_empty() && !printers.iter().any(|p| p == &self.printer) {
            return Err(format!("The printer \"{}\" was not found.", self.printer));
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn list_printers() -> Printers {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(win::printers).await.unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        Printers::default()
    }
}

/// Prints the window (its print area) with `job`, without any print dialog.
/// Returns when the printout has been handed to Windows.
#[tauri::command]
pub async fn print_now(window: tauri::WebviewWindow, job: PrintJob) -> Result<(), String> {
    #[cfg(windows)]
    {
        let printers = tauri::async_runtime::spawn_blocking(win::printers)
            .await
            .map_err(|e| e.to_string())?;
        job.check(&printers.names)?;
        win::print(window, job).await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, job);
        Err("unsupported".into())
    }
}

/// Opens the Windows print dialog for the window (its print area), for
/// printer settings Folio's own print window does not have.
#[tauri::command]
pub async fn print_with_system_dialog(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        win::system_dialog(window).await
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("unsupported".into())
    }
}

#[cfg(windows)]
mod win {
    use super::{Duplex, PrintJob, Printers};
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::PrintCompletedHandler;
    use windows::Win32::Graphics::Printing::{
        EnumPrintersW, GetDefaultPrinterW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL,
        PRINTER_INFO_4W,
    };
    use windows::core::{HSTRING, Interface, PWSTR};

    pub fn printers() -> Printers {
        let mut names = Vec::new();
        unsafe {
            let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
            let (mut needed, mut count) = (0u32, 0u32);
            // First call asks for the buffer size; it "fails" with ERROR_INSUFFICIENT_BUFFER.
            let _ = EnumPrintersW(flags, None, 4, None, &mut needed, &mut count);
            if needed > 0 {
                // u64 elements keep the buffer aligned for PRINTER_INFO_4W.
                let mut buf = vec![0u64; (needed as usize).div_ceil(8)];
                let bytes = std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, buf.len() * 8);
                if EnumPrintersW(flags, None, 4, Some(bytes), &mut needed, &mut count).is_ok() {
                    let infos = std::slice::from_raw_parts(buf.as_ptr() as *const PRINTER_INFO_4W, count as usize);
                    for info in infos {
                        if let Ok(name) = info.pPrinterName.to_string() {
                            names.push(name);
                        }
                    }
                }
            }
        }
        let default = unsafe {
            let mut len = 0u32;
            let _ = GetDefaultPrinterW(None, &mut len);
            if len == 0 {
                None
            } else {
                let mut buf = vec![0u16; len as usize];
                if GetDefaultPrinterW(Some(PWSTR(buf.as_mut_ptr())), &mut len).as_bool() {
                    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                    Some(String::from_utf16_lossy(&buf[..end]))
                } else {
                    None
                }
            }
        };
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        Printers { names, default }
    }

    /// Runs `f` with the window's WebView2 on the UI thread and waits for the
    /// result it sends back.
    async fn on_webview<F>(window: &tauri::WebviewWindow, f: F) -> Result<(), String>
    where
        F: FnOnce(ICoreWebView2_16, ICoreWebView2Environment6, std::sync::mpsc::Sender<Result<(), String>>)
            -> windows::core::Result<()>
            + Send
            + 'static,
    {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        window
            .with_webview(move |w| {
                let started = (|| -> windows::core::Result<()> {
                    let webview = unsafe { w.controller().CoreWebView2()? }.cast::<ICoreWebView2_16>()?;
                    let env = w.environment().cast::<ICoreWebView2Environment6>()?;
                    f(webview, env, tx.clone())
                })();
                if let Err(e) = started {
                    let _ = tx.send(Err(format!(
                        "Printing needs a newer Microsoft Edge WebView2 Runtime ({e})."
                    )));
                }
            })
            .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || rx.recv())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|_| "The print job did not finish.".to_string())?
    }

    pub async fn print(window: tauri::WebviewWindow, job: PrintJob) -> Result<(), String> {
        on_webview(&window, move |webview, env, tx| unsafe {
            let settings = env.CreatePrintSettings()?;
            settings.SetOrientation(if job.landscape {
                COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
            } else {
                COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
            })?;
            settings.SetPageWidth(job.paper_width)?;
            settings.SetPageHeight(job.paper_height)?;
            // The page layout (src/print.ts) sets its own margins.
            settings.SetMarginTop(0.0)?;
            settings.SetMarginBottom(0.0)?;
            settings.SetMarginLeft(0.0)?;
            settings.SetMarginRight(0.0)?;
            settings.SetScaleFactor(1.0)?;
            settings.SetShouldPrintBackgrounds(true)?;
            settings.SetShouldPrintHeaderAndFooter(false)?;
            settings.SetShouldPrintSelectionOnly(false)?;
            let settings2 = settings.cast::<ICoreWebView2PrintSettings2>()?;
            settings2.SetCopies(job.copies as i32)?;
            settings2.SetDuplex(match job.duplex {
                Duplex::One => COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED,
                Duplex::Long => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_LONG_EDGE,
                Duplex::Short => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_SHORT_EDGE,
            })?;
            settings2.SetColorMode(if job.color {
                COREWEBVIEW2_PRINT_COLOR_MODE_COLOR
            } else {
                COREWEBVIEW2_PRINT_COLOR_MODE_GRAYSCALE
            })?;
            if !job.printer.is_empty() {
                settings2.SetPrinterName(&HSTRING::from(job.printer.as_str()))?;
            }
            let handler = PrintCompletedHandler::create(Box::new(move |result, status| {
                let outcome = match (result, status) {
                    (Err(e), _) => Err(format!("Printing failed: {e}")),
                    (Ok(()), s) if s == COREWEBVIEW2_PRINT_STATUS_SUCCEEDED => Ok(()),
                    (Ok(()), s) if s == COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE => {
                        Err("The printer is not available. Check that it is on and connected.".into())
                    }
                    _ => Err("Printing failed. Try More printer settings to print with the Windows print window.".into()),
                };
                let _ = tx.send(outcome);
                Ok(())
            }));
            webview.Print(&settings, &handler)
        })
        .await
    }

    pub async fn system_dialog(window: tauri::WebviewWindow) -> Result<(), String> {
        on_webview(&window, |webview, _env, tx| unsafe {
            webview.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_SYSTEM)?;
            let _ = tx.send(Ok(()));
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> PrintJob {
        PrintJob {
            printer: String::new(),
            copies: 1,
            landscape: false,
            duplex: Duplex::One,
            color: true,
            paper_width: 8.5,
            paper_height: 11.0,
        }
    }

    #[test]
    fn checks_print_job() {
        let printers = vec!["Xerox B215".to_string()];
        assert!(job().check(&printers).is_ok());
        assert!(PrintJob { printer: "Xerox B215".into(), ..job() }.check(&printers).is_ok());
        assert!(PrintJob { printer: "Other".into(), ..job() }.check(&printers).is_err());
        assert!(PrintJob { copies: 0, ..job() }.check(&printers).is_err());
        assert!(PrintJob { copies: 1000, ..job() }.check(&printers).is_err());
        assert!(PrintJob { paper_width: f64::NAN, ..job() }.check(&printers).is_err());
        assert!(PrintJob { paper_height: 500.0, ..job() }.check(&printers).is_err());
    }
}

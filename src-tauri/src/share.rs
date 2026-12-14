//! Windows share sheet ("Share" button) via DataTransferManager.
//!
//! Desktop apps reach the share sheet through `IDataTransferManagerInterop`,
//! which ties it to our window handle. The flow is:
//! 1. Load the PDF as a `StorageFile` on a background (COM MTA) thread.
//! 2. On the UI thread, register a `DataRequested` handler that hands that
//!    file to Windows, then ask Windows to show the share sheet.

use std::path::PathBuf;
use std::sync::Mutex;

use windows::ApplicationModel::DataTransfer::{DataRequestedEventArgs, DataTransferManager};
use windows::Foundation::TypedEventHandler;
use windows::Storage::{IStorageItem, StorageFile};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
use windows::Win32::UI::Shell::IDataTransferManagerInterop;
use windows::core::{AgileReference, HSTRING, Interface, Ref};
use windows_collections::IIterable;

/// Token of the DataRequested handler we registered last, so each Share click
/// replaces the previous handler instead of stacking them up.
static HANDLER_TOKEN: Mutex<Option<i64>> = Mutex::new(None);

pub async fn show_share_sheet(window: tauri::WebviewWindow, path: PathBuf) -> Result<(), String> {
    let title = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "PDF".into());

    // Load the file off the UI thread; an AgileReference lets the UI thread use it.
    let file = tauri::async_runtime::spawn_blocking(
        move || -> windows::core::Result<AgileReference<StorageFile>> {
            // Ignore the result: the thread may already be in the MTA.
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let file =
                StorageFile::GetFileFromPathAsync(&HSTRING::from(path.as_os_str()))?.join()?;
            AgileReference::new(&file)
        },
    )
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Could not prepare the file for sharing: {e}"))?;

    // The share sheet must be set up and shown on the thread that owns the window.
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let ui_window = window.clone();
    window
        .run_on_main_thread(move || {
            let result = match ui_window.hwnd() {
                Ok(hwnd) => show_on_ui_thread(HWND(hwnd.0 as _), file, title)
                    .map_err(|e| format!("Could not open the Windows share sheet: {e}")),
                Err(e) => Err(e.to_string()),
            };
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

fn show_on_ui_thread(
    hwnd: HWND,
    file: AgileReference<StorageFile>,
    title: String,
) -> windows::core::Result<()> {
    let interop = windows::core::factory::<DataTransferManager, IDataTransferManagerInterop>()?;
    let manager: DataTransferManager = unsafe { interop.GetForWindow(hwnd)? };

    let mut token = HANDLER_TOKEN.lock().unwrap();
    if let Some(old) = token.take() {
        let _ = manager.RemoveDataRequested(old);
    }

    let handler = TypedEventHandler::<DataTransferManager, DataRequestedEventArgs>::new(
        move |_, args: Ref<DataRequestedEventArgs>| {
            let Some(args) = args.as_ref() else {
                return Ok(());
            };
            let data = args.Request()?.Data()?;
            data.Properties()?
                .SetTitle(&HSTRING::from(title.as_str()))?;
            let items: IIterable<IStorageItem> =
                vec![Some(file.resolve()?.cast::<IStorageItem>()?)].into();
            data.SetStorageItemsReadOnly(&items)?;
            Ok(())
        },
    );
    *token = Some(manager.DataRequested(&handler)?);
    drop(token);

    unsafe { interop.ShowShareUIForWindow(hwnd) }
}

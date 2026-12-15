//! Automatic updates.
//!
//! A few seconds after Folio starts, it asks the update feed (a `latest.json`
//! in the public releases repo, over HTTPS) whether a newer version exists. If
//! so it asks the user "Update now?". On yes it downloads the installer, checks
//! its signature against the public key built into the app (`plugins.updater.
//! pubkey` in tauri.conf.json), and only then runs it. An installer that is not
//! signed with Folio's private key, or is signed for a different version than
//! the feed claims, is refused and nothing is run.
//!
//! All of this happens on the Rust side. The web page (the UI) gets no updater
//! or process permissions at all; it can only tell Rust whether there are
//! unsaved edits, so an update never closes Folio on top of unsaved work.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

/// Wait this long after start-up before checking, so opening Folio stays fast.
const CHECK_DELAY: Duration = Duration::from_secs(3);

/// True while any open tab has unsaved edits. Set by the UI.
#[derive(Default)]
pub struct Unsaved(AtomicBool);

/// Called by the UI whenever the "some tab has unsaved edits" state changes.
#[tauri::command]
pub fn set_unsaved(state: State<'_, Unsaved>, unsaved: bool) {
    state.0.store(unsaved, Ordering::SeqCst);
}

fn has_unsaved(app: &AppHandle) -> bool {
    app.state::<Unsaved>().0.load(Ordering::SeqCst)
}

/// Starts the background update check on its own thread. Does nothing in
/// development builds.
pub fn check_in_background(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(CHECK_DELAY);
        // Being offline, or the feed being unreachable, is not worth bothering
        // the user about: try again next time Folio starts.
        if let Err(e) = tauri::async_runtime::block_on(check_and_ask(&app)) {
            eprintln!("update check failed: {e}");
        }
    });
}

/// Shows a message box over the main window and waits for the answer (this
/// runs on the update thread, never the UI thread). Returns true if the first
/// button was pressed.
fn ask(app: &AppHandle, text: String, ok: &str, cancel: Option<&str>) -> bool {
    let mut dialog = app
        .dialog()
        .message(text)
        .title(app.package_info().name.clone())
        .kind(MessageDialogKind::Info)
        .buttons(match cancel {
            Some(cancel) => MessageDialogButtons::OkCancelCustom(ok.into(), cancel.into()),
            None => MessageDialogButtons::OkCustom(ok.into()),
        });
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.parent(&window);
    }
    dialog.blocking_show()
}

async fn check_and_ask(app: &AppHandle) -> tauri_plugin_updater::Result<()> {
    let Some(update) = app.updater()?.check().await? else {
        return Ok(()); // already up to date
    };
    // Never interrupt unsaved work; ask again next time Folio starts.
    if has_unsaved(app) {
        return Ok(());
    }

    let name = app.package_info().name.clone();
    let current = app.package_info().version.to_string();
    let yes = ask(
        app,
        format!(
            "A new version of {name} is available ({new}, you have {current}).\n\n\
             Update now? {name} will close, install the update and open again.",
            new = update.version,
        ),
        "Update now",
        Some("Later"),
    )
    ; 
    if !yes {
        return Ok(());
    }

    // `download` checks the signature before returning the bytes, and
    // `install` checks it again before running anything.
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => bytes,
        Err(e) => {
            ask(
                app,
                format!("The update could not be downloaded or did not pass the security check, so it was not installed.\n\n({e})"),
                "OK",
                None,
            )
            ; 
            return Ok(());
        }
    };

    // Edits made while the update was downloading: keep them, update later.
    if has_unsaved(app) {
        ask(
            app,
            format!(
                "You have unsaved changes, so {name} will not close now. The update will be offered again next time you open it."
            ),
            "OK",
            None,
        )
        ; 
        return Ok(());
    }

    // On Windows this starts the installer and exits Folio; the installer
    // reopens Folio (with the same PDF) when it is done.
    if let Err(e) = update.install(bytes) {
        ask(app, format!("The update could not be installed.\n\n({e})"), "OK", None); 
    }
    Ok(())
}

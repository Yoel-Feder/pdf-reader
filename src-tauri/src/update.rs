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
//! The user can also ask for a check from the settings menu ("Check for
//! updates"). That runs exactly the same check, and also says "You're up to
//! date" or why the check failed, instead of staying quiet.
//!
//! All of this happens on the Rust side. The web page (the UI) gets no updater
//! or process permissions at all; it can only tell Rust whether there are
//! unsaved edits, so an update never closes Folio on top of unsaved work, and
//! ask Rust to start a check (`check_for_updates`, which takes no arguments).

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

/// True while a check (or a download) is running, so a second one is not
/// started on top of it (e.g. clicking "Check for updates" twice).
/// `asked` is set when the user clicks "Check for updates" while the
/// start-up check is still running, so that check reports its result too.
#[derive(Default)]
pub struct Checking {
    running: AtomicBool,
    asked: AtomicBool,
}

/// True if this check should report every outcome, not only a new version.
fn reports(app: &AppHandle, trigger: Trigger) -> bool {
    trigger == Trigger::Manual || app.state::<Checking>().asked.load(Ordering::SeqCst)
}

/// Who asked for the check. A manual check reports every outcome; the
/// automatic one at start-up only speaks up when there is an update.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Trigger {
    Startup,
    Manual,
}

/// Starts the background update check on its own thread. Does nothing in
/// development builds.
pub fn check_in_background(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    start(app, Trigger::Startup, CHECK_DELAY);
}

/// "Check for updates" in the settings menu. Returns at once; the answer is
/// shown in a message box when the check is done.
#[tauri::command]
pub fn check_for_updates(app: AppHandle) {
    if cfg!(debug_assertions) {
        // Sync commands run on the UI thread, so don't wait for this one.
        app.dialog()
            .message("Updates are only checked in the installed app, not in development builds.")
            .title(app.package_info().name.clone())
            .show(|_| {});
        return;
    }
    start(&app, Trigger::Manual, Duration::ZERO);
}

fn start(app: &AppHandle, trigger: Trigger, delay: Duration) {
    // Only one check at a time. A manual click while another check is
    // running makes that check show its result, whatever it is.
    let checking = app.state::<Checking>();
    if trigger == Trigger::Manual {
        checking.asked.store(true, Ordering::SeqCst);
    }
    if checking.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    // Message boxes wait for an answer, so never run this on the UI thread.
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        if let Err(e) = tauri::async_runtime::block_on(check_and_ask(&app, trigger)) {
            eprintln!("update check failed: {e}");
            // At start-up, being offline is not worth bothering the user
            // about: try again next time. When asked, say what went wrong.
            if reports(&app, trigger) {
                ask(
                    &app,
                    format!("Could not check for updates. Check your internet connection and try again.\n\n({e})"),
                    "OK",
                    None,
                );
            }
        }
        let checking = app.state::<Checking>();
        // Clear `running` first: a click landing between the two stores then
        // starts its own (manual) check instead of being lost.
        checking.running.store(false, Ordering::SeqCst);
        checking.asked.store(false, Ordering::SeqCst);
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

async fn check_and_ask(app: &AppHandle, trigger: Trigger) -> tauri_plugin_updater::Result<()> {
    let name = app.package_info().name.clone();
    let current = app.package_info().version.to_string();

    let Some(update) = app.updater()?.check().await? else {
        if reports(app, trigger) {
            ask(app, format!("You're up to date. {name} {current} is the newest version."), "OK", None);
        }
        return Ok(());
    };
    // Never interrupt unsaved work; ask again next time Folio starts.
    if has_unsaved(app) {
        if reports(app, trigger) {
            ask(
                app,
                format!(
                    "A new version of {name} is available ({new}, you have {current}).\n\n\
                     Save your changes first, then choose Check for updates again.",
                    new = update.version,
                ),
                "OK",
                None,
            );
        }
        return Ok(());
    }

    let yes = ask(
        app,
        format!(
            "A new version of {name} is available ({new}, you have {current}).\n\n\
             Update now? {name} will close, install the update and open again.",
            new = update.version,
        ),
        "Update now",
        Some("Later"),
    );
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
            );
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
        );
        return Ok(());
    }

    // On Windows this starts the installer and exits Folio; the installer
    // reopens Folio (with the same PDF) when it is done.
    if let Err(e) = update.install(bytes) {
        ask(app, format!("The update could not be installed.\n\n({e})"), "OK", None);
    }
    Ok(())
}

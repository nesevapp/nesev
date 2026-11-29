//! Unsaved changes: WKWebView (wry) shows no beforeunload prompt, so reload, closing the main window and quitting
//! (menu/⌘Q) ask the page first. The web UI's TanStack Router blockers (`enableBeforeUnload`, used by
//! UnsavedChangesGuard) register a capturing `beforeunload` listener on window that calls preventDefault() and sets
//! returnValue when the page is dirty. The shell dispatches a cancelable synthetic `beforeunload` and reads
//! `defaultPrevented`. Twice: TanStack ignores the first beforeunload after a click on an external http link (its
//! `ignoreNextBeforeUnload` flag, which the shell leaves set because it opens such links in the browser).
//! Dirty → a native sheet "Ungespeicherte Änderungen verwerfen?" (Verwerfen / Abbrechen); no answer within
//! ANSWER_TIMEOUT (hung page, the shell's own loading/error page) → proceed without asking.
//!
//! Not covered: quitting from the Dock menu, logout/shutdown and the webview's context-menu "Reload" (they don't go
//! through the shell's menu).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use tauri::WebviewWindow;

const ANSWER_TIMEOUT: Duration = Duration::from_millis(1000);

const DIRTY_PROBE: &str = r#"(() => {
  let dirty = false;
  for (let i = 0; i < 2; i++) {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    if (event.defaultPrevented || event.returnValue === false) dirty = true;
  }
  return dirty;
})()"#;

/// one question at a time (a second ⌘Q while the sheet is open is ignored)
static ASKING: AtomicBool = AtomicBool::new(false);

/// Clears ASKING when dropped, on every path: answered, skipped, or the answer callback dropped without being called
/// (no main thread, sheet never shown, panic), so ⌘Q/⌘R/close can't stay blocked.
struct AskingGuard;

impl Drop for AskingGuard {
  fn drop(&mut self) {
    ASKING.store(false, Ordering::SeqCst);
  }
}

/// Runs `proceed` (on a background thread) unless the page in `window` has unsaved changes and the user cancels.
pub fn confirm_discard(
  window: WebviewWindow,
  log: std::sync::Arc<crate::log::Log>,
  proceed: impl FnOnce() + Send + 'static,
) {
  if ASKING.swap(true, Ordering::SeqCst) {
    return;
  }
  let guard = AskingGuard;
  std::thread::spawn(move || {
    let dirty = is_dirty(&window);
    log.shell(&format!(
      "unsaved changes in {}: {}",
      window.label(),
      dirty.map_or("no answer", |d| if d { "yes" } else { "no" })
    ));
    if dirty != Some(true) {
      drop(guard);
      proceed();
      return;
    }
    ask(&window, move |discard| {
      drop(guard);
      log.shell(if discard {
        "discard confirmed"
      } else {
        "discard cancelled"
      });
      if discard {
        std::thread::spawn(proceed);
      }
    });
  });
}

/// Blocking (call off the main thread). None: no answer in time. Only pages of the server can be dirty.
fn is_dirty(window: &WebviewWindow) -> Option<bool> {
  if !window.url().is_ok_and(|u| matches!(u.scheme(), "http" | "https")) {
    return Some(false);
  }
  let (tx, rx) = mpsc::channel::<String>();
  if window
    .eval_with_callback(DIRTY_PROBE, move |result| {
      let _ = tx.send(result);
    })
    .is_err()
  {
    return None;
  }
  rx.recv_timeout(ANSWER_TIMEOUT).ok().map(|r| r.trim() == "true")
}

#[cfg(target_os = "macos")]
fn ask(window: &WebviewWindow, answer: impl FnOnce(bool) + Send + 'static) {
  use std::sync::Mutex;

  use block2::RcBlock;
  use objc2::MainThreadMarker;
  use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSModalResponse, NSWindow};
  use objc2_foundation::NSString;

  let answer = Mutex::new(Some(answer));
  let target = window.clone();
  // if the closure can't be scheduled it's dropped, and the AskingGuard inside `answer` with it
  let _ = window.run_on_main_thread(move || {
    // returning without calling `answer` drops it (and its AskingGuard): nothing happens, the next ⌘Q asks again
    let Some(mtm) = MainThreadMarker::new() else { return };
    // no native window left: nothing to protect, proceed
    let Ok(ns_window) = target.ns_window() else {
      if let Some(f) = answer.lock().unwrap().take() {
        f(true);
      }
      return;
    };
    let _ = target.set_focus();
    let ns_window: &NSWindow = unsafe { &*(ns_window as *const NSWindow) };
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Warning);
    alert.setMessageText(&NSString::from_str("Ungespeicherte Änderungen verwerfen?"));
    alert.setInformativeText(&NSString::from_str(
      "Deine Änderungen auf dieser Seite sind noch nicht gespeichert und gehen dabei verloren.",
    ));
    let discard = alert.addButtonWithTitle(&NSString::from_str("Verwerfen"));
    discard.setHasDestructiveAction(true);
    let cancel = alert.addButtonWithTitle(&NSString::from_str("Abbrechen"));
    cancel.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    let handler = RcBlock::new(move |response: NSModalResponse| {
      if let Some(f) = answer.lock().unwrap().take() {
        f(response == NSAlertFirstButtonReturn);
      }
    });
    alert.beginSheetModalForWindow_completionHandler(ns_window, Some(&handler));
  });
}

#[cfg(not(target_os = "macos"))]
fn ask(_window: &WebviewWindow, answer: impl FnOnce(bool) + Send + 'static) {
  answer(true);
}

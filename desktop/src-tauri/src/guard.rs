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
  confirm_discard_or(window, log, proceed, || {});
}

/// Like confirm_discard, with `cancelled` called when the user keeps the changes (Abbrechen, sheet dismissed) or another
/// question is already open. Exactly one of the two runs, unless the sheet can't be shown at all (then neither).
pub fn confirm_discard_or(
  window: WebviewWindow,
  log: std::sync::Arc<crate::log::Log>,
  proceed: impl FnOnce() + Send + 'static,
  cancelled: impl FnOnce() + Send + 'static,
) {
  if ASKING.swap(true, Ordering::SeqCst) {
    log.shell("unsaved-changes question already open");
    cancelled();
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
      } else {
        std::thread::spawn(cancelled);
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

/// The question as a sheet. true = Verwerfen, or no native window left (nothing to protect); Abbrechen or a sheet that
/// ended without a button = keep the changes. If the sheet can't be shown, `answer` is dropped uncalled (and its
/// AskingGuard with it): nothing happens, the next ⌘Q asks again.
fn ask(window: &WebviewWindow, answer: impl FnOnce(bool) + Send + 'static) {
  let alert = crate::dialog::Alert {
    title: "Ungespeicherte Änderungen verwerfen?".into(),
    text: "Deine Änderungen auf dieser Seite sind noch nicht gespeichert und gehen dabei verloren.".into(),
    buttons: vec!["Verwerfen".into(), "Abbrechen".into()],
    warning: true,
    destructive: true,
  };
  crate::dialog::show(window, alert, move |reply| {
    use crate::dialog::Answer;
    answer(matches!(reply, Answer::Button(0) | Answer::NoWindow))
  });
}

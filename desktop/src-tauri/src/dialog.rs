//! Native German dialogs as sheets on a window (NSAlert). tauri-plugin-dialog 2.8 doesn't resolve with tauri 2.13
//! (gtk-sys conflict), and a sheet doesn't run a nested modal loop inside tao's event handler.

use tauri::WebviewWindow;

pub struct Alert {
  pub title: String,
  pub text: String,
  /// first = default (Return); a button titled "Abbrechen" or "Später" also gets Escape
  pub buttons: Vec<String>,
  pub warning: bool,
  /// the first button is marked destructive (red)
  pub destructive: bool,
}

impl Alert {
  pub fn info(title: impl Into<String>, text: impl Into<String>) -> Alert {
    Alert {
      title: title.into(),
      text: text.into(),
      buttons: vec!["OK".into()],
      warning: false,
      destructive: false,
    }
  }
}

/// How a sheet ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
  /// index into `Alert::buttons`
  Button(usize),
  /// ended without a button (stopped, aborted, window closed under it): treat like the cancel button
  Dismissed,
  /// there is no native window to show it on
  NoWindow,
}

/// Shows `alert` as a sheet on `window` and calls `answer` once. If the sheet can't be shown at all, `answer` is
/// dropped without being called (callers put their cleanup into a Drop guard).
#[cfg(target_os = "macos")]
pub fn show(window: &WebviewWindow, alert: Alert, answer: impl FnOnce(Answer) + Send + 'static) {
  use std::sync::Mutex;

  use block2::RcBlock;
  use objc2::MainThreadMarker;
  use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSModalResponse, NSWindow};
  use objc2_foundation::NSString;

  let answer = Mutex::new(Some(answer));
  let target = window.clone();
  let _ = window.run_on_main_thread(move || {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let Ok(ns_window) = target.ns_window() else {
      if let Some(f) = answer.lock().unwrap().take() {
        f(Answer::NoWindow);
      }
      return;
    };
    let _ = target.set_focus();
    let ns_window: &NSWindow = unsafe { &*(ns_window as *const NSWindow) };
    let sheet = NSAlert::new(mtm);
    sheet.setAlertStyle(if alert.warning {
      NSAlertStyle::Warning
    } else {
      NSAlertStyle::Informational
    });
    sheet.setMessageText(&NSString::from_str(&alert.title));
    sheet.setInformativeText(&NSString::from_str(&alert.text));
    for (i, title) in alert.buttons.iter().enumerate() {
      let button = sheet.addButtonWithTitle(&NSString::from_str(title));
      if i == 0 && alert.destructive {
        button.setHasDestructiveAction(true);
      }
      if i > 0 && matches!(title.as_str(), "Abbrechen" | "Später") {
        button.setKeyEquivalent(&NSString::from_str("\u{1b}"));
      }
    }
    let buttons = alert.buttons.len();
    let handler = RcBlock::new(move |response: NSModalResponse| {
      if let Some(f) = answer.lock().unwrap().take() {
        // NSAlertFirstButtonReturn + i for button i; anything else (NSModalResponseStop/Abort/Cancel …) has no button
        let index = usize::try_from(response - NSAlertFirstButtonReturn)
          .ok()
          .filter(|i| *i < buttons);
        f(index.map_or(Answer::Dismissed, Answer::Button));
      }
    });
    sheet.beginSheetModalForWindow_completionHandler(ns_window, Some(&handler));
  });
}

/// Not on other platforms (the shell is macOS-only for now): a single-button notice counts as acknowledged, a question
/// as dismissed (never its first, possibly destructive, button).
#[cfg(not(target_os = "macos"))]
pub fn show(_window: &WebviewWindow, alert: Alert, answer: impl FnOnce(Answer) + Send + 'static) {
  answer(if alert.buttons.len() == 1 {
    Answer::Button(0)
  } else {
    Answer::Dismissed
  });
}

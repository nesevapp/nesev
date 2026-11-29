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

/// Shows `alert` as a sheet on `window`. `answer` gets the index of the clicked button, or None when there is no
/// native window. If the sheet can't be shown at all, `answer` is dropped without being called (callers put their
/// cleanup into a Drop guard).
#[cfg(target_os = "macos")]
pub fn show(window: &WebviewWindow, alert: Alert, answer: impl FnOnce(Option<usize>) + Send + 'static) {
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
        f(None);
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
    let handler = RcBlock::new(move |response: NSModalResponse| {
      if let Some(f) = answer.lock().unwrap().take() {
        f(usize::try_from(response - NSAlertFirstButtonReturn).ok());
      }
    });
    sheet.beginSheetModalForWindow_completionHandler(ns_window, Some(&handler));
  });
}

#[cfg(not(target_os = "macos"))]
pub fn show(_window: &WebviewWindow, _alert: Alert, answer: impl FnOnce(Option<usize>) + Send + 'static) {
  answer(Some(0));
}

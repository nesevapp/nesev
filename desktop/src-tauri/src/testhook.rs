//! Debug builds only: lets a test drive the shell without UI automation (no Accessibility/Screen Recording
//! permissions needed). With NESEV_DESKTOP_TEST_DIR set, the shell polls that directory for files:
//!
//! - `<label>.<n>.js`: evaluated in that window (WKWebView runs it as a user gesture, so window.open works).
//! - `click.<n>`: content `<label> <css selector>`; a real (trusted) mouse click in the middle of that element,
//!   sent as NSEvents to the own window (no Accessibility permission needed).
//! - `probe.<n>.<label>`: content is a JS expression evaluated in that window; the result goes to the log.
//! - `menu.<n>.<id>`: runs a menu item (open-in-browser, reload, zoom-in, zoom-out, zoom-reset, show-log) in the
//!   window labelled by the file's content (default: main).
//! - `dialog.<n>`: content is a button title; clicks it in the main window's sheet (unsaved-changes question).
//!   `!dismiss` ends the sheet without a button (NSModalResponseStop), like a window closed under it.
//!   `state.json` lists the sheet's buttons as `sheet`.
//! - `resize.<n>`: content `<width> <height>`; resizes the main window (logical px).
//! - `quit.<n>`: app.exit(0); `terminate.<n>`: NSApp terminate (like Cmd+Q); `close.<n>`: closes the window
//!   labelled by the content (default: main).
//!
//! Downloads go to `<dir>/downloads/` instead of ~/Downloads (a file `fail-next-download` makes the next one fail).
//! Each processed file is deleted. The shell writes
//! `state.json` (windows with url, title, zoom, size) every 300 ms.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager};

use crate::Shell;

pub fn start(app: &AppHandle) {
  let Some(dir) = std::env::var_os("NESEV_DESKTOP_TEST_DIR").map(PathBuf::from) else {
    return;
  };
  let _ = std::fs::create_dir_all(&dir);
  let app = app.clone();
  std::thread::spawn(move || {
    loop {
      std::thread::sleep(Duration::from_millis(300));
      let shell = app.state::<Arc<Shell>>().inner().clone();
      let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
        .unwrap_or_default();
      files.sort();
      for file in files {
        let name = file.file_name().unwrap().to_string_lossy().into_owned();
        if name == "state.json" || name == "fail-next-download" || name.starts_with('.') || file.is_dir() {
          continue;
        }
        let content = std::fs::read_to_string(&file).unwrap_or_default();
        let _ = std::fs::remove_file(&file);
        let parts: Vec<&str> = name.split('.').collect();
        shell.log.shell(&format!("testhook: {name}"));
        match parts.as_slice() {
          ["quit", ..] => app.exit(0),
          // like Cmd+Q / logout: NSApp terminate
          #[cfg(target_os = "macos")]
          ["terminate", ..] => {
            let _ = app.run_on_main_thread(|| unsafe {
            use objc2::msg_send;
            use objc2::runtime::{AnyClass, AnyObject};
            let ns_app: *mut AnyObject = msg_send![AnyClass::get(c"NSApplication").unwrap(), sharedApplication];
            // from the run loop, like a menu action (terminate: inside tao's event callback re-enters it and hangs)
            let _: () = msg_send![&*ns_app, performSelector: objc2::sel!(terminate:), withObject: std::ptr::null_mut::<AnyObject>(), afterDelay: 0.0f64];
          });
          }
          // like the window's close button
          ["close", ..] => {
            let label = if content.trim().is_empty() {
              "main"
            } else {
              content.trim()
            };
            if let Some(w) = app.get_webview_window(label) {
              let _ = w.close();
            }
          }
          #[cfg(target_os = "macos")]
          ["inspect", ..] => {
            let label = if content.trim().is_empty() {
              "main"
            } else {
              content.trim()
            };
            if let Some(w) = app.get_webview_window(label) {
              let log = shell.log.clone();
              let _ = w.with_webview(move |webview| unsafe {
                use objc2::msg_send;
                use objc2::runtime::AnyObject;
                use objc2_foundation::NSRect;
                let view = &*(webview.inner() as *mut AnyObject);
                let ns_window = &*(webview.ns_window() as *mut AnyObject);
                let content: *mut AnyObject = msg_send![ns_window, contentView];
                let frame: NSRect = msg_send![view, frame];
                let cframe: NSRect = msg_send![&*content, frame];
                let wframe: NSRect = msg_send![ns_window, frame];
                let style: usize = msg_send![ns_window, styleMask];
                log.shell(&format!(
                  "testhook: webview {frame:?} content {cframe:?} window {wframe:?} styleMask {style:#x}"
                ));
              });
            }
          }
          ["resize", ..] => {
            let v: Vec<f64> = content.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            if let (Some(w), [width, height]) = (app.get_webview_window("main"), v.as_slice()) {
              let _ = w.set_size(tauri::LogicalSize::new(*width, *height));
            }
          }
          // the main window's sheet (the unsaved-changes question): click the button with that title
          #[cfg(target_os = "macos")]
          ["dialog", ..] => {
            let title = content.trim().to_string();
            if let Some(w) = app.get_webview_window("main") {
              let log = shell.log.clone();
              let w2 = w.clone();
              let _ = w.run_on_main_thread(move || {
                if title == "!dismiss" {
                  end_sheet(&w2);
                  log.shell("testhook: sheet ended without a button");
                  return;
                }
                let clicked = sheet_buttons(&w2, Some(&title));
                log.shell(&format!(
                  "testhook: dialog button {title:?} clicked: {}",
                  !clicked.is_empty()
                ));
              });
            }
          }
          ["probe", _, label] => {
            if let Some(w) = app.get_webview_window(label) {
              let log = shell.log.clone();
              let _ = w.eval_with_callback(content, move |result| log.shell(&format!("testhook: probe → {result}")));
            }
          }
          ["click", ..] => {
            let (label, selector) = content.trim().split_once(' ').unwrap_or(("main", content.trim()));
            if let Some(w) = app.get_webview_window(label) {
              let js = format!(
                "(() => {{ const el = document.querySelector({}); el.scrollIntoView({{ block: \"center\" }}); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, innerHeight]; }})()",
                serde_json::to_string(selector).unwrap()
              );
              let w2 = w.clone();
              let log = shell.log.clone();
              let _ = w.eval_with_callback(js, move |result| {
                log.shell(&format!("testhook: click at {result}"));
                let Ok([x, y, viewport]) = serde_json::from_str::<[f64; 3]>(&result) else {
                  return;
                };
                native_click(&w2, x, y, viewport);
              });
            }
          }
          ["menu", _, id] => {
            let label = if content.trim().is_empty() {
              "main"
            } else {
              content.trim()
            };
            if let Some(w) = app.get_webview_window(label) {
              let _ = w.set_focus();
            }
            let (app2, id) = (app.clone(), id.to_string());
            let _ = app.run_on_main_thread(move || {
              let shell = app2.state::<Arc<Shell>>();
              crate::menu::handle(&app2, &shell, &id);
            });
          }
          [label, _, "js"] => {
            if let Some(w) = app.get_webview_window(label) {
              let _ = w.eval(content);
            }
          }
          _ => {}
        }
      }
      let zoom = shell.zoom.lock().unwrap().clone();
      let windows: Vec<serde_json::Value> = app
        .webview_windows()
        .values()
        .map(|w| {
          serde_json::json!({
            "label": w.label(),
            "url": w.url().map(|u| u.to_string()).unwrap_or_default(),
            "title": w.title().unwrap_or_default(),
            "focused": w.is_focused().unwrap_or(false),
            "zoom": zoom.get(w.label()).copied().unwrap_or(1.0),
            "size": w.inner_size().map(|s| [s.width, s.height]).unwrap_or_default(),
          })
        })
        .collect();
      let sheet = sheet_state(&app);
      let state = serde_json::json!({
        "server": shell.sidecar.server_url().map(|u| u.to_string()),
        "windows": windows,
        "sheet": sheet,
      });
      let _ = std::fs::write(dir.join("state.json"), serde_json::to_string_pretty(&state).unwrap());
    }
  });
}

#[cfg(target_os = "macos")]
fn native_click(window: &tauri::WebviewWindow, x: f64, y: f64, viewport: f64) {
  let _ = window.with_webview(move |webview| unsafe {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::NSPoint;
    let view = &*(webview.inner() as *mut AnyObject);
    let ns_window = &*(webview.ns_window() as *mut AnyObject);
    // CSS px → view points (page zoom; the web content starts below the title bar inset) → window coordinates
    let zoom: f64 = msg_send![view, pageZoom];
    let flipped: bool = msg_send![view, isFlipped];
    let bounds: objc2_foundation::NSRect = msg_send![view, bounds];
    let top_inset = (bounds.size.height - viewport * zoom).max(0.0);
    let y = top_inset + y * zoom;
    let local = NSPoint::new(x * zoom, if flipped { y } else { bounds.size.height - y });
    let point: NSPoint = msg_send![view, convertPoint: local, toView: std::ptr::null_mut::<AnyObject>()];
    let number: isize = msg_send![ns_window, windowNumber];
    let class = AnyClass::get(c"NSEvent").unwrap();
    // NSEventTypeLeftMouseDown = 1, NSEventTypeLeftMouseUp = 2
    for (kind, pressure) in [(1usize, 1.0f32), (2usize, 0.0f32)] {
      let event: *mut AnyObject = msg_send![class, mouseEventWithType: kind, location: point, modifierFlags: 0usize, timestamp: 0.0f64, windowNumber: number, context: std::ptr::null_mut::<AnyObject>(), eventNumber: 0isize, clickCount: 1isize, pressure: pressure];
      if !event.is_null() {
        let content: *mut AnyObject = msg_send![ns_window, contentView];
        let superview: *mut AnyObject = msg_send![&*content, superview];
        let in_super: NSPoint = msg_send![&*superview, convertPoint: point, fromView: std::ptr::null_mut::<AnyObject>()];
        let hit: *mut AnyObject = msg_send![&*superview, hitTest: in_super];
        if hit.is_null() {
          continue;
        }
        if kind == 1 {
          let _: () = msg_send![&*hit, mouseDown: &*event];
        } else {
          let _: () = msg_send![&*hit, mouseUp: &*event];
        }
      }
    }
  });
}

#[cfg(not(target_os = "macos"))]
fn native_click(_window: &tauri::WebviewWindow, _x: f64, _y: f64, _viewport: f64) {}

/// Test runs save downloads into the test dir (the test runner may not reach ~/Downloads). A file
/// `fail-next-download` in the test dir sends the next download into a missing folder (WebKit then fails).
pub fn redirect_download(destination: &mut PathBuf) {
  let Some(base) = std::env::var_os("NESEV_DESKTOP_TEST_DIR").map(PathBuf::from) else {
    return;
  };
  if std::fs::remove_file(base.join("fail-next-download")).is_ok() {
    *destination = base
      .join("missing-folder")
      .join(destination.file_name().unwrap_or_default());
    return;
  }
  let dir = base.join("downloads");
  let _ = std::fs::create_dir_all(&dir);
  let name = destination.file_name().map(|n| n.to_owned()).unwrap_or_default();
  let mut target = dir.join(&name);
  let mut n = 1;
  while target.exists() {
    let stem = std::path::Path::new(&name)
      .file_stem()
      .unwrap_or_default()
      .to_string_lossy()
      .into_owned();
    let ext = std::path::Path::new(&name)
      .extension()
      .map(|e| format!(".{}", e.to_string_lossy()))
      .unwrap_or_default();
    target = dir.join(format!("{stem} ({n}){ext}"));
    n += 1;
  }
  *destination = target;
}

/// Button titles of the main window's attached sheet (blocking on the main thread for a moment).
fn sheet_state(app: &AppHandle) -> Vec<String> {
  #[cfg(target_os = "macos")]
  {
    let Some(w) = app.get_webview_window("main") else {
      return vec![];
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let w2 = w.clone();
    let _ = w.run_on_main_thread(move || {
      let _ = tx.send(sheet_buttons(&w2, None));
    });
    rx.recv_timeout(Duration::from_millis(500)).unwrap_or_default()
  }
  #[cfg(not(target_os = "macos"))]
  {
    let _ = app;
    vec![]
  }
}

/// Main thread only. Titles of the buttons in the window's attached sheet; with `click`, clicks the one titled so.
#[cfg(target_os = "macos")]
fn sheet_buttons(window: &tauri::WebviewWindow, click: Option<&str>) -> Vec<String> {
  use objc2::msg_send;
  use objc2::runtime::{AnyClass, AnyObject};
  use objc2_foundation::NSString;

  fn collect(view: &AnyObject, out: &mut Vec<*mut AnyObject>) {
    unsafe {
      let button_class = AnyClass::get(c"NSButton").unwrap();
      let is_button: bool = msg_send![view, isKindOfClass: button_class];
      if is_button {
        out.push(view as *const AnyObject as *mut AnyObject);
      }
      let subviews: *mut AnyObject = msg_send![view, subviews];
      let count: usize = msg_send![&*subviews, count];
      for i in 0..count {
        let child: *mut AnyObject = msg_send![&*subviews, objectAtIndex: i];
        collect(&*child, out);
      }
    }
  }

  let Ok(ns_window) = window.ns_window() else {
    return vec![];
  };
  unsafe {
    let ns_window = &*(ns_window as *mut AnyObject);
    let sheet: *mut AnyObject = msg_send![ns_window, attachedSheet];
    if sheet.is_null() {
      return vec![];
    }
    let content: *mut AnyObject = msg_send![&*sheet, contentView];
    let mut buttons = Vec::new();
    collect(&*content, &mut buttons);
    let mut titles = Vec::new();
    for b in buttons {
      let title: *mut NSString = msg_send![&*b, title];
      let title = (*title).to_string();
      if title.is_empty() {
        continue;
      }
      if click == Some(title.as_str()) {
        let _: () = msg_send![&*b, performClick: std::ptr::null_mut::<AnyObject>()];
      }
      titles.push(title);
    }
    titles
  }
}

/// Main thread only: ends the window's attached sheet without a button.
#[cfg(target_os = "macos")]
fn end_sheet(window: &tauri::WebviewWindow) {
  use objc2::msg_send;
  use objc2::runtime::AnyObject;
  let Ok(ns_window) = window.ns_window() else { return };
  unsafe {
    let ns_window = &*(ns_window as *mut AnyObject);
    let sheet: *mut AnyObject = msg_send![ns_window, attachedSheet];
    if !sheet.is_null() {
      // NSModalResponseStop = -1000
      let _: () = msg_send![ns_window, endSheet: &*sheet, returnCode: -1000isize];
    }
  }
}

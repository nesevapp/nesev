//! The macOS menu bar (German). Edit items are needed for Cmd+C/V/X/Z/A in WKWebView.

use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, WebviewWindow, Wry};
use tauri_plugin_opener::OpenerExt;

use crate::Shell;
use crate::windows::MAIN;

const OPEN_IN_BROWSER: &str = "open-in-browser";
const RELOAD: &str = "reload";
const ZOOM_IN: &str = "zoom-in";
const ZOOM_OUT: &str = "zoom-out";
const ZOOM_RESET: &str = "zoom-reset";
const SHOW_LOG: &str = "show-log";
const CHECK_UPDATES: &str = "check-updates";
pub const QUIT: &str = "quit";

const ZOOM_STEPS: [f64; 11] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
  let name = crate::windows::app_name(app);
  let pkg = app.package_info();
  let about = AboutMetadata {
    name: Some(name.clone()),
    version: Some(pkg.version.to_string()),
    comments: Some("Rechnungen und Buchhaltung für österreichische Einzelunternehmen".into()),
    license: Some("AGPL-3.0-only".into()),
    website: Some("https://github.com/nesevapp/nesev".into()),
    website_label: Some("github.com/nesevapp/nesev".into()),
    ..Default::default()
  };
  let app_menu = Submenu::with_items(
    app,
    &name,
    true,
    &[
      &PredefinedMenuItem::about(app, Some(&format!("Über {name}")), Some(about))?,
      &PredefinedMenuItem::separator(app)?,
    ],
  )?;
  // the test build has no updater
  if cfg!(target_os = "macos") && !app.config().identifier.ends_with(".test") {
    app_menu.append(&MenuItem::with_id(
      app,
      CHECK_UPDATES,
      "Nach Updates suchen …",
      true,
      None::<&str>,
    )?)?;
    app_menu.append(&PredefinedMenuItem::separator(app)?)?;
  }
  app_menu.append_items(&[
    &PredefinedMenuItem::services(app, Some("Dienste"))?,
    &PredefinedMenuItem::separator(app)?,
    &PredefinedMenuItem::hide(app, Some(&format!("{name} ausblenden")))?,
    &PredefinedMenuItem::hide_others(app, Some("Andere ausblenden"))?,
    &PredefinedMenuItem::show_all(app, Some("Alle einblenden"))?,
    &PredefinedMenuItem::separator(app)?,
    // own item instead of the predefined one: quitting asks first when the page has unsaved changes
    &MenuItem::with_id(app, QUIT, format!("{name} beenden"), true, Some("CmdOrCtrl+Q"))?,
  ])?;
  let file_menu = Submenu::with_items(
    app,
    "Ablage",
    true,
    &[
      &MenuItem::with_id(
        app,
        OPEN_IN_BROWSER,
        "Im Browser öffnen",
        true,
        Some("CmdOrCtrl+Shift+O"),
      )?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::close_window(app, Some("Fenster schließen"))?,
    ],
  )?;
  let edit_menu = Submenu::with_items(
    app,
    "Bearbeiten",
    true,
    &[
      &PredefinedMenuItem::undo(app, Some("Widerrufen"))?,
      &PredefinedMenuItem::redo(app, Some("Wiederholen"))?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::cut(app, Some("Ausschneiden"))?,
      &PredefinedMenuItem::copy(app, Some("Kopieren"))?,
      &PredefinedMenuItem::paste(app, Some("Einsetzen"))?,
      &PredefinedMenuItem::select_all(app, Some("Alles auswählen"))?,
    ],
  )?;
  let view_menu = Submenu::with_items(
    app,
    "Darstellung",
    true,
    &[
      &MenuItem::with_id(app, RELOAD, "Neu laden", true, Some("CmdOrCtrl+R"))?,
      &PredefinedMenuItem::separator(app)?,
      &MenuItem::with_id(app, ZOOM_RESET, "Originalgröße", true, Some("CmdOrCtrl+0"))?,
      &MenuItem::with_id(app, ZOOM_IN, "Vergrößern", true, Some("CmdOrCtrl+Plus"))?,
      &MenuItem::with_id(app, ZOOM_OUT, "Verkleinern", true, Some("CmdOrCtrl+-"))?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::fullscreen(app, Some("Vollbild"))?,
    ],
  )?;
  let window_menu = Submenu::with_items(
    app,
    "Fenster",
    true,
    &[
      &PredefinedMenuItem::minimize(app, Some("Im Dock ablegen"))?,
      &PredefinedMenuItem::maximize(app, Some("Zoomen"))?,
      &PredefinedMenuItem::separator(app)?,
      &PredefinedMenuItem::bring_all_to_front(app, Some("Alle nach vorne bringen"))?,
    ],
  )?;
  let help_menu = Submenu::with_items(
    app,
    "Hilfe",
    true,
    &[&MenuItem::with_id(
      app,
      SHOW_LOG,
      "Protokoll im Finder zeigen",
      true,
      None::<&str>,
    )?],
  )?;
  let menu = Menu::with_items(
    app,
    &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu, &help_menu],
  )?;
  #[cfg(target_os = "macos")]
  {
    window_menu.set_as_windows_menu_for_nsapp()?;
    help_menu.set_as_help_menu_for_nsapp()?;
  }
  Ok(menu)
}

pub fn handle(app: &AppHandle, shell: &Shell, id: &str) {
  if id == QUIT {
    return crate::quit(app);
  }
  if id == CHECK_UPDATES {
    return crate::updater::check_from_menu(app);
  }
  let Some(window) = focused_window(app) else { return };
  match id {
    OPEN_IN_BROWSER => {
      // the shell's own page or a blob: preview can't be opened elsewhere: fall back to the server's start page
      let url = window
        .url()
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .or_else(|| shell.sidecar.server_url());
      if let Some(url) = url {
        shell.log.shell(&format!("open in browser: {url}"));
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
      }
    }
    RELOAD => {
      let target = window.clone();
      crate::guard::confirm_discard(window, shell.log.clone(), move || {
        let _ = target.reload();
      });
    }
    ZOOM_IN | ZOOM_OUT | ZOOM_RESET => {
      let mut zoom = shell.zoom.lock().unwrap();
      let current = zoom.get(window.label()).copied().unwrap_or(1.0);
      let next = match id {
        ZOOM_IN => ZOOM_STEPS
          .iter()
          .copied()
          .find(|z| *z > current + 0.001)
          .unwrap_or(current),
        ZOOM_OUT => ZOOM_STEPS
          .iter()
          .rev()
          .copied()
          .find(|z| *z < current - 0.001)
          .unwrap_or(current),
        _ => 1.0,
      };
      if window.set_zoom(next).is_ok() {
        zoom.insert(window.label().to_string(), next);
        if window.label() == MAIN {
          shell.save_main_zoom(next);
        }
      }
    }
    SHOW_LOG => shell.reveal_log(app),
    _ => {}
  }
}

fn focused_window(app: &AppHandle) -> Option<WebviewWindow> {
  let windows = app.webview_windows();
  windows
    .values()
    .find(|w| w.is_focused().unwrap_or(false))
    .cloned()
    .or_else(|| windows.get(MAIN).cloned())
}

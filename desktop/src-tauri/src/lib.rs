//! nesev desktop shell: runs the nesev server (`nesev desktop`, bundled as a sidecar binary next to this executable)
//! and shows its web UI in the system webview. See desktop/README.md.

mod dialog;
mod guard;
mod http;
mod log;
mod menu;
mod sidecar;
#[cfg(debug_assertions)]
mod testhook;
mod updater;
mod windows;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;

use crate::log::Log;
use crate::sidecar::{Event, Events, Sidecar};
use crate::windows::{Downloads, MAIN, app_page};

pub struct Shell {
  pub log: Arc<Log>,
  pub sidecar: Arc<Sidecar>,
  pub downloads: Downloads,
  /// zoom per window label (menu Darstellung)
  pub zoom: Mutex<HashMap<String, f64>>,
  /// in-app updates (off in the test build)
  pub updates: updater::Updates,
  pub updates_enabled: bool,
  settings_file: PathBuf,
}

impl Shell {
  pub fn reveal_log(&self, app: &AppHandle) {
    if let Err(err) = app.opener().reveal_item_in_dir(self.log.path()) {
      self.log.shell(&format!("cannot reveal the log: {err}"));
    }
  }

  fn main_zoom(&self) -> f64 {
    std::fs::read_to_string(&self.settings_file)
      .ok()
      .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
      .and_then(|v| v.get("zoom").and_then(|z| z.as_f64()))
      .filter(|z| (0.5..=2.0).contains(z))
      .unwrap_or(1.0)
  }

  pub fn save_main_zoom(&self, zoom: f64) {
    let _ = std::fs::write(&self.settings_file, serde_json::json!({ "zoom": zoom }).to_string());
  }
}

/// Sidecar events → main window.
struct MainWindowEvents {
  app: AppHandle,
  log: OnceLock<Arc<Log>>,
}

impl Events for MainWindowEvents {
  fn sidecar_event(&self, event: Event) {
    let Some(window) = self.app.get_webview_window(MAIN) else {
      return;
    };
    let url = match event {
      Event::Ready(url) => url,
      Event::Starting => app_page(&[]),
      Event::Failed { title, message } => {
        if let Some(log) = self.log.get() {
          log.shell(&format!("showing error: {title}: {message}"));
        }
        let log_hint = "Details stehen im Protokoll (Hilfe → Protokoll im Finder zeigen).";
        app_page(&[
          ("state", "error"),
          ("title", &title),
          ("message", &format!("{message}\n\n{log_hint}")),
        ])
      }
    };
    let _ = window.navigate(url);
  }
}

#[tauri::command]
fn restart(app: AppHandle) {
  let shell = app.state::<Arc<Shell>>().inner().clone();
  if let Some(window) = app.get_webview_window(MAIN) {
    let _ = window.navigate(app_page(&[]));
  }
  std::thread::spawn(move || shell.sidecar.restart());
}

#[tauri::command]
fn open_log(app: AppHandle) {
  app.state::<Arc<Shell>>().reveal_log(&app);
}

/// Menu "nesev beenden" (⌘Q): asks first when the main window's page has unsaved changes.
pub fn quit(app: &AppHandle) {
  let shell = app.state::<Arc<Shell>>().inner().clone();
  // the bundle is being swapped: the app restarts by itself in a moment
  if updater::is_installing(&shell) {
    shell.log.shell("quit ignored: an update is being installed");
    return;
  }
  let Some(main) = app.get_webview_window(MAIN) else {
    app.exit(0);
    return;
  };
  let handle = app.clone();
  guard::confirm_discard(main, shell.log.clone(), move || {
    updater::install_pending_before_exit(&handle, &shell);
    handle.exit(0);
  });
}

fn show_main(app: &AppHandle) {
  if let Some(window) = app.get_webview_window(MAIN) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
  }
}

/// The test build ("nesev Test", see desktop/README.md) is recognised by its identifier.
fn is_test_build(app: &AppHandle) -> bool {
  app.config().identifier.ends_with(".test")
}

/// Before each server start. The test build refuses to run without its own data and config dir (set through
/// LSEnvironment in its Info.plist): otherwise the server would use the per-user config and could open real books.
/// NESEV_DESKTOP_PORT (the test build: 3996) is passed on as `--port`.
fn preflight(test_build: bool) -> Result<Vec<String>, (String, String)> {
  if test_build {
    let missing: Vec<&str> = ["NESEV_DATA_DIR", "NESEV_CONFIG_DIR"]
      .into_iter()
      .filter(|k| std::env::var_os(k).is_none_or(|v| v.is_empty()))
      .collect();
    if !missing.is_empty() {
      return Err((
        "Testversion ohne eigenen Datenordner".into(),
        format!(
          "Diese Testversion startet nur mit eigenem Daten- und Konfigurationsordner, es fehlt: {}. \
           Bitte neu bauen und installieren: bun run desktop:build -- --test --install",
          missing.join(", ")
        ),
      ));
    }
  }
  match std::env::var("NESEV_DESKTOP_PORT") {
    Ok(port) if !port.is_empty() => match port.parse::<u16>() {
      Ok(p) if p > 0 => Ok(vec!["--port".into(), p.to_string()]),
      _ => Err((
        "nesev konnte nicht gestartet werden".into(),
        format!("Ungültiger Port in NESEV_DESKTOP_PORT: {port}"),
      )),
    },
    _ => Ok(vec![]),
  }
}

/// The server binary: NESEV_DESKTOP_SIDECAR (tests), else `nesev` next to this executable (Tauri's externalBin).
fn sidecar_program() -> PathBuf {
  if let Some(path) = std::env::var_os("NESEV_DESKTOP_SIDECAR").filter(|p| !p.is_empty()) {
    return PathBuf::from(path);
  }
  let exe = std::env::current_exe().expect("current executable");
  exe.parent().expect("executable directory").join("nesev")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let context = tauri::generate_context!();
  // the test build ("nesev Test") gets no updater at all
  // (macOS only for now: the shell is built and tested there; the bundle swap is platform-specific)
  let updates_enabled = cfg!(target_os = "macos") && !context.config().identifier.ends_with(".test");
  let mut builder = tauri::Builder::default();
  // first plugin: a second launch only focuses the running app. Debug test runs (NESEV_DESKTOP_TEST_DIR) skip it, so
  // they work while someone has the app open, unless NESEV_DESKTOP_SINGLE_INSTANCE=1 (updater restart test).
  let skip_single_instance = cfg!(debug_assertions)
    && std::env::var_os("NESEV_DESKTOP_TEST_DIR").is_some()
    && std::env::var("NESEV_DESKTOP_SINGLE_INSTANCE").as_deref() != Ok("1");
  if !skip_single_instance {
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      if let Some(shell) = app.try_state::<Arc<Shell>>() {
        shell.log.shell("second launch: focusing the window");
      }
      show_main(app);
    }));
  }
  if updates_enabled {
    builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
  }
  let app = builder
    .plugin(
      tauri_plugin_window_state::Builder::new()
        .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN)
        .with_filter(|label| label == MAIN)
        .build(),
    )
    // without its click interceptor: that one sends target=_blank links to IPC, which the remote nesev UI can't use
    .plugin(
      tauri_plugin_opener::Builder::new()
        .open_js_links_on_click(false)
        .build(),
    )
    .invoke_handler(tauri::generate_handler![restart, open_log])
    .menu(menu::build)
    .on_menu_event(|app, event| {
      let shell = app.state::<Arc<Shell>>();
      menu::handle(app, &shell, event.id().as_ref());
    })
    .on_window_event(|window, event| {
      if window.label() != MAIN {
        return;
      }
      match event {
        // closing the main window asks first when its page has unsaved changes, then destroys it (no new event)
        WindowEvent::CloseRequested { api, .. } => {
          api.prevent_close();
          let app = window.app_handle().clone();
          let shell = app.state::<Arc<Shell>>().inner().clone();
          if updater::is_installing(&shell) {
            shell.log.shell("close ignored: an update is being installed");
            return;
          }
          if let Some(main) = app.get_webview_window(MAIN) {
            let target = main.clone();
            guard::confirm_discard(main, shell.log.clone(), move || {
              updater::install_pending_before_exit(&app, &shell);
              let _ = target.destroy();
            });
          }
        }
        // closing the main window quits (and stops the server); document windows just close
        WindowEvent::Destroyed => window.app_handle().exit(0),
        _ => {}
      }
    })
    .setup(move |app| {
      let handle = app.handle().clone();
      let log = Arc::new(Log::open(&app.path().app_log_dir()?));
      let data_dir = app.path().app_data_dir()?;
      std::fs::create_dir_all(&data_dir)?;
      log.shell(&format!("nesev desktop {} starting", app.package_info().version));

      let events = Arc::new(MainWindowEvents {
        app: handle.clone(),
        log: OnceLock::new(),
      });
      let _ = events.log.set(log.clone());
      let test_build = is_test_build(&handle);
      let sidecar = Sidecar::new(
        sidecar_program(),
        data_dir.clone(),
        Box::new(move || preflight(test_build)),
        log.clone(),
        events,
      );
      let shell = Arc::new(Shell {
        log,
        sidecar: sidecar.clone(),
        downloads: Downloads::default(),
        zoom: Mutex::new(HashMap::new()),
        updates: updater::Updates::default(),
        updates_enabled,
        settings_file: data_dir.join("shell.json"),
      });
      app.manage(shell.clone());

      let main = windows::create_main(&handle, &shell)?;
      let zoom = shell.main_zoom();
      if (zoom - 1.0).abs() > 0.001 && main.set_zoom(zoom).is_ok() {
        shell.zoom.lock().unwrap().insert(MAIN.into(), zoom);
      }
      sidecar.start();
      if updates_enabled {
        updater::start_auto_checks(&handle);
      }
      #[cfg(debug_assertions)]
      testhook::start(&handle);
      Ok(())
    })
    .build(context)
    .expect("error while building the nesev desktop app");

  app.run(|app, event| match event {
    RunEvent::Exit => {
      let shell = app.state::<Arc<Shell>>();
      updater::wait_for_install(&shell);
      shell.sidecar.shutdown();
    }
    #[cfg(target_os = "macos")]
    RunEvent::Reopen { .. } => show_main(app),
    _ => {}
  });
}

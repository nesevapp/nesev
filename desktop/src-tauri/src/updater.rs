//! In-app updates (tauri-plugin-updater, Tauri's static latest.json, minisign-signed .app.tar.gz).
//!
//! - Automatic: the shell never asks GitHub by itself. A minute after start and then every few hours it asks its own
//!   server (`GET /api/update`: once-a-day cache, honours "Nach Updates suchen" and NESEV_UPDATE_CHECK=0); only when
//!   that says `newer` the updater checks the endpoint. A found update gets a sheet "nesev <ver> ist verfügbar."
//!   (Jetzt aktualisieren / Später); "Später" skips that version until the next start.
//! - Menu "Nach Updates suchen …": checks the endpoint right away (even with the automatic check off) and also says
//!   "ist aktuell" or shows the error. `nesev-desktop://update` (the web UI's "Jetzt aktualisieren") installs directly.
//! - Install: unsaved-changes question (guard.rs), download with progress notice in the page (signature checked by
//!   the plugin), stop the server the normal way, swap the bundle, app.restart(). Errors: a sheet, the app keeps
//!   running (and its server is started again if it was already stopped).
//! - The test build ("nesev Test") has no updater. Debug builds only: NESEV_UPDATER_ENDPOINT (latest.json URL),
//!   NESEV_UPDATER_STATUS_URL (instead of <server>/api/update), NESEV_UPDATER_FIRST_CHECK_SECS,
//!   NESEV_UPDATER_CHECK_EVERY_SECS.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager, Url, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::Shell;
use crate::dialog::{self, Alert};
use crate::windows::{MAIN, app_name};

const FIRST_CHECK: Duration = Duration::from_secs(60);
const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);
const NOTES_MAX_CHARS: usize = 600;

#[derive(Default)]
pub struct Updates {
  /// versions the user answered "Später" for (until the next start)
  skipped: Mutex<HashSet<String>>,
  busy: AtomicBool,
}

/// Clears `busy` when dropped, on every path (answered, failed, cancelled, callback dropped).
struct Busy(Arc<Shell>);

impl Drop for Busy {
  fn drop(&mut self) {
    self.0.updates.busy.store(false, Ordering::SeqCst);
  }
}

fn try_busy(shell: &Arc<Shell>) -> Option<Busy> {
  if shell.updates.busy.swap(true, Ordering::SeqCst) {
    return None;
  }
  Some(Busy(shell.clone()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
  /// background: silent unless an update is found and not skipped
  Auto,
  /// menu: also reports "ist aktuell" and errors
  Manual,
  /// the web UI's "Jetzt aktualisieren": install right away
  Direct,
}

/// Starts the background checks (not in the test build).
pub fn start_auto_checks(app: &AppHandle) {
  let app = app.clone();
  std::thread::spawn(move || {
    std::thread::sleep(debug_secs("NESEV_UPDATER_FIRST_CHECK_SECS").unwrap_or(FIRST_CHECK));
    loop {
      let shell = app.state::<Arc<Shell>>().inner().clone();
      if server_says_newer(&shell) {
        check(&app, &shell, Mode::Auto);
      }
      std::thread::sleep(debug_secs("NESEV_UPDATER_CHECK_EVERY_SECS").unwrap_or(CHECK_EVERY));
    }
  });
}

/// Menu "Nach Updates suchen …"
pub fn check_from_menu(app: &AppHandle) {
  let app = app.clone();
  std::thread::spawn(move || {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    check(&app, &shell, Mode::Manual);
  });
}

/// `nesev-desktop://update` from the web UI's update hint
pub fn install_from_web(app: &AppHandle) {
  let app = app.clone();
  std::thread::spawn(move || {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    check(&app, &shell, Mode::Direct);
  });
}

#[cfg(debug_assertions)]
fn debug_secs(var: &str) -> Option<Duration> {
  std::env::var(var).ok()?.parse().ok().map(Duration::from_secs)
}

#[cfg(not(debug_assertions))]
fn debug_secs(_var: &str) -> Option<Duration> {
  None
}

/// The server's cached "is there a newer nesev?" (it respects the user's setting and NESEV_UPDATE_CHECK=0).
fn server_says_newer(shell: &Shell) -> bool {
  #[cfg(debug_assertions)]
  let status_url = std::env::var("NESEV_UPDATER_STATUS_URL")
    .ok()
    .and_then(|u| Url::parse(&u).ok());
  #[cfg(not(debug_assertions))]
  let status_url: Option<Url> = None;
  let Some(url) = status_url.or_else(|| shell.sidecar.server_url().and_then(|u| u.join("/api/update").ok())) else {
    return false;
  };
  let path = match url.query() {
    Some(q) => format!("{}?{q}", url.path()),
    None => url.path().to_string(),
  };
  let Some((200, body)) = crate::http::get(&url, &path, Duration::from_secs(30), 1024 * 1024) else {
    return false;
  };
  let json: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
  let newer = json.get("newer").and_then(|v| v.as_bool()) == Some(true);
  shell.log.shell(&format!(
    "update status: newer {newer} (latest {})",
    json.get("latest").and_then(|v| v.as_str()).unwrap_or("?")
  ));
  newer
}

fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
  #[allow(unused_mut)]
  let mut builder = app.updater_builder().timeout(Duration::from_secs(15 * 60));
  #[cfg(debug_assertions)]
  if let Ok(endpoint) = std::env::var("NESEV_UPDATER_ENDPOINT") {
    let url = Url::parse(&endpoint).map_err(|e| format!("NESEV_UPDATER_ENDPOINT: {e}"))?;
    builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
  }
  builder.build().map_err(|e| e.to_string())
}

fn check(app: &AppHandle, shell: &Arc<Shell>, mode: Mode) {
  let Some(busy) = try_busy(shell) else {
    shell.log.shell("update: a check or install is already running");
    return;
  };
  let Some(main) = app.get_webview_window(MAIN) else {
    return;
  };
  let name = app_name(app);
  let result = build_updater(app).and_then(|u| tauri::async_runtime::block_on(u.check()).map_err(|e| e.to_string()));
  match result {
    Err(err) => {
      shell.log.shell(&format!("update check failed: {err}"));
      if mode != Mode::Auto {
        dialog::show(
          &main,
          Alert::info(
            "Update-Prüfung fehlgeschlagen",
            format!("Es konnte nicht geprüft werden, ob es eine neue Version gibt.\n\n{err}"),
          ),
          |_| {},
        );
      }
    }
    Ok(None) => {
      shell.log.shell("update check: no newer version");
      if mode != Mode::Auto {
        let version = app.package_info().version.to_string();
        dialog::show(
          &main,
          Alert::info(format!("{name} ist aktuell ({version})."), ""),
          |_| {},
        );
      }
    }
    Ok(Some(update)) => {
      shell.log.shell(&format!(
        "update available: {} (current {})",
        update.version, update.current_version
      ));
      if mode == Mode::Direct {
        install(app, shell, update, busy);
        return;
      }
      if mode == Mode::Auto && shell.updates.skipped.lock().unwrap().contains(&update.version) {
        shell.log.shell(&format!("update {} skipped (Später)", update.version));
        return;
      }
      let notes = short_notes(update.body.as_deref());
      let alert = Alert {
        title: format!("{name} {} ist verfügbar.", update.version),
        text: format!(
          "Installiert ist {}. Nach dem Update startet {name} neu, deine Daten bleiben.{}",
          update.current_version,
          if notes.is_empty() {
            String::new()
          } else {
            format!("\n\n{notes}")
          }
        ),
        buttons: vec!["Jetzt aktualisieren".into(), "Später".into()],
        warning: false,
        destructive: false,
      };
      let (app2, shell2) = (app.clone(), shell.clone());
      dialog::show(&main, alert, move |button| {
        if button == Some(0) {
          std::thread::spawn(move || install(&app2, &shell2, update, busy));
        } else {
          shell2.log.shell(&format!("update {}: Später", update.version));
          shell2.updates.skipped.lock().unwrap().insert(update.version.clone());
          drop(busy);
        }
      });
    }
  }
}

fn short_notes(body: Option<&str>) -> String {
  let body = body.unwrap_or("").trim();
  if body.chars().count() <= NOTES_MAX_CHARS {
    return body.to_string();
  }
  let cut: String = body.chars().take(NOTES_MAX_CHARS).collect();
  format!("{} …", cut.trim_end())
}

/// The .app bundle this executable runs from.
fn bundle_path() -> Option<PathBuf> {
  let exe = std::env::current_exe().ok()?;
  exe
    .ancestors()
    .find(|p| p.extension().is_some_and(|e| e == "app"))
    .map(PathBuf::from)
}

/// The update swaps the bundle inside its folder, so that folder must be writable (a probe file, removed again).
fn check_bundle_writable() -> Result<(), String> {
  let Some(bundle) = bundle_path() else {
    return Err("Updates gehen nur in der gebauten App (nesev.app), nicht beim Entwickeln.".into());
  };
  let dir = bundle.parent().unwrap_or(&bundle).to_path_buf();
  let probe = dir.join(format!(".nesev-update-test-{}", std::process::id()));
  match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
    Ok(_) => {
      let _ = std::fs::remove_file(&probe);
      Ok(())
    }
    Err(err) => Err(format!(
      "nesev darf „{}“ nicht ersetzen ({err}). Lade die neue Version von GitHub und ersetze die App selbst, \
       oder verschiebe die App in einen Ordner, in den du schreiben darfst.",
      bundle.display()
    )),
  }
}

fn install(app: &AppHandle, shell: &Arc<Shell>, update: Update, busy: Busy) {
  let Some(main) = app.get_webview_window(MAIN) else {
    return;
  };
  if let Err(message) = check_bundle_writable() {
    shell.log.shell(&format!("update not possible: {message}"));
    dialog::show(&main, Alert::info("Update nicht möglich", message), move |_| {
      drop(busy)
    });
    return;
  }
  let (app2, shell2, main2) = (app.clone(), shell.clone(), main.clone());
  crate::guard::confirm_discard(main, shell.log.clone(), move || {
    let _busy = busy;
    run_install(&app2, &shell2, &main2, update);
  });
}

fn run_install(app: &AppHandle, shell: &Arc<Shell>, main: &WebviewWindow, update: Update) {
  let version = update.version.clone();
  shell
    .log
    .shell(&format!("update {version}: downloading {}", update.download_url));
  progress(main, Some(&format!("Update auf {version} wird geladen …")));
  let mut received = 0usize;
  let mut shown = None;
  let downloaded = tauri::async_runtime::block_on(update.download(
    |chunk, total| {
      received += chunk;
      if let Some(total) = total.filter(|t| *t > 0) {
        let percent = (received as u64 * 100 / total).min(100);
        if shown != Some(percent) {
          shown = Some(percent);
          progress(main, Some(&format!("Update auf {version} wird geladen … {percent} %")));
        }
      }
    },
    || {},
  ));
  let bytes = match downloaded {
    Ok(bytes) => bytes,
    Err(err) => {
      shell.log.shell(&format!("update {version}: download failed: {err}"));
      progress(main, None);
      fail(main, &err);
      return;
    }
  };
  shell.log.shell(&format!(
    "update {version}: downloaded and verified ({} bytes), stopping the server",
    bytes.len()
  ));
  progress(main, Some(&format!("Update auf {version} wird installiert …")));
  shell.sidecar.stop_for_update();
  if let Err(err) = update.install(&bytes) {
    shell.log.shell(&format!("update {version}: install failed: {err}"));
    progress(main, None);
    fail(main, &err);
    shell.sidecar.start();
    return;
  }
  shell.log.shell(&format!("update {version}: installed, restarting"));
  app.restart();
}

fn fail(main: &WebviewWindow, err: &tauri_plugin_updater::Error) {
  use tauri_plugin_updater::Error;
  let text = match err {
    Error::Minisign(_) | Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion => {
      "Die Signatur des Updates ist ungültig. Das Update wurde nicht installiert, nesev läuft weiter wie bisher."
        .to_string()
    }
    Error::Reqwest(_) | Error::Network(_) => {
      format!(
        "Das Update konnte nicht geladen werden. Prüfe die Internetverbindung und versuche es später erneut.\n\n{err}"
      )
    }
    _ => format!("Das Update konnte nicht installiert werden, nesev läuft weiter wie bisher.\n\n{err}"),
  };
  dialog::show(main, Alert::info("Update fehlgeschlagen", text), |_| {});
}

/// A notice at the bottom of the page while downloading/installing (None removes it).
fn progress(main: &WebviewWindow, text: Option<&str>) {
  let text = serde_json::to_string(&text).unwrap();
  let _ = main.eval(format!(
    r##"(() => {{
  const text = {text};
  let el = document.getElementById("nesev-desktop-update");
  if (text === null) {{ el?.remove(); return; }}
  if (!el) {{
    el = document.createElement("div");
    el.id = "nesev-desktop-update";
    el.setAttribute("role", "status");
    const dark = document.documentElement.classList.contains("dark") || matchMedia("(prefers-color-scheme: dark)").matches;
    el.style.cssText = "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;padding:10px 16px;border-radius:8px;font:13px/1.4 Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.12);border:1px solid " + (dark ? "rgba(255,255,255,.12);background:#27272a;color:#f4f4f5" : "#e4e4e7;background:#fff;color:#18181b");
    document.body.append(el);
  }}
  el.textContent = text;
}})();"##
  ));
}

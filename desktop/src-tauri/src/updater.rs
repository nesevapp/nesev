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
/// latest.json must answer quickly; the download may take long on a slow line (the stream itself has no deadline
/// beyond this)
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
/// how long the shell's exit waits for a running bundle swap (Dock quit, logout)
const INSTALL_EXIT_WAIT: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub struct Updates {
  /// versions the user answered "Später" for (until the next start)
  skipped: Mutex<HashSet<String>>,
  busy: AtomicBool,
  /// the bundle is being swapped: quitting now could leave a broken app behind
  installing: AtomicBool,
  /// swapped, app.restart() under way: quitting is still refused, but the exit handler must not wait anymore
  restarting: AtomicBool,
  /// downloaded and verified, but the user kept unsaved changes: installed with "Jetzt neu starten" or on quit
  ready: Mutex<Option<Ready>>,
}

struct Ready {
  update: Update,
  bytes: Vec<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum After {
  Restart,
  /// the app is quitting anyway (install-on-quit)
  Exit,
}

/// Quit and close are refused while the bundle is swapped and until the restart.
pub fn is_installing(shell: &Shell) -> bool {
  shell.updates.installing.load(Ordering::SeqCst) || shell.updates.restarting.load(Ordering::SeqCst)
}

/// RunEvent::Exit (e.g. Dock quit or logout, which the shell can't refuse): let a running bundle swap finish first;
/// the install thread then restarts the app itself.
pub fn wait_for_install(shell: &Shell) {
  let start = std::time::Instant::now();
  let swapping = || shell.updates.installing.load(Ordering::SeqCst);
  if swapping() {
    shell
      .log
      .shell("exit requested during the update install: waiting for it");
  }
  while swapping() && start.elapsed() < INSTALL_EXIT_WAIT {
    std::thread::sleep(Duration::from_millis(100));
  }
}

/// Before the app quits (menu ⌘Q, closing the main window; after the unsaved-changes question): install an update
/// that was postponed. Blocking; on failure the app quits with the old version.
pub fn install_pending_before_exit(app: &AppHandle, shell: &Arc<Shell>) {
  let Some(ready) = shell.updates.ready.lock().unwrap().take() else {
    return;
  };
  let Some(main) = app.get_webview_window(MAIN) else {
    return;
  };
  shell
    .log
    .shell(&format!("update {}: installing on quit", ready.update.version));
  install_now(app, shell, &main, ready, After::Exit);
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
  let mut builder = app.updater_builder().timeout(CHECK_TIMEOUT);
  #[cfg(debug_assertions)]
  if let Ok(endpoint) = std::env::var("NESEV_UPDATER_ENDPOINT") {
    let url = Url::parse(&endpoint).map_err(|e| format!("NESEV_UPDATER_ENDPOINT: {e}"))?;
    builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
  }
  builder.build().map_err(|e| e.to_string())
}

fn check(app: &AppHandle, shell: &Arc<Shell>, mode: Mode) {
  let Some(main) = app.get_webview_window(MAIN) else {
    return;
  };
  let name = app_name(app);
  let Some(busy) = try_busy(shell) else {
    shell.log.shell("update: a check or install is already running");
    if mode != Mode::Auto {
      dialog::show(
        &main,
        Alert::info(
          "Update läuft bereits",
          "Es läuft bereits eine Update-Prüfung oder -Installation.",
        ),
        |_| {},
      );
    }
    return;
  };
  // downloaded earlier and postponed because of unsaved changes: offer the restart instead of checking again
  let postponed = shell
    .updates
    .ready
    .lock()
    .unwrap()
    .as_ref()
    .map(|r| r.update.version.clone());
  if let Some(version) = postponed {
    if mode == Mode::Auto {
      return;
    }
    let alert = Alert {
      title: format!("{name} {version} ist bereit."),
      text: format!("Das Update ist geladen. {name} startet dafür neu, deine Daten bleiben."),
      buttons: vec!["Jetzt neu starten".into(), "Später".into()],
      warning: false,
      destructive: false,
    };
    let (app2, shell2) = (app.clone(), shell.clone());
    dialog::show(&main, alert, move |reply| {
      if reply == dialog::Answer::Button(0) {
        std::thread::spawn(move || restart_with_ready(&app2, &shell2, busy));
      }
    });
    return;
  }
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
      dialog::show(&main, alert, move |reply| match reply {
        dialog::Answer::Button(0) => {
          std::thread::spawn(move || install(&app2, &shell2, update, busy));
        }
        dialog::Answer::Button(_) => {
          shell2.log.shell(&format!("update {}: Später", update.version));
          shell2.updates.skipped.lock().unwrap().insert(update.version.clone());
          drop(busy);
        }
        // no window or the sheet ended without a button: neither install nor remember "Später"
        dialog::Answer::Dismissed | dialog::Answer::NoWindow => drop(busy),
      });
    }
  }
}

/// Release notes (GitHub Markdown) as plain text for the sheet, shortened.
fn short_notes(body: Option<&str>) -> String {
  let text = plain_notes(body.unwrap_or(""));
  if text.chars().count() <= NOTES_MAX_CHARS {
    return text;
  }
  let cut: String = text.chars().take(NOTES_MAX_CHARS).collect();
  format!("{} …", cut.trim_end())
}

/// Headings lose their #, list items become "• ", [text](url) becomes text, link reference lines, HTML comments,
/// emphasis/code marks and runs of blank lines go.
fn plain_notes(markdown: &str) -> String {
  let mut out: Vec<String> = Vec::new();
  let mut in_comment = false;
  for raw in markdown.lines() {
    let mut line = raw.trim_end().to_string();
    if in_comment {
      if let Some(end) = line.find("-->") {
        line = line[end + 3..].to_string();
        in_comment = false;
      } else {
        continue;
      }
    }
    if let Some(start) = line.find("<!--") {
      match line[start..].find("-->") {
        Some(end) => line.replace_range(start..start + end + 3, ""),
        None => {
          line.truncate(start);
          in_comment = true;
        }
      }
    }
    let trimmed = line.trim_start();
    // [label]: https://… reference definitions
    if trimmed.starts_with('[') && trimmed.contains("]:") && !trimmed.contains("](") {
      continue;
    }
    let indent = line.len() - trimmed.len();
    let mut text = if let Some(rest) = trimmed.strip_prefix('#') {
      rest.trim_start_matches('#').trim().to_string()
    } else if let Some(rest) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
      format!("{}• {}", " ".repeat(indent.min(4)), rest.trim())
    } else {
      trimmed.to_string()
    };
    text = strip_links(&text).replace("**", "").replace("__", "").replace('`', "");
    if text.trim().is_empty() {
      if out.last().is_some_and(|l| !l.is_empty()) {
        out.push(String::new());
      }
      continue;
    }
    out.push(text);
  }
  while out.last().is_some_and(|l| l.is_empty()) {
    out.pop();
  }
  out.join("\n")
}

/// [text](url) → text, ![alt](url) → alt, [text] (reference/shortcut links like "## [0.1.5]") → text
fn strip_links(line: &str) -> String {
  let mut out = String::new();
  let mut rest = line;
  while let Some(open) = rest.find('[') {
    let Some(close) = rest[open..].find(']').map(|i| open + i) else {
      break;
    };
    let before = &rest[..open];
    out.push_str(before.strip_suffix('!').unwrap_or(before));
    out.push_str(&rest[open + 1..close]);
    rest = &rest[close + 1..];
    // drop an inline target "(url)" or a reference "[id]"
    if rest.starts_with('(') {
      if let Some(end) = rest.find(')') {
        rest = &rest[end + 1..];
      }
    } else if rest.starts_with('[')
      && let Some(end) = rest.find(']')
    {
      rest = &rest[end + 1..];
    }
  }
  out.push_str(rest);
  out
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
    download_then_install(&app2, &shell2, &main2, update, busy);
  });
}

fn download_then_install(app: &AppHandle, shell: &Arc<Shell>, main: &WebviewWindow, mut update: Update, busy: Busy) {
  let version = update.version.clone();
  shell
    .log
    .shell(&format!("update {version}: downloading {}", update.download_url));
  page_notice(main, Notice::Progress(format!("Update auf {version} wird geladen …")));
  // the check used CHECK_TIMEOUT; the download gets its own, generous one
  update.timeout = Some(DOWNLOAD_TIMEOUT);
  let mut received = 0usize;
  let mut shown = None;
  let downloaded = tauri::async_runtime::block_on(update.download(
    |chunk, total| {
      received += chunk;
      // percent with a Content-Length, else megabytes so far
      let (step, text) = match total.filter(|t| *t > 0) {
        Some(total) => {
          let percent = (received as u64 * 100 / total).min(100);
          (percent, format!("{percent} %"))
        }
        None => {
          let mb = received as u64 / 1_000_000;
          (mb, format!("{mb} MB"))
        }
      };
      if shown != Some(step) {
        shown = Some(step);
        page_notice(
          main,
          Notice::Progress(format!("Update auf {version} wird geladen … {text}")),
        );
      }
    },
    || {},
  ));
  let bytes = match downloaded {
    Ok(bytes) => bytes,
    Err(err) => {
      shell.log.shell(&format!("update {version}: download failed: {err}"));
      page_notice(main, Notice::None);
      fail(main, &err);
      return;
    }
  };
  shell.log.shell(&format!(
    "update {version}: downloaded and verified ({} bytes)",
    bytes.len()
  ));
  page_notice(main, Notice::None);
  // edits made while downloading: ask again right before the server stops (Abbrechen = install later)
  let ready = Ready { update, bytes };
  let slot = Arc::new(Mutex::new(Some((ready, busy))));
  let (app2, shell2, main2, slot2) = (app.clone(), shell.clone(), main.clone(), slot.clone());
  let shell3 = shell.clone();
  let main3 = main.clone();
  crate::guard::confirm_discard_or(
    main.clone(),
    shell.log.clone(),
    move || {
      if let Some((ready, _busy)) = slot2.lock().unwrap().take() {
        install_now(&app2, &shell2, &main2, ready, After::Restart);
      }
    },
    move || {
      if let Some((ready, _busy)) = slot.lock().unwrap().take() {
        postpone(&shell3, &main3, ready);
      }
    },
  );
}

/// Keeps the downloaded update for "Jetzt neu starten" (page notice, menu) or the next quit.
fn postpone(shell: &Arc<Shell>, main: &WebviewWindow, ready: Ready) {
  let version = ready.update.version.clone();
  shell
    .log
    .shell(&format!("update {version}: postponed (unsaved changes kept)"));
  *shell.updates.ready.lock().unwrap() = Some(ready);
  page_notice(
    main,
    Notice::Ready(format!(
      "nesev {version} ist geladen und wird beim Beenden installiert."
    )),
  );
}

/// `nesev-desktop://restart-update` (page notice) or the menu's "Jetzt neu starten": install the postponed update.
pub fn restart_with_pending(app: &AppHandle) {
  let app = app.clone();
  std::thread::spawn(move || {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    let Some(busy) = try_busy(&shell) else { return };
    restart_with_ready(&app, &shell, busy);
  });
}

fn restart_with_ready(app: &AppHandle, shell: &Arc<Shell>, busy: Busy) {
  let Some(main) = app.get_webview_window(MAIN) else {
    return;
  };
  let (app2, shell2, main2) = (app.clone(), shell.clone(), main.clone());
  crate::guard::confirm_discard(main, shell.log.clone(), move || {
    let _busy = busy;
    let Some(ready) = shell2.updates.ready.lock().unwrap().take() else {
      return;
    };
    install_now(&app2, &shell2, &main2, ready, After::Restart);
  });
}

/// Stops the server, swaps the bundle, restarts (or returns, when the app quits anyway). The page is covered and
/// quitting is held back until then.
fn install_now(app: &AppHandle, shell: &Arc<Shell>, main: &WebviewWindow, ready: Ready, after: After) {
  let version = ready.update.version.clone();
  shell.updates.installing.store(true, Ordering::SeqCst);
  page_notice(
    main,
    Notice::Modal(format!(
      "Update auf {version} wird installiert – nesev startet gleich neu."
    )),
  );
  shell
    .log
    .shell(&format!("update {version}: stopping the server and installing"));
  shell.sidecar.stop_for_update();
  let result = ready.update.install(&ready.bytes);
  match (result, after) {
    (Ok(()), After::Restart) => {
      shell.log.shell(&format!("update {version}: installed, restarting"));
      // app.restart() runs the exit handler (wait_for_install) on this thread: the swap is done, so it must not wait;
      // `restarting` keeps quit/close refused until the process is replaced
      shell.updates.restarting.store(true, Ordering::SeqCst);
      shell.updates.installing.store(false, Ordering::SeqCst);
      app.restart();
    }
    (Ok(()), After::Exit) => {
      shell.log.shell(&format!("update {version}: installed, quitting"));
      shell.updates.installing.store(false, Ordering::SeqCst);
    }
    (Err(err), after) => {
      shell.log.shell(&format!("update {version}: install failed: {err}"));
      shell.updates.installing.store(false, Ordering::SeqCst);
      if after == After::Restart {
        page_notice(main, Notice::None);
        fail(main, &err);
        shell.sidecar.start_again();
      }
    }
  }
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

enum Notice {
  None,
  /// small notice at the bottom (download progress)
  Progress(String),
  /// covers the page: nothing can be edited while the bundle is swapped
  Modal(String),
  /// stays until the restart, with "Jetzt neu starten"
  Ready(String),
}

/// The update's notice in the main window's page (injected; the web UI's own toasts aren't reachable from here).
fn page_notice(main: &WebviewWindow, notice: Notice) {
  let (kind, text) = match notice {
    Notice::None => ("none", String::new()),
    Notice::Progress(t) => ("progress", t),
    Notice::Modal(t) => ("modal", t),
    Notice::Ready(t) => ("ready", t),
  };
  let text = serde_json::to_string(&text).unwrap();
  let _ = main.eval(format!(
    r##"(() => {{
  const kind = "{kind}", text = {text};
  document.getElementById("nesev-desktop-update")?.remove();
  if (kind === "none") return;
  const dark = document.documentElement.classList.contains("dark") || matchMedia("(prefers-color-scheme: dark)").matches;
  const colors = dark ? "rgba(255,255,255,.12);background:#27272a;color:#f4f4f5" : "#e4e4e7;background:#fff;color:#18181b";
  const box = document.createElement("div");
  box.style.cssText = "padding:10px 16px;border-radius:8px;font:13px/1.4 Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.12);display:flex;gap:12px;align-items:center;border:1px solid " + colors;
  const span = document.createElement("span");
  span.textContent = text;
  box.append(span);
  let root = box;
  if (kind === "modal") {{
    root = document.createElement("div");
    root.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);cursor:wait";
    for (const t of ["keydown", "keypress", "keyup", "mousedown", "click", "wheel"]) root.addEventListener(t, (e) => {{ e.preventDefault(); e.stopPropagation(); }}, true);
    document.addEventListener("keydown", (e) => {{ if (document.getElementById("nesev-desktop-update")) {{ e.preventDefault(); e.stopPropagation(); }} }}, true);
    document.activeElement?.blur?.();
    root.append(box);
  }} else {{
    box.style.position = "fixed";
    box.style.left = "50%";
    box.style.bottom = "16px";
    box.style.transform = "translateX(-50%)";
    box.style.zIndex = "2147483647";
  }}
  if (kind === "ready") {{
    const a = document.createElement("a");
    a.href = "nesev-desktop://restart-update";
    a.textContent = "Jetzt neu starten";
    a.style.cssText = "flex:none;font-weight:500;color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer";
    box.append(a);
  }}
  root.id = "nesev-desktop-update";
  root.setAttribute("role", "status");
  document.body.append(root);
}})();"##
  ));
}

#[cfg(test)]
mod tests {
  use super::plain_notes;

  #[test]
  fn release_notes_as_plain_text() {
    let md = "## [0.1.5] - 2026-12-01\n\n### Added\n- **Desktop**: in-app updates ([#12](https://github.com/x/y/pull/12))\n  - nested `item`\n\n<!-- hidden -->\n### Fixed\n* Bug with ![logo](a.png) image\n\n[0.1.5]: https://github.com/x/y/compare/v0.1.4...v0.1.5\n";
    assert_eq!(
      plain_notes(md),
      "0.1.5 - 2026-12-01\n\nAdded\n• Desktop: in-app updates (#12)\n  • nested item\n\nFixed\n• Bug with logo image"
    );
  }
}

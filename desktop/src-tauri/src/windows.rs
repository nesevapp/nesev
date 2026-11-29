//! Windows and what their webviews may do.
//!
//! - Navigation stays on the shell's own page (tauri://), the nesev server's origin, about:/blob:/data:.
//!   Everything else (other http(s) origins, mailto:, …) opens in the default browser.
//! - window.open / target=_blank to the server origin (PDFs, receipts) or about:blank (the web opens an empty tab
//!   first and sets its location once a PDF is rendered) gets a new shell window sharing the opener's WebKit
//!   configuration, so blob: URLs and the opener handle keep working. Other targets open in the browser.
//! - Downloads (Content-Disposition: attachment, <a download>) are saved to ~/Downloads (WebKit's suggested name,
//!   " (1)" etc. on collisions); when done, a small notice in the page offers "Im Finder zeigen".
//! - The webview's own file drop handler is off, so HTML drag & drop (receipt upload) reaches the page.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_opener::OpenerExt;

use crate::Shell;

pub const MAIN: &str = "main";
/// custom scheme the injected download notice navigates to; handled (and cancelled) in on_navigation
const ACTION_SCHEME: &str = "nesev-desktop";

#[derive(Default)]
pub struct Downloads {
  /// destinations by download URL, in request order (WebKit reports the finish by URL only)
  pending: Mutex<HashMap<String, VecDeque<PathBuf>>>,
  /// finished files the page may ask to reveal, by id
  done: Mutex<HashMap<u64, PathBuf>>,
  /// downloads the shell refused (no write permission): their Finished(false) gets no second notice
  refused: Mutex<HashMap<String, usize>>,
  next_id: AtomicU64,
}

/// numbers the document windows: doc-1, doc-2, …
static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

/// URL of the shell's own page (desktop/ui/index.html), with query parameters.
pub fn app_page(params: &[(&str, &str)]) -> Url {
  #[cfg(any(target_os = "macos", target_os = "ios"))]
  let base = "tauri://localhost/index.html";
  #[cfg(not(any(target_os = "macos", target_os = "ios")))]
  let base = "http://tauri.localhost/index.html";
  if params.is_empty() {
    Url::parse(base).unwrap()
  } else {
    Url::parse_with_params(base, params).unwrap()
  }
}

/// "nesev", or "nesev Test" for the test build (productName)
pub fn app_name(app: &AppHandle) -> String {
  app.config().product_name.clone().unwrap_or_else(|| "nesev".into())
}

pub fn create_main(app: &AppHandle, shell: &Arc<Shell>) -> tauri::Result<WebviewWindow> {
  let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
    .title(app_name(app))
    .inner_size(1360.0, 900.0)
    .min_inner_size(760.0, 520.0)
    .center();
  with_handlers(builder, app, shell).build()
}

fn create_child(app: &AppHandle, shell: &Arc<Shell>, features: NewWindowFeatures) -> tauri::Result<WebviewWindow> {
  let n = NEXT_WINDOW.fetch_add(1, Ordering::SeqCst);
  let mut builder = WebviewWindowBuilder::new(
    app,
    format!("doc-{n}"),
    WebviewUrl::External("about:blank".parse().unwrap()),
  )
  .title(app_name(app))
  .inner_size(900.0, 1000.0)
  .min_inner_size(400.0, 300.0);
  // cascade from the main window instead of WebKit's default (top-left corner)
  if let Some(main) = app.get_webview_window(MAIN)
    && let (Ok(pos), Ok(scale)) = (main.outer_position(), main.scale_factor())
  {
    let offset = 28.0 * ((n - 1) % 8 + 1) as f64;
    builder = builder.position(pos.x as f64 / scale + offset, pos.y as f64 / scale + offset);
  }
  with_handlers(builder.window_features(features), app, shell).build()
}

fn with_handlers<'a>(
  builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
  app: &AppHandle,
  shell: &Arc<Shell>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
  let (nav_app, nav_shell) = (app.clone(), shell.clone());
  let (new_app, new_shell) = (app.clone(), shell.clone());
  let dl_shell = shell.clone();
  // tells the web UI it runs inside the app (no IPC, just a flag): it then offers "Jetzt aktualisieren"
  let marker = format!(
    "Object.defineProperty(window, \"__NESEV_DESKTOP__\", {{ value: Object.freeze({{ update: {} }}) }});",
    shell.updates_enabled
  );
  builder
    .initialization_script(marker)
    .disable_drag_drop_handler()
    .on_navigation(move |url| allow_navigation(&nav_app, &nav_shell, url))
    .on_new_window(move |url, features| new_window(&new_app, &new_shell, url, features))
    .on_download(move |webview, event| on_download(&dl_shell, webview, event))
    .on_document_title_changed(|window, title| {
      if window.label() != MAIN {
        let name = app_name(window.app_handle());
        let _ = window.set_title(if title.trim().is_empty() { &name } else { title.trim() });
      }
    })
}

fn is_server(shell: &Shell, url: &Url) -> bool {
  shell.sidecar.server_url().is_some_and(|s| s.origin() == url.origin())
}

fn allow_navigation(app: &AppHandle, shell: &Arc<Shell>, url: &Url) -> bool {
  match url.scheme() {
    "tauri" | "about" | "blob" | "data" => true,
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    "http" if url.host_str() == Some("tauri.localhost") => true,
    "http" | "https" if is_server(shell, url) => true,
    ACTION_SCHEME => {
      handle_action(app, shell, url);
      false
    }
    _ => {
      open_external(app, shell, url);
      false
    }
  }
}

fn new_window(app: &AppHandle, shell: &Arc<Shell>, url: Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
  let internal = matches!(url.scheme(), "about" | "blob") || is_server(shell, &url);
  if !internal {
    open_external(app, shell, &url);
    return NewWindowResponse::Deny;
  }
  match create_child(app, shell, features) {
    Ok(window) => {
      shell.log.shell(&format!("new window {} for {url}", window.label()));
      NewWindowResponse::Create { window }
    }
    Err(err) => {
      shell.log.shell(&format!("cannot open a window for {url}: {err}"));
      NewWindowResponse::Deny
    }
  }
}

fn open_external(app: &AppHandle, shell: &Shell, url: &Url) {
  if !matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
    shell.log.shell(&format!("blocked navigation to {url}"));
    return;
  }
  shell.log.shell(&format!("opening in the default browser/app: {url}"));
  if let Err(err) = app.opener().open_url(url.as_str(), None::<&str>) {
    shell.log.shell(&format!("cannot open {url}: {err}"));
  }
}

fn handle_action(app: &AppHandle, shell: &Shell, url: &Url) {
  // nesev-desktop://update: the web UI's "Jetzt aktualisieren"
  if url.host_str() == Some("update") {
    if shell.updates_enabled {
      shell.log.shell("update requested by the page");
      crate::updater::install_from_web(app);
    }
    return;
  }
  // nesev-desktop://restart-update: "Jetzt neu starten" for an update that was postponed
  if url.host_str() == Some("restart-update") {
    if shell.updates_enabled {
      crate::updater::restart_with_pending(app);
    }
    return;
  }
  // nesev-desktop://reveal/<id>
  if url.host_str() == Some("reveal") {
    let id = url.path().trim_start_matches('/').parse::<u64>().ok();
    let path = id.and_then(|id| shell.downloads.done.lock().unwrap().get(&id).cloned());
    if let Some(path) = path {
      shell.log.shell(&format!("reveal {}", path.display()));
      if let Err(err) = app.opener().reveal_item_in_dir(&path) {
        shell.log.shell(&format!("cannot reveal {}: {err}", path.display()));
      }
    }
  }
}

fn on_download(shell: &Arc<Shell>, webview: tauri::Webview, event: DownloadEvent<'_>) -> bool {
  match event {
    DownloadEvent::Requested { url, destination } => {
      // WebKit's default: ~/Downloads/<suggested name>, numbered on collision (wry)
      #[cfg(debug_assertions)]
      crate::testhook::redirect_download(destination);
      shell.log.shell(&format!("download {url} → {}", destination.display()));
      if let Err(err) = check_writable(destination) {
        // e.g. started from a terminal without Downloads access: macOS (TCC) judges the terminal, and WebKit's
        // network process would fail with an unhelpful sandbox error
        shell.log.shell(&format!(
          "download refused, cannot write to {}: {err}",
          destination.display()
        ));
        *shell
          .downloads
          .refused
          .lock()
          .unwrap()
          .entry(url.to_string())
          .or_default() += 1;
        let _ = webview.eval(notice_script(
          "nesev darf nicht in „Downloads“ speichern. Erlaube den Zugriff unter Systemeinstellungen → Datenschutz & \
           Sicherheit → Dateien und Ordner.",
          None,
          20_000,
        ));
        return false;
      }
      shell
        .downloads
        .pending
        .lock()
        .unwrap()
        .entry(url.to_string())
        .or_default()
        .push_back(destination.clone());
      true
    }
    DownloadEvent::Finished { url, path, success } => {
      {
        let mut refused = shell.downloads.refused.lock().unwrap();
        if !success && let Some(n) = refused.get_mut(url.as_str()) {
          *n -= 1;
          if *n == 0 {
            refused.remove(url.as_str());
          }
          shell.log.shell(&format!("download cancelled {url}"));
          return true;
        }
      }
      // always take this download's entry off the queue, so a later download of the same URL never gets it
      let requested = {
        let mut pending = shell.downloads.pending.lock().unwrap();
        let requested = pending.get_mut(url.as_str()).and_then(|queue| queue.pop_front());
        if pending.get(url.as_str()).is_some_and(|queue| queue.is_empty()) {
          pending.remove(url.as_str());
        }
        requested
      };
      let path = path.or(requested);
      shell.log.shell(&format!(
        "download {} {url}{}",
        if success { "finished" } else { "failed" },
        path.as_ref().map(|p| format!(" ({})", p.display())).unwrap_or_default()
      ));
      let script = match (&path, success) {
        (Some(path), true) => {
          let id = shell.downloads.next_id.fetch_add(1, Ordering::SeqCst) + 1;
          shell.downloads.done.lock().unwrap().insert(id, path.clone());
          let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
          notice_script(&format!("„{name}“ wurde in „Downloads“ gespeichert."), Some(id), 8000)
        }
        (_, true) => notice_script("Die Datei wurde in „Downloads“ gespeichert.", None, 8000),
        (_, false) => notice_script(
          "Der Download ist fehlgeschlagen. Details im Protokoll (Hilfe → Protokoll im Finder zeigen).",
          None,
          12_000,
        ),
      };
      let _ = webview.eval(script);
      true
    }
    _ => true,
  }
}

/// Whether the shell may create a file in the destination's folder: creates and removes a probe file (not the
/// destination itself, WebKit's download fails if that exists). Only permission errors count; anything else is left
/// to WebKit (which reports it as a failed download).
fn check_writable(destination: &std::path::Path) -> std::io::Result<()> {
  let Some(dir) = destination.parent() else { return Ok(()) };
  let probe = dir.join(format!(".nesev-write-test-{}", std::process::id()));
  match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
    Ok(_) => {
      let _ = std::fs::remove_file(&probe);
      Ok(())
    }
    Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => Err(err),
    Err(_) => Ok(()),
  }
}

/// A small, self-removing notice at the bottom right of the page (the web UI's toasts aren't reachable from here).
fn notice_script(text: &str, reveal_id: Option<u64>, duration_ms: u32) -> String {
  let text = serde_json::to_string(text).unwrap();
  let reveal = reveal_id.map(|id| format!("{ACTION_SCHEME}://reveal/{id}"));
  let reveal = serde_json::to_string(&reveal).unwrap();
  format!(
    r##"(() => {{
  const dark = document.documentElement.classList.contains("dark");
  let stack = document.getElementById("nesev-desktop-notices");
  if (!stack) {{
    stack = document.createElement("div");
    stack.id = "nesev-desktop-notices";
    stack.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;flex-direction:column;gap:8px;align-items:flex-end";
    document.body.append(stack);
  }}
  const box = document.createElement("div");
  box.setAttribute("role", "status");
  box.style.cssText = "max-width:380px;display:flex;gap:12px;align-items:center;padding:10px 14px;border-radius:8px;font:13px/1.4 Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.12);border:1px solid " + (dark ? "rgba(255,255,255,.12);background:#27272a;color:#f4f4f5" : "#e4e4e7;background:#fff;color:#18181b");
  const span = document.createElement("span");
  span.textContent = {text};
  box.append(span);
  const reveal = {reveal};
  if (reveal) {{
    const a = document.createElement("a");
    a.href = reveal;
    a.textContent = "Im Finder zeigen";
    a.style.cssText = "flex:none;font-weight:500;color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer";
    box.append(a);
  }}
  stack.append(box);
  setTimeout(() => box.remove(), {duration_ms});
}})();"##
  )
}

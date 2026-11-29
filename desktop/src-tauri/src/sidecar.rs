//! The nesev server as a child process (`nesev desktop`).
//!
//! Protocol (src/cli, `nesev desktop`): the child picks a free port on 127.0.0.1 and prints one line
//! `NESEV_READY {"url":…,"pid":…,"attached":bool,"setup":bool}` when it serves, or `NESEV_ERROR {"message":…}`
//! and exits 1. `attached: true` means another nesev already serves that data dir: the child exits 0 by itself and
//! the shell just shows that URL (and must not stop the other instance). The child stops on stdin EOF or SIGTERM.
//! Every other output line goes to the log.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::Url;

use crate::log::Log;

/// After stdin EOF the child gets EOF_GRACE to stop by itself, then SIGTERM, then SIGKILL at STOP_GRACE.
const EOF_GRACE: Duration = Duration::from_millis(2000);
const STOP_GRACE: Duration = Duration::from_secs(5);
const STDERR_TAIL: usize = 20;
/// How often an attached instance (another nesev serving the data dir) is checked, and how many failed HTTP checks in
/// a row count as gone: few without a PID; many while its PID still exists (it may just be busy, e.g. a long restore,
/// and two servers must not share a data dir; after that long the PID may also belong to another process by now).
const WATCH_INTERVAL: Duration = Duration::from_secs(3);
const WATCH_HTTP_FAILURES: u32 = 2;
const WATCH_HTTP_FAILURES_PID_ALIVE: u32 = 20;

#[derive(Debug, Clone, Deserialize)]
pub struct Ready {
  pub url: String,
  #[serde(default)]
  pub pid: Option<u32>,
  #[serde(default)]
  pub attached: bool,
  #[serde(default)]
  pub setup: bool,
}

#[derive(Debug, Deserialize)]
struct Failure {
  message: String,
}

/// What the shell shows; `Events` maps it onto the main window.
pub enum Event {
  Ready(Url),
  /// the shell starts its own server again (back to the loading page)
  Starting,
  Failed {
    title: String,
    message: String,
  },
}

pub trait Events: Send + Sync + 'static {
  fn sidecar_event(&self, event: Event);
}

struct Running {
  child: Arc<Mutex<Child>>,
  stdin: Option<ChildStdin>,
  pid: u32,
}

#[derive(Default)]
struct State {
  /// bumped on every start/stop; output and exits of older children are ignored
  generation: u64,
  running: Option<Running>,
  ready: Option<Ready>,
  error: Option<String>,
  stderr_tail: VecDeque<String>,
}

/// Checked before every start: Ok(extra arguments for `nesev desktop`) or Err(title, message) for the error page.
pub type Preflight = Box<dyn Fn() -> Result<Vec<String>, (String, String)> + Send + Sync>;

pub struct Sidecar {
  program: PathBuf,
  cwd: PathBuf,
  preflight: Preflight,
  log: Arc<Log>,
  events: Arc<dyn Events>,
  state: Mutex<State>,
  /// origin the webviews may navigate to (the server's URL); None while (re)starting
  server: RwLock<Option<Url>>,
  quitting: AtomicBool,
}

impl Sidecar {
  pub fn new(
    program: PathBuf,
    cwd: PathBuf,
    preflight: Preflight,
    log: Arc<Log>,
    events: Arc<dyn Events>,
  ) -> Arc<Sidecar> {
    Arc::new(Sidecar {
      program,
      cwd,
      preflight,
      log,
      events,
      state: Mutex::new(State::default()),
      server: RwLock::new(None),
      quitting: AtomicBool::new(false),
    })
  }

  pub fn server_url(&self) -> Option<Url> {
    self.server.read().ok().and_then(|s| s.clone())
  }

  pub fn start(self: &Arc<Self>) {
    if self.quitting.load(Ordering::SeqCst) {
      return;
    }
    let mut state = self.state.lock().unwrap();
    state.generation += 1;
    let generation = state.generation;
    state.ready = None;
    state.error = None;
    state.stderr_tail.clear();
    *self.server.write().unwrap() = None;

    let args = match (self.preflight)() {
      Ok(args) => args,
      Err((title, message)) => {
        self.log.shell(&format!("not starting the server: {message}"));
        drop(state);
        self.events.sidecar_event(Event::Failed { title, message });
        return;
      }
    };
    let mut cmd = Command::new(&self.program);
    cmd
      .arg("desktop")
      .args(&args)
      .current_dir(&self.cwd)
      .env("PATH", gui_path())
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
      Ok(child) => child,
      Err(err) => {
        self
          .log
          .shell(&format!("cannot start {}: {err}", self.program.display()));
        drop(state);
        self.events.sidecar_event(Event::Failed {
          title: "nesev konnte nicht gestartet werden".into(),
          message: format!("Der nesev-Server ließ sich nicht starten: {err}"),
        });
        return;
      }
    };
    let pid = child.id();
    self.log.shell(&format!(
      "started {} desktop (pid {pid}, generation {generation})",
      self.program.display()
    ));

    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let stdin = child.stdin.take();
    let child = Arc::new(Mutex::new(child));
    state.running = Some(Running {
      child: child.clone(),
      stdin,
      pid,
    });
    drop(state);

    let (stdout_done_tx, stdout_done_rx) = mpsc::channel::<()>();
    let this = self.clone();
    thread::spawn(move || {
      for_each_line(stdout, |line| this.on_stdout(generation, line));
      let _ = stdout_done_tx.send(());
    });
    let this = self.clone();
    thread::spawn(move || for_each_line(stderr, |line| this.on_stderr(generation, line)));
    let this = self.clone();
    thread::spawn(move || {
      let status = wait_polling(&child);
      // let the stdout reader handle a last NESEV_ERROR line first (bounded: a grandchild may hold the pipe open)
      let _ = stdout_done_rx.recv_timeout(Duration::from_secs(1));
      this.on_exit(generation, status);
    });
  }

  /// Stops the current child (if any) and starts a new one. Blocking: call off the main thread.
  pub fn restart(self: &Arc<Self>) {
    self.log.shell("restart requested");
    self.stop_current();
    self.start();
  }

  /// On app exit: stop the child we started (never an attached instance). Blocking, at most ~STOP_GRACE.
  pub fn shutdown(&self) {
    if self.quitting.swap(true, Ordering::SeqCst) {
      return;
    }
    self.log.shell("app quits");
    self.stop_current();
  }

  fn stop_current(&self) {
    let running = {
      let mut state = self.state.lock().unwrap();
      state.generation += 1; // the waiter of the old child must not report its exit as a crash
      state.running.take()
    };
    *self.server.write().unwrap() = None;
    if let Some(running) = running {
      stop(running, &self.log);
    }
  }

  fn on_stdout(&self, generation: u64, line: &str) {
    self.log.line("server", line);
    if let Some(json) = line.strip_prefix("NESEV_READY ") {
      match serde_json::from_str::<Ready>(json) {
        Ok(ready) => self.on_ready(generation, ready),
        Err(err) => self.log.shell(&format!("cannot parse NESEV_READY: {err}")),
      }
    } else if let Some(json) = line.strip_prefix("NESEV_ERROR ") {
      let message = serde_json::from_str::<Failure>(json)
        .map(|f| f.message)
        .unwrap_or_else(|_| json.to_string());
      let mut state = self.state.lock().unwrap();
      if state.generation == generation {
        state.error = Some(message);
      }
    }
  }

  fn on_stderr(&self, generation: u64, line: &str) {
    self.log.line("server!", line);
    let mut state = self.state.lock().unwrap();
    if state.generation == generation && !line.trim().is_empty() {
      if state.stderr_tail.len() == STDERR_TAIL {
        state.stderr_tail.pop_front();
      }
      state.stderr_tail.push_back(line.to_string());
    }
  }

  fn on_ready(&self, generation: u64, ready: Ready) {
    let url = match Url::parse(&ready.url) {
      Ok(url) if matches!(url.scheme(), "http" | "https") => url,
      _ => {
        self
          .log
          .shell(&format!("NESEV_READY with an unusable url: {}", ready.url));
        return;
      }
    };
    {
      let mut state = self.state.lock().unwrap();
      if state.generation != generation {
        return;
      }
      self.log.shell(&format!(
        "ready: {url} (pid {:?}, attached {}, setup {})",
        ready.pid, ready.attached, ready.setup
      ));
      state.ready = Some(ready);
    }
    *self.server.write().unwrap() = Some(url.clone());
    self.events.sidecar_event(Event::Ready(url));
  }

  fn on_exit(self: &Arc<Self>, generation: u64, status: ExitStatus) {
    let (ready, error, tail) = {
      let mut state = self.state.lock().unwrap();
      if state.generation != generation {
        self
          .log
          .shell(&format!("previous server exited ({})", describe(&status)));
        return;
      }
      state.running = None;
      (
        state.ready.clone(),
        state.error.take(),
        state.stderr_tail.iter().last().cloned(),
      )
    };
    self.log.shell(&format!("server exited ({})", describe(&status)));
    if self.quitting.load(Ordering::SeqCst) {
      return;
    }
    let failure = match (&ready, error) {
      // the other instance serves; this child's job is done
      (Some(r), _) if r.attached => {
        if !status.success() {
          self.log.shell("attached, but the child exited with an error (ignored)");
        }
        self.watch_attached(generation, r.clone());
        return;
      }
      (_, Some(message)) => Event::Failed {
        title: "nesev konnte nicht gestartet werden".into(),
        message,
      },
      (Some(_), None) => {
        *self.server.write().unwrap() = None;
        Event::Failed {
          title: "nesev wurde unerwartet beendet".into(),
          message: format!("Der nesev-Server läuft nicht mehr ({}).", describe_de(&status)),
        }
      }
      (None, None) => Event::Failed {
        title: "nesev konnte nicht gestartet werden".into(),
        message: match tail {
          Some(line) => format!(
            "Der nesev-Server hat sich beim Start beendet ({}):\n{line}",
            describe_de(&status)
          ),
          None => format!(
            "Der nesev-Server hat sich beim Start beendet ({}).",
            describe_de(&status)
          ),
        },
      },
    };
    self.events.sidecar_event(failure);
  }
}

impl Sidecar {
  /// The app shows another nesev's server (attached). When that one stops, the data dir is free again: start the
  /// app's own server (its usual error page if that fails; the new server checks <data dir>/server.json itself and
  /// attaches again if the other one still answers). Gone = its PID no longer exists (kill 0 → ESRCH), or failed
  /// `GET /api/setup/status` in a row (WATCH_HTTP_FAILURES, or WATCH_HTTP_FAILURES_PID_ALIVE while the PID exists).
  /// The other process is only ever probed, never signalled.
  fn watch_attached(self: &Arc<Self>, generation: u64, ready: Ready) {
    let Ok(url) = Url::parse(&ready.url) else { return };
    let this = self.clone();
    thread::spawn(move || {
      let mut http_failures = 0;
      loop {
        thread::sleep(WATCH_INTERVAL);
        if this.quitting.load(Ordering::SeqCst) || this.state.lock().unwrap().generation != generation {
          return;
        }
        let pid_alive = ready.pid.map(pid_exists);
        if pid_alive == Some(false) {
          break;
        }
        if answers_http(&url) {
          http_failures = 0;
          continue;
        }
        http_failures += 1;
        if http_failures == 1 {
          this.log.shell(&format!("attached server {url} does not answer"));
        }
        let limit = if pid_alive == Some(true) {
          WATCH_HTTP_FAILURES_PID_ALIVE
        } else {
          WATCH_HTTP_FAILURES
        };
        if http_failures >= limit {
          break;
        }
      }
      if this.quitting.load(Ordering::SeqCst) || this.state.lock().unwrap().generation != generation {
        return;
      }
      this.log.shell(&format!(
        "attached server {url} (pid {:?}) is gone: starting the app's own server",
        ready.pid
      ));
      this.events.sidecar_event(Event::Starting);
      this.start();
    });
  }
}

/// kill(pid, 0): signal 0 only checks existence and permission, nothing is sent.
fn pid_exists(pid: u32) -> bool {
  let Ok(pid) = libc::pid_t::try_from(pid) else {
    return false;
  };
  if pid <= 0 {
    return false;
  }
  let r = unsafe { libc::kill(pid, 0) };
  r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// A plain HTTP/1.0 GET of /api/setup/status (served by nesev in every mode) with short timeouts; any 2xx-4xx status
/// line counts as alive.
fn answers_http(url: &Url) -> bool {
  use std::io::Write;
  use std::net::{TcpStream, ToSocketAddrs};
  let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
    return false;
  };
  let Some(addr) = (host, port).to_socket_addrs().ok().and_then(|mut a| a.next()) else {
    return false;
  };
  let timeout = Duration::from_secs(2);
  let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
    return false;
  };
  let _ = stream.set_read_timeout(Some(timeout));
  let _ = stream.set_write_timeout(Some(timeout));
  let request = format!("GET /api/setup/status HTTP/1.0\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
  if stream.write_all(request.as_bytes()).is_err() {
    return false;
  }
  let mut status = [0u8; 12];
  let mut read = 0;
  while read < status.len() {
    match stream.read(&mut status[read..]) {
      Ok(0) | Err(_) => break,
      Ok(n) => read += n,
    }
  }
  let line = String::from_utf8_lossy(&status[..read]);
  line.starts_with("HTTP/") && line.get(9..10).is_some_and(|d| matches!(d, "2" | "3" | "4"))
}

/// stdin EOF, SIGTERM after EOF_GRACE, SIGKILL after STOP_GRACE – always only this child's PID.
fn stop(mut running: Running, log: &Log) {
  drop(running.stdin.take());
  let start = Instant::now();
  let mut termed = false;
  loop {
    {
      let mut child = running.child.lock().unwrap();
      match child.try_wait() {
        Ok(Some(status)) => {
          log.shell(&format!("server pid {} stopped ({})", running.pid, describe(&status)));
          return;
        }
        Ok(None) if start.elapsed() >= STOP_GRACE => {
          log.shell(&format!(
            "server pid {} did not stop within {}s, killing it",
            running.pid,
            STOP_GRACE.as_secs()
          ));
          let _ = child.kill();
          let _ = child.wait();
          return;
        }
        Ok(None) if !termed && start.elapsed() >= EOF_GRACE => {
          // still running and not reaped (we hold the lock), so the PID is still this child's
          unsafe { libc::kill(running.pid as libc::pid_t, libc::SIGTERM) };
          termed = true;
        }
        Ok(None) => {}
        Err(err) => {
          log.shell(&format!("cannot wait for server pid {}: {err}", running.pid));
          return;
        }
      }
    }
    thread::sleep(Duration::from_millis(50));
  }
}

/// Polls instead of a blocking wait so `stop` can signal the child under the same lock (no PID reuse race).
fn wait_polling(child: &Mutex<Child>) -> ExitStatus {
  loop {
    {
      let mut child = child.lock().unwrap();
      match child.try_wait() {
        Ok(Some(status)) => return status,
        Ok(None) => {}
        Err(_) => {
          if let Ok(status) = child.wait() {
            return status;
          }
        }
      }
    }
    thread::sleep(Duration::from_millis(100));
  }
}

fn for_each_line(stream: impl Read, mut f: impl FnMut(&str)) {
  let mut reader = BufReader::new(stream);
  let mut buf = Vec::new();
  loop {
    buf.clear();
    match reader.read_until(b'\n', &mut buf) {
      Ok(0) | Err(_) => return,
      Ok(_) => f(String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n'])),
    }
  }
}

/// GUI apps start with PATH=/usr/bin:/bin:/usr/sbin:/sbin; nesev looks up llama-server (Homebrew) on PATH.
fn gui_path() -> String {
  let current = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
  let mut parts: Vec<&str> = current.split(':').filter(|p| !p.is_empty()).collect();
  for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
    if !parts.contains(&extra) {
      parts.push(extra);
    }
  }
  parts.join(":")
}

fn describe(status: &ExitStatus) -> String {
  use std::os::unix::process::ExitStatusExt;
  match (status.code(), status.signal()) {
    (Some(code), _) => format!("exit code {code}"),
    (None, Some(sig)) => format!("signal {sig}"),
    _ => "unknown status".into(),
  }
}

fn describe_de(status: &ExitStatus) -> String {
  use std::os::unix::process::ExitStatusExt;
  match (status.code(), status.signal()) {
    (Some(code), _) => format!("Exit-Code {code}"),
    (None, Some(sig)) => format!("beendet durch Signal {sig}"),
    _ => "unbekannter Status".into(),
  }
}

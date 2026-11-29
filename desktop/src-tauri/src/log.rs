//! The shell's log file: `~/Library/Logs/app.nesev.desktop/nesev.log`. Every stdout/stderr line of the nesev
//! server plus the shell's own events, each with a UTC timestamp. Rotated once to `nesev.log.1` at 5 MB on start.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

const MAX_BYTES: u64 = 5 * 1024 * 1024;

pub struct Log {
  path: PathBuf,
  file: Mutex<Option<File>>,
}

impl Log {
  pub fn open(dir: &Path) -> Log {
    let path = dir.join("nesev.log");
    let _ = fs::create_dir_all(dir);
    if fs::metadata(&path).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
      let _ = fs::rename(&path, dir.join("nesev.log.1"));
    }
    let file = OpenOptions::new().create(true).append(true).open(&path).ok();
    if file.is_none() {
      eprintln!("nesev: cannot write the log file {}", path.display());
    }
    Log {
      path,
      file: Mutex::new(file),
    }
  }

  pub fn path(&self) -> &Path {
    &self.path
  }

  /// One line; `source` is `shell`, `server` (stdout) or `server!` (stderr).
  pub fn line(&self, source: &str, text: &str) {
    let ts = humantime::format_rfc3339_millis(SystemTime::now());
    let line = format!("{ts} [{source}] {}\n", text.trim_end());
    if cfg!(debug_assertions) {
      eprint!("{line}");
    }
    if let Ok(mut guard) = self.file.lock()
      && let Some(file) = guard.as_mut()
    {
      let _ = file.write_all(line.as_bytes());
    }
  }

  pub fn shell(&self, text: &str) {
    self.line("shell", text);
  }
}

//! A minimal HTTP/1.0 GET for nesev's own servers on 127.0.0.1 (no TLS, no redirects), with short timeouts.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use tauri::Url;

/// (status code, body) of `GET <path>` on the origin of `url`; None when it can't connect or the answer isn't HTTP.
pub fn get(url: &Url, path: &str, timeout: Duration, max_body: usize) -> Option<(u16, String)> {
  let host = url.host_str()?;
  let port = url.port_or_known_default()?;
  if url.scheme() != "http" {
    return None;
  }
  let addr = (host, port).to_socket_addrs().ok()?.next()?;
  let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
  stream.set_read_timeout(Some(timeout)).ok()?;
  stream.set_write_timeout(Some(timeout)).ok()?;
  let request =
    format!("GET {path} HTTP/1.0\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n");
  stream.write_all(request.as_bytes()).ok()?;
  let mut response = Vec::new();
  let mut buf = [0u8; 8192];
  loop {
    match stream.read(&mut buf) {
      Ok(0) => break,
      Ok(n) => {
        response.extend_from_slice(&buf[..n]);
        if response.len() > max_body + 16 * 1024 {
          return None;
        }
      }
      // a slow body: whatever arrived (the status line is enough for liveness checks)
      Err(_) if !response.is_empty() => break,
      Err(_) => return None,
    }
  }
  let text = String::from_utf8_lossy(&response);
  let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
  let status_line = head.lines().next()?;
  if !status_line.starts_with("HTTP/") {
    return None;
  }
  let code = status_line.split_whitespace().nth(1)?.parse().ok()?;
  Some((code, body.to_string()))
}

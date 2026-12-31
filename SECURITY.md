# Security

## Threat model

nesev is a local, single-user app. It has **no authentication and no user accounts by design**: whoever can reach
its HTTP port can read and change all data, download every PDF and receipt, and trigger local programs it manages
(llama-server, whisper.cpp, the OCR helper).

To keep that safe:

- The server listens on `127.0.0.1` only. `NESEV_HOST` can change that; don't set it to `0.0.0.0` or a LAN/public
  address, and don't put nesev behind a reverse proxy, tunnel or port forward that other people can reach.
- The MCP server speaks over stdio only and opens no port.
- Local AI (llama-server) is started by nesev on `127.0.0.1` with a random API key per start.
- Your data lives in the data folder chosen on first start (or `NESEV_DATA_DIR`). Protect it like any other
  financial records: disk encryption, backups, file permissions.

- Against browser pages (DNS rebinding, CSRF-style requests to `localhost`) every request must carry a loopback
  `Host` (`localhost`, `127.0.0.1`, `[::1]`, any port), and writes with a foreign `Origin` or
  `Sec-Fetch-Site: cross-site` are refused (403). Extra hostnames go into `NESEV_ALLOWED_HOSTS` (comma-separated);
  a specific `NESEV_HOST` address is allowed automatically.

- Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and same-origin framing
  only; HTML pages (the built SPA) get a Content Security Policy (scripts only from nesev itself, no plugins, no
  foreign frames or form targets). Files from the data folder (logos, receipts) are served with nosniff, and SVG/XML/HTML
  files and mails additionally in a CSP sandbox, so an uploaded file can't run script in nesev's origin.
- Logo uploads are typed by their content, not the browser's MIME type. SVG logos must be plain vector graphics:
  scripts, event handlers, `javascript:` links, HTML content and references to outside files are refused.
- Imported files (bank statements, e-invoices, receipts) are untrusted input: upload sizes are capped before
  parsing, embedded PDF files are inflated with a size cap, and CSV exports neutralize cell values that a
  spreadsheet would run as a formula (`=`, `+`, `-`, `@` at the start get a leading `'`).
- **Receipts by e-mail** are off until you set them up. nesev then connects to your IMAP server, only with TLS on port
  993 and a valid certificate. It only reads the mailbox (`EXAMINE`, `BODY.PEEK`): nothing is marked as read, moved or
  deleted.
  - Use an app password if your provider offers one, not your main password. nesev keeps it in the password store of
    your system (macOS: keychain), never in the database, backups, logs or API answers, and sends a saved password only
    to the server it was saved for. Other programs running under your user account may still be able to get at it: on
    macOS, nesev reads it with `/usr/bin/security`, and so can they.
  - Whoever can mail you can put files into the Belege-Eingang, if the mail ends up in the folder nesev reads. Files are
    checked by content and limited in size and number; nothing is analysed or booked without you. Look at a receipt
    before you turn it into an expense or pay it.
  - The backup ZIP contains the stored mail copies. Its database, like the daily snapshots, holds the server, user name,
    folder, the list of mails to check (also those you are done with), and sender and subject of these and the stored
    mails, but not the password.
  - Stored mails are shown as plain text or in a sandboxed frame with its own Content Security Policy: no scripts, no
    requests (images from the internet stay off), no links. The `.eml` download is the unchanged original.
- The in-app assistant is a small local model that reads untrusted text (receipts, client data). It can't do anything
  the API can't, and every tool that changes existing records (finalize, payments, bank matching, record and draft
  updates) runs only after a click on a confirmation card that names the change. It has no access to local files.
  The MCP server for desktop clients may attach a receipt from a local path, but only files inside your home folder
  that are a PDF/JPG/PNG/WebP by content. Links to other sites in assistant answers show their target domain.

Other software running on your machine (including other local web apps on `localhost`) is the main remaining risk.
Reports in that area are especially welcome.

## Supported versions

Only the latest release gets security fixes (starting with v0.1.0). There are no release branches; fixes land on
`main` and ship in the next release.

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them privately via GitHub private vulnerability
reporting: <https://github.com/nesevapp/nesev/security/advisories/new> (the "Report a vulnerability" button on the
repository's Security tab). This is the only channel for security reports.

Include what you found, how to reproduce it and the impact you expect. You'll get an answer within a week. Once a fix
is available, the report can be published with credit to you, if you like.

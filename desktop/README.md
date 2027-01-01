# nesev desktop app

A thin [Tauri v2](https://v2.tauri.app) shell: it starts the nesev server (the single-file `nesev` binary from
`scripts/build-binary.ts`, bundled as a sidecar next to the app's executable) with `nesev desktop` and shows its web UI
in the system webview (WKWebView on macOS). macOS arm64 first; ad-hoc signed, not notarized, no auto-updater.

```
desktop/
  ui/index.html          the shell's own page (tauri://localhost): "nesev wird gestartet …" and the error page
  src-tauri/             Rust shell (src/), tauri.conf.json, Info.plist (microphone text), icons/ (from icon-source.svg)
    binaries/            nesev-<rust target triple>: the sidecar, written by scripts/build-desktop.ts (gitignored)
  test/fake-sidecar.ts   stand-in for `nesev desktop` with a test page (links, popups, downloads), modes for errors
```

## Build and run

Needs Rust (`brew install rustup && rustup default stable`; the build script also finds Homebrew's keg-only rustup).

```bash
bun run desktop:build                       # binary + .app + .dmg (desktop/src-tauri/target/release/bundle/)
bun run desktop:build -- --skip-binary      # reuse build/bin/<target>/nesev
bun run desktop:build -- --no-dmg           # only the .app
bun run desktop:dev                         # tauri dev: debug shell, sidecar = this checkout's server from source
```

**Data:** the app resolves its data dir like every nesev server (`NESEV_DATA_DIR` > config file > setup). Started
from Finder (or `open` without `--env`) it has no env vars, so it uses the per-user config file and runs the setup
against it (on a machine with real books that setup offers the real data folder). For experiments always pass
isolated dirs, through `open -n --env`:

```bash
open -n --env NESEV_DATA_DIR=/tmp/nesev-x/data --env NESEV_CONFIG_DIR=/tmp/nesev-x/cfg \
  --env NESEV_API_URL=http://127.0.0.1:9 --env NESEV_UPDATE_CHECK=0 \
  desktop/src-tauri/target/release/bundle/macos/nesev.app
```

`open` starts the app as its own app, so macOS asks *it* for privacy permissions (Downloads, microphone). Started
directly from a terminal, macOS treats the terminal as the responsible app and applies the terminal's permissions:
without Downloads access for the terminal, downloads fail (the shell then says "nesev darf nicht in „Downloads“
speichern …"). Start the executable directly only for debugging, e.g. a debug build that also prints its log to
stderr, with the same env vars:

```bash
NESEV_DATA_DIR=/tmp/nesev-x/data NESEV_CONFIG_DIR=/tmp/nesev-x/cfg NESEV_API_URL=http://127.0.0.1:9 NESEV_UPDATE_CHECK=0 \
  NESEV_DESKTOP_SIDECAR=build/bin/darwin-arm64/nesev desktop/src-tauri/target/debug/nesev-desktop
```

`NESEV_DESKTOP_SIDECAR=<file>` runs another executable as the sidecar (e.g. `desktop/test/fake-sidecar.sh`, or
`build/bin/darwin-arm64/nesev` with a debug build).

## Test version

`bun run desktop:build -- --test --install` builds **nesev Test.app** and copies it to `/Applications/nesev Test.app`
(only that path is replaced; the regular app is never installed by this script). It can be opened from Finder
without any risk to real books:

- own identity: productName "nesev Test", identifier `app.nesev.desktop.test` (own single-instance lock, window
  state, log `~/Library/Logs/app.nesev.desktop.test/nesev.log`, app data), icon with an orange "TEST" badge, window
  and menu titles "nesev Test"
- fixed environment through `LSEnvironment` in its Info.plist (paths expanded at build time):
  `NESEV_DATA_DIR=~/Library/Application Support/nesev Test/data`, `NESEV_CONFIG_DIR=…/nesev Test/cfg`,
  `NESEV_API_URL=http://127.0.0.1:9`, `NESEV_UPDATE_CHECK=0`, `NESEV_DESKTOP_PORT=3996` (the shell passes it as
  `nesev desktop --port 3996`, so 3997 stays free for the regular app; if 3996 is taken the error page says so)
- demo data (`scripts/demo-seed.ts`) is seeded into that data folder when it's empty; existing data is left alone
  (to start over, delete `~/Library/Application Support/nesev Test`)
- safety net: a build with a `.test` identifier refuses to start the server without `NESEV_DATA_DIR` and
  `NESEV_CONFIG_DIR` (e.g. if LaunchServices ignored LSEnvironment, or the executable is started directly) and shows
  an error page instead of running the setup against the per-user config
- the build is a config overlay (`tauri build --config target/test-build/tauri.test.conf.json`, generated with the
  plist); the regular build is unchanged. After `--install` the script runs `lsregister -f` on the installed copy,
  since LaunchServices caches Info.plist (and with it LSEnvironment). No DMG for the test build.

## Updates

In-app updates with tauri-plugin-updater (`src/updater.rs`), not in the test build.

- **Endpoint** (tauri.conf.json `plugins.updater`): `https://github.com/nesevapp/nesev/releases/latest/download/latest.json`
  (only published releases are "latest"), minisign public key in `pubkey`. Tauri's static format:
  ```json
  { "version": "0.1.5", "notes": "…", "pub_date": "2026-12-01T10:00:00Z",
    "platforms": {
      "darwin-aarch64": { "url": "https://github.com/nesevapp/nesev/releases/download/v0.1.5/nesev_aarch64.app.tar.gz",
                          "signature": "<content of nesev_aarch64.app.tar.gz.sig>" },
      "darwin-x86_64":  { "url": "…/v0.1.5/nesev_x64.app.tar.gz", "signature": "<content of its .sig>" } } }
  ```
  `version` without "v"; `signature` is the .sig file's content (base64 text) as is; `notes` show (shortened) in the
  dialog.
- **Artifacts**: `bundle.createUpdaterArtifacts: true`; `tauri build` writes `bundle/macos/nesev.app.tar.gz` and
  `nesev.app.tar.gz.sig` when `TAURI_SIGNING_PRIVATE_KEY` (key content or path) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  are set. CI renames them per architecture (`nesev_aarch64.app.tar.gz` + `.sig`, `nesev_x64.app.tar.gz` + `.sig`).
  Without the key `scripts/build-desktop.ts` turns them off with a warning (local builds keep working).
- **When**: the shell never asks GitHub itself. A minute after start and every 4 hours it asks its server
  (`GET /api/update`: daily cache, the "Nach Updates suchen" setting, NESEV_UPDATE_CHECK=0); only if that says `newer`
  the updater reads latest.json. Found → sheet "nesev <ver> ist verfügbar." with the notes, "Jetzt aktualisieren" /
  "Später" ("Später" = not again for that version until the next start). App menu → "Nach Updates suchen …" checks at
  once (also with the setting off) and says "nesev ist aktuell (<ver>)." or the error. The web UI's "Jetzt
  aktualisieren" (update hint and Einstellungen → Updates, shown only inside the app: the shell sets
  `window.__NESEV_DESKTOP__ = { update: true }` by an initialization script, no IPC) links to `nesev-desktop://update`,
  which the shell intercepts and installs directly.
- **Install**: unsaved-changes question, download with a progress notice in the page (signature checked; latest.json
  has 30 s, the download up to 2 h), then the question again for edits made meanwhile: "Abbrechen" keeps the
  downloaded update ("… wird beim Beenden installiert", "Jetzt neu starten" in the notice and in the menu) and installs
  it on the next ⌘Q/closing of the main window instead. Then the server is stopped the normal way, the bundle swapped
  in place (page covered, ⌘Q and closing refused, a Dock quit or logout waits for the swap) and `app.restart()` (same
  env, same data dir). The folder holding the .app must be writable (probe file), else "Update nicht möglich" with a
  hint to update by hand. Download, signature or install errors: a sheet, the app keeps running (its server is started
  again with the loading page if it was already stopped). Sheets that end without a button count as Abbrechen/Später
  (never as Verwerfen or install). Release notes are shown as plain text (Markdown stripped).
- **Testing** (debug bundles only honour the overrides; never on /Applications/nesev.app):
  ```bash
  export TAURI_SIGNING_PRIVATE_KEY=~/.tauri/nesev-updater.key TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat ~/.tauri/nesev-updater.key.password)"
  bun run desktop:build -- --updater-test 0.1.5-test   # B: keep target/debug/bundle/macos/nesev.app.tar.gz + .sig
  bun run desktop:build -- --updater-test 0.1.4        # A: copy target/debug/bundle/macos/nesev.app to /private/tmp/…
  ```
  `--updater-test` builds a debug bundle with identifier `app.nesev.desktop.updtest` (own lock, app data, log) that
  allows http endpoints. Serve a latest.json for B locally and start A's executable from a path without symlinks
  (Tauri refuses `/tmp/…`, use `/private/tmp/…`) with isolated `NESEV_*` dirs, `NESEV_DESKTOP_PORT`,
  `NESEV_UPDATER_ENDPOINT=http://127.0.0.1:<port>/latest.json` and optionally `NESEV_UPDATER_STATUS_URL` (instead of
  the server's /api/update), `NESEV_UPDATER_FIRST_CHECK_SECS`, `NESEV_UPDATER_CHECK_EVERY_SECS`; with the test hook
  (`NESEV_DESKTOP_TEST_DIR`) add `NESEV_DESKTOP_SINGLE_INSTANCE=1` to test the relaunch with the single-instance lock.

## How it works

- **Sidecar** (`src/sidecar.rs`): spawns `nesev desktop` with stdin/stdout/stderr piped, cwd = the app's data dir
  (`~/Library/Application Support/app.nesev.desktop`, only window state and zoom live there), the full environment
  and PATH extended by `/opt/homebrew/bin:/usr/local/bin` (GUI apps get a minimal PATH; llama-server is looked up
  there). Protocol: `NESEV_READY {"url","pid","attached","setup"}` → the main window loads the URL;
  `NESEV_ERROR {"message"}` + exit 1 → error page with "Erneut versuchen". `attached: true` (another nesev serves the
  data dir) → load that URL; the child's exit 0 is expected and that server is never stopped by the app. The shell
  watches it every 3 s (its PID via kill 0, `GET /api/setup/status`); once it's gone (PID gone, or no answer: twice
  without a PID, 60 s while the PID exists) the app starts its own server for the now free data dir. An exit after
  ready is shown as "nesev wurde unerwartet beendet" with restart.
- **Quit** (⌘Q, closing the main window, logout; the first two ask about unsaved changes, see below): stdin EOF, SIGTERM after 2 s, SIGKILL after 5 s, always only
  the child's PID. If the app itself is killed, the server sees stdin EOF and stops.
- **Log**: `~/Library/Logs/app.nesev.desktop/nesev.log` (server stdout/stderr + shell events, rotated at 5 MB);
  Hilfe → "Protokoll im Finder zeigen".
- **Webview rules** (`src/windows.rs`): navigation stays on tauri://, the server origin, about:/blob:/data:; other
  origins and mailto: open in the default browser. `target=_blank`/`window.open` to the server origin or about:blank
  (the editor opens an empty tab first and sets a PDF/blob URL later) opens a new app window sharing the opener's
  WebKit configuration; closing it leaves the app running. Downloads (Content-Disposition: attachment, `<a download>`)
  go to ~/Downloads (numbered on collision) with a small notice in the page ("Im Finder zeigen"). Before handing the
  destination to WebKit the shell creates and removes a probe file in that folder; on a permission error (no
  Downloads access, see above) it cancels the download and the notice points to Systemeinstellungen → Datenschutz &
  Sicherheit → Dateien und Ordner (WebKit itself would only fail with a sandbox error in the system log). The webview's native
  file-drop handler is off so HTML drag & drop (receipts) works.
- **Unsaved changes** (`src/guard.rs`): WKWebView shows no beforeunload prompt, so before Neu laden (⌘R), closing
  the main window (⌘W, close button) and nesev beenden (⌘Q, app menu) the shell asks the page: it dispatches a
  cancelable synthetic `beforeunload` (twice, TanStack ignores the first one after an external link click) and reads
  `defaultPrevented`, which the router's blockers (`enableBeforeUnload`, UnsavedChangesGuard) set while a form is
  dirty. Dirty → native sheet "Ungespeicherte Änderungen verwerfen?" (Verwerfen / Abbrechen); no answer within 1 s
  (hung page) or the shell's own page → proceed. Not covered: Beenden from the Dock menu, logout/shutdown and the
  webview context menu's reload (they bypass the shell's menu).
- **IPC**: only the shell's own page can call its two commands (`restart`, `open_log`); the nesev web UI on 127.0.0.1
  is a remote origin without any capability (tested: every invoke is rejected). The opener plugin's click
  interceptor is disabled for the same reason (it would route `target=_blank` through IPC).
- **Menu**: nesev (Über, Nach Updates suchen …, Dienste, Ausblenden, Beenden), Ablage (Im Browser öffnen ⇧⌘O, Fenster schließen),
  Bearbeiten (needed for ⌘C/⌘V/⌘Z/⌘A in WKWebView), Darstellung (Neu laden ⌘R, Zoom ⌘0/⌘+/⌘-, remembered for the
  main window; Vollbild), Fenster, Hilfe. Single instance (a second launch focuses the window); the main window's
  size and position are remembered.

## Testing without UI automation

Debug builds have a test hook (`src/testhook.rs`, not in release builds): with `NESEV_DESKTOP_TEST_DIR=<dir>` the
shell evaluates `<label>.<n>.js` files in that window, performs real (trusted) clicks from `click.<n>` files
(`main <css selector>`), runs menu items (`menu.<n>.<id>`), answers the unsaved-changes sheet (`dialog.<n>` with the
button title; `state.json` lists the open sheet's buttons), `probe`s JS values into the log, quits
(`quit`/`terminate`/`close`), saves downloads to `<dir>/downloads/` (a file `fail-next-download` makes the next one
fail; `chmod 500` on that folder tests the permission refusal) and writes `state.json` (windows, URLs, zoom). Test
runs skip the single-instance check, so they work while the app is open elsewhere (use other data/config dirs).
With `desktop/test/fake-sidecar.sh` as sidecar (`FAKE_SIDECAR_MODE`=ok|error|silent-exit|attach|crash|stubborn|slow)
this covers links, popups, downloads, errors, crash, attach and the kill fallback.

## On another Mac

The app is ad-hoc signed and not notarized. A copy downloaded from the internet is quarantined and Gatekeeper refuses
it ("kann nicht geöffnet werden"): open it once via System Settings → Datenschutz & Sicherheit → "Dennoch öffnen", or
remove the quarantine flag (`xattr -dr com.apple.quarantine /Applications/nesev.app`). Copied over AirDrop/USB without
quarantine it starts directly. macOS asks once for access to "Downloads" (and the microphone for voice input); with
ad-hoc signing every new build counts as a new app for these permissions.

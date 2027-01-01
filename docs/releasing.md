# Releasing

nesev ships as a single executable per platform, built with `bun build --compile`, and as a desktop app for macOS
(Tauri, with that executable inside as its sidecar, see [desktop/README.md](../desktop/README.md)). Users install the
executable with [`install.sh`](../install.sh) and update it with `nesev update`; the app comes as a DMG and updates
itself (Tauri updater, `latest.json`). All of them download from `https://github.com/nesevapp/nesev/releases/latest/download/`,
so a release only reaches users once it is **published** (drafts and pre-releases are never "latest").

## Cutting a release

Work happens on `development`; `main` only moves with a release.

1. On `development`: update `CHANGELOG.md` and set `"version"` in `package.json` (e.g. `0.2.0`) and in
   `desktop/src-tauri/Cargo.toml` (plus its entry in `Cargo.lock`; the app bundle takes its version from
   `package.json`). Commit and push, and wait for CI.
2. Merge `development` into `main` with a pull request (`gh pr create --base main --head development`), merge it once
   CI is green, then tag the merge commit on `main` and push the tag:
   `git switch main && git pull && git tag -a v0.2.0 -m "nesev 0.2.0" && git push origin v0.2.0`.
3. The [release workflow](../.github/workflows/release.yml) runs typecheck and tests on Linux and macOS, then builds on
   macOS: the SPA, the Apple Vision OCR helper for arm64 and x86_64, and the four binaries. It smoke-tests the
   darwin-arm64 binary, then builds the desktop app for both Mac architectures (see
   [Desktop app](#desktop-app)), checks the app bundles, DMGs and `latest.json`, checks the checksums and creates a
   **draft** release. The tag has to match the `package.json` version, and the updater signing key has to be in the
   repository secrets (see [Updater signing key](#updater-signing-key)), or the workflow fails.
4. Open the draft on GitHub, edit the generated notes, and try the assets on a real machine
   (`tar -xzf nesev-darwin-arm64.tar.gz && ./nesev`; open the DMG and start the app).
5. Publish the release. From then on, `install.sh` and `nesev update` pick it up.

A tag with a suffix (`v0.2.0-rc.1`) creates a pre-release, which `install.sh`, `nesev update` and the app's updater
ignore.

### Test run without a tag

```bash
gh workflow run release.yml --ref development -f dry_run=true
gh run watch                                   # then: gh run download <run id> -n release-assets-<sha>
```

It runs everything a release does (checks, binaries, both desktop builds, all verifications) but creates no release:
the contents of `build/release/` are uploaded as the workflow artifact `release-assets-<commit>` (kept 7 days).
Without the signing secrets the test run still builds the DMGs and only skips the updater artifacts and
`latest.json`, with a warning. `dry_run=false` is only accepted on a tag ref.

## Release assets

| File | Content |
|---|---|
| `nesev-darwin-arm64.tar.gz`, `nesev-darwin-x64.tar.gz`, `nesev-linux-x64.tar.gz`, `nesev-linux-arm64.tar.gz` | `nesev` (the executable) and `LICENSE` |
| `SHA256SUMS` | SHA-256 of the archives, DMGs and app archives (`shasum -a 256 -c SHA256SUMS`) |
| `VERSION` | the version number, used by `nesev update` to check for a newer release |
| `nesev_<version>_aarch64.dmg`, `nesev_<version>_x64.dmg` | the desktop app for Apple silicon / Intel Macs, for people to download |
| `nesev_aarch64.app.tar.gz`, `nesev_x64.app.tar.gz` | the app bundle for the updater |
| `nesev_aarch64.app.tar.gz.sig`, `nesev_x64.app.tar.gz.sig` | its updater signature (minisign, made with the updater signing key) |
| `latest.json` | the updater manifest (Tauri's static format): `version`, `notes` (the version's `CHANGELOG.md` section), `pub_date`, and per platform (`darwin-aarch64`, `darwin-x86_64`) the `url` of the app archive in this release and its `signature` (the `.sig` content) |

The CLI asset names carry no version, so the `latest/download/<name>` URLs stay stable. Don't rename them: the
installer and `nesev update` (`src/cli/update.ts`) rely on them. The same goes for `latest.json` (the app's updater
asks `latest/download/latest.json`, set in `desktop/src-tauri/tauri.conf.json`) and the app archive names in it.

## Desktop app

`scripts/release-desktop.ts build` (run by the workflow after the binaries) reuses `build/bin/darwin-arm64/nesev` and
`build/bin/darwin-x64/nesev` as the sidecars (`desktop/src-tauri/binaries/nesev-<rust triple>`) and runs
`tauri build --target aarch64-apple-darwin|x86_64-apple-darwin --bundles app,dmg` for each. It copies the DMGs and the
updater archives to `build/release/` under the names above, writes `latest.json` and adds the new files to
`SHA256SUMS`. `scripts/release-desktop.ts verify` then checks:

- `codesign --verify --deep --strict` on both `nesev.app` bundles (ad-hoc signed, `signingIdentity "-"`),
- `hdiutil verify` on both DMGs,
- the version in each `Info.plist` equals `package.json` (the bundle takes it from there),
- the sidecar in the bundle for the runner's architecture (`nesev.app/Contents/MacOS/nesev`) answers `--version`,
- `latest.json` parses, has both platforms, and its URLs and signatures match the files in `build/release/`.

The CI runner needs Rust (stable, both Mac targets, cached by `Swatinem/rust-cache`). Locally, with the binaries
already built (`bun scripts/build-binary.ts --targets darwin-arm64`) and `rustup target add x86_64-apple-darwin` for
the Intel build:

```bash
bun scripts/release-desktop.ts build --arch aarch64     # without the key: no updater artifacts (warning)
bun scripts/release-desktop.ts verify --arch aarch64
```

For a one-off app from a checkout, `bun run desktop:build` (scripts/build-desktop.ts) is simpler.

## Updater signing key

The app only installs updates whose archive is signed with the updater key; the public half is
`plugins.updater.pubkey` in `desktop/src-tauri/tauri.conf.json`. The workflow signs with two repository secrets
(Settings → Secrets and variables → Actions):

| Secret | Content |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | the private key file's content (`~/.tauri/nesev-updater.key`) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password (kept next to the key) |

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/nesev-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD    # paste the password when asked
```

A release without them fails at "Updater signing key"; a test run continues without updater artifacts.

- **Back the key and its password up** (password manager or an encrypted backup, not only this Mac). If the key is
  lost, installed apps can't be updated any more: a new key needs a new `pubkey` in the app, which only a manual
  download of the new app brings.
- Never commit it, paste it into an issue or log, or print it in the workflow. If it leaks, anyone can sign updates
  that installed apps accept: generate a new pair (`bunx tauri signer generate -w ~/.tauri/nesev-updater.key`), put
  the new `pubkey` into `tauri.conf.json`, replace the secrets, and tell users to download the new app once.

## How the binary works

- `scripts/build-binary.ts` generates `build/entry-<target>.ts`. That file embeds everything nesev reads at runtime
  (`dist/web`, the SQL migrations and `meta/_journal.json`, the fonts, the Swift OCR helper source and, on macOS, the
  precompiled helper) as `import … with { type: "file" }`, then calls `src/cli/main.ts`.
- On start, `src/cli/embedded.ts` extracts these files once per build to the cache folder (macOS
  `~/Library/Caches/nesev/<version>-<id>/`, Linux `~/.cache/nesev/…`, overridable with `NESEV_CACHE_DIR`). It sets
  `NESEV_APP_ROOT` to that folder, which `src/server/lib/app-files.ts` uses as `APP_ROOT`. Missing files are restored
  on the next start, and older builds are removed.
- `process.env.NODE_ENV` is fixed to `"production"` at build time (`--define`), so the binary always serves the
  built SPA.
- The OCR helper ships precompiled as `bin/nesev-ocr-<source hash>`, so Mac users don't need the Xcode tools. Run
  from source, `lib/ocr/helper.ts` still compiles it with `swiftc` on first use.
- x64 builds use Bun's `-baseline` runtime, which also runs on CPUs without AVX2 (older Intel Macs, Rosetta).
- Size: about 100 MB on macOS and 138 MB on Linux, or 37–53 MB as tar.gz. Bun itself is about 60 MB, and the pdfme
  template designer's PDF worker and pdfium wasm in `dist/web` add about 20 MB.

## Building and testing locally

```bash
bun run build:binary                          # this machine's target → build/bin/<target>/nesev
bun scripts/build-binary.ts --all --package   # all targets + build/release/ (as in CI); --skip-web reuses dist/web
```

Try a binary without touching your real setup. Pick a free port, and use temp folders for everything:

```bash
T=$(mktemp -d)
HOME=$T NESEV_CONFIG_DIR=$T/cfg NESEV_CACHE_DIR=$T/cache NESEV_API_URL=http://127.0.0.1:9 PORT=3990 \
  build/bin/darwin-arm64/nesev start
```

To test the installer and `nesev update` against a local "release", serve `build/release/` over HTTP. Skip the
service: installing it would really load a launchd agent / systemd unit, even with a temp `HOME`.

```bash
python3 -m http.server 3991 --bind 127.0.0.1 --directory build/release &
T=$(mktemp -d)
HOME=$T NESEV_RELEASE_URL=http://127.0.0.1:3991 NESEV_SKIP_SERVICE=1 NESEV_NO_OPEN=1 NESEV_CACHE_DIR=$T/cache sh install.sh
HOME=$T NESEV_RELEASE_URL=http://127.0.0.1:3991 NESEV_CACHE_DIR=$T/cache $T/.local/bin/nesev update --force
```

The Linux binaries can be tried in Docker, e.g.
`docker run --rm -v $PWD/build/bin/linux-arm64:/opt/nesev:ro debian:bookworm-slim /opt/nesev/nesev --version`.

## Not done yet

- **Code signing / notarization (macOS)**: the binaries and the desktop app are only ad-hoc signed. That is fine with
  `install.sh`, because curl doesn't set the quarantine flag. A file downloaded in the browser is blocked by
  Gatekeeper until the user runs `xattr -d com.apple.quarantine nesev`, or, for the app from the DMG, allows it once
  under Datenschutz & Sicherheit. Fixing that needs an Apple Developer ID plus `codesign` and `notarytool` in the
  workflow.
- **Windows**: Bun can compile `bun-windows-x64`, but there is no service integration (`nesev service`), no updater
  for `.exe` and no installer, and the build has never been run on Windows. Not shipped.

// Release build of the desktop app (macOS, both architectures) for .github/workflows/release.yml, see docs/releasing.md.
//
//   bun scripts/release-desktop.ts build [--arch aarch64,x64] [--tag v0.2.0] [--require-updater]
//   bun scripts/release-desktop.ts verify [--arch aarch64,x64] [--tag v0.2.0]
//
// build: reuses build/bin/darwin-<arm64|x64>/nesev (scripts/build-binary.ts) as the sidecars
// desktop/src-tauri/binaries/nesev-<triple>, runs `tauri build --target <triple> --bundles app,dmg` per architecture
// and puts the assets into build/release/ next to the CLI archives:
//   nesev_<version>_aarch64.dmg, nesev_<version>_x64.dmg
//   nesev_aarch64.app.tar.gz(.sig), nesev_x64.app.tar.gz(.sig), latest.json   (updater; only with a signing key)
// and adds the DMGs and app archives to SHA256SUMS. The updater artifacts are signed with TAURI_SIGNING_PRIVATE_KEY
// (+ TAURI_SIGNING_PRIVATE_KEY_PASSWORD); without a key they're skipped with a warning, or the build fails with
// --require-updater (a real release). The app itself stays ad-hoc signed (tauri.conf.json).
//
// verify: codesign --verify --deep --strict on each .app, hdiutil verify on each DMG, Info.plist version =
// package.json, the sidecar in the bundle for this machine's architecture answers --version, latest.json parses and
// its URLs/signatures match the files in build/release/.
//
// Never prints the signing key.

import { spawnSync } from "node:child_process";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

const ROOT = resolve(import.meta.dir, "..");
const TAURI_DIR = join(ROOT, "desktop/src-tauri");
const TAURI_CLI = join(ROOT, "node_modules/.bin/tauri");
const RELEASE = join(ROOT, "build/release");
const REPO = "nesevapp/nesev";

/** Tauri's arch names (DMG file names, updater platforms) → Rust triple, nesev binary target, updater platform key */
export const ARCHES = {
  aarch64: { triple: "aarch64-apple-darwin", binary: "darwin-arm64", platform: "darwin-aarch64" },
  x64: { triple: "x86_64-apple-darwin", binary: "darwin-x64", platform: "darwin-x86_64" },
} as const;
export type Arch = keyof typeof ARCHES;

export const dmgName = (version: string, arch: Arch) => `nesev_${version}_${arch}.dmg`;
export const updaterName = (arch: Arch) => `nesev_${arch}.app.tar.gz`;
export const updaterUrl = (tag: string, arch: Arch) => `https://github.com/${REPO}/releases/download/${tag}/${updaterName(arch)}`;

/** The CHANGELOG section of `version` (without its heading), or null. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
  const body = lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
  return body || null;
}

export interface LatestJson {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

/** Tauri's static updater manifest. */
export function buildLatestJson(o: { version: string; tag: string; notes: string; date: Date; signatures: Partial<Record<Arch, string>> }): LatestJson {
  const platforms: LatestJson["platforms"] = {};
  for (const [arch, signature] of Object.entries(o.signatures) as [Arch, string][]) {
    platforms[ARCHES[arch].platform] = { signature: signature.trim(), url: updaterUrl(o.tag, arch) };
  }
  return { version: o.version, notes: o.notes, pub_date: o.date.toISOString(), platforms };
}

/** Problems with a latest.json against the release files (empty = fine). */
export function checkLatestJson(json: unknown, o: { version: string; tag: string; arches: Arch[]; files: Map<string, string> }): string[] {
  const problems: string[] = [];
  const j = json as Partial<LatestJson> | null;
  if (!j || typeof j !== "object") return ["latest.json is not an object"];
  if (j.version !== o.version) problems.push(`version ${j.version} ≠ ${o.version}`);
  if (typeof j.notes !== "string" || !j.notes) problems.push("notes missing");
  if (typeof j.pub_date !== "string" || Number.isNaN(Date.parse(j.pub_date))) problems.push("pub_date invalid");
  const platforms = j.platforms ?? {};
  const expected = o.arches.map((a) => ARCHES[a].platform).sort();
  if (JSON.stringify(Object.keys(platforms).sort()) !== JSON.stringify(expected)) {
    problems.push(`platforms ${Object.keys(platforms).join(",")} ≠ ${expected.join(",")}`);
  }
  for (const arch of o.arches) {
    const p = platforms[ARCHES[arch].platform];
    if (!p) continue;
    if (p.url !== updaterUrl(o.tag, arch)) problems.push(`${arch}: url ${p.url} ≠ ${updaterUrl(o.tag, arch)}`);
    const name = decodeURIComponent(new URL(p.url).pathname.split("/").at(-1) ?? "");
    if (!o.files.has(name)) problems.push(`${arch}: ${name} is not among the release files`);
    const sig = o.files.get(`${name}.sig`);
    if (sig === undefined) problems.push(`${arch}: ${name}.sig missing`);
    else if (p.signature !== sig.trim()) problems.push(`${arch}: signature ≠ ${name}.sig`);
  }
  return problems;
}

/**
 * Checks a Tauri updater signature (.sig content) of `data` against the app's pubkey (tauri.conf.json), like the
 * app's updater (minisign-verify) does: both are base64 of minisign files. The signature (line 2) is over
 * BLAKE2b-512(data) for "ED" (Tauri's default) or over the data itself for "Ed"; the global signature (line 4) is over
 * the 64 signature bytes followed by the trusted comment (line 3 after "trusted comment: "). Catches a signing secret
 * that doesn't belong to the app's public key, or a damaged .sig (installed apps would reject every update).
 */
export function verifyUpdaterSignature(data: Uint8Array, sigB64: string, pubkeyB64: string): string | null {
  const lines = (b64: string) => Buffer.from(b64.trim(), "base64").toString("utf8").split(/\r?\n/);
  const pub = Buffer.from(lines(pubkeyB64)[1] ?? "", "base64");
  const [, sigLine = "", commentLine = "", globalLine = ""] = lines(sigB64);
  const sig = Buffer.from(sigLine, "base64");
  if (pub.length !== 42 || pub.subarray(0, 2).toString() !== "Ed") return "pubkey is not a minisign Ed25519 key";
  if (sig.length !== 74) return "signature is not a minisign signature";
  const alg = sig.subarray(0, 2).toString();
  if (alg !== "ED" && alg !== "Ed") return `unknown signature algorithm ${alg}`;
  if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) return "signed with another key (key id differs from the app's pubkey)";
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") }, format: "jwk" });
  const message = alg === "ED" ? new Uint8Array(new Bun.CryptoHasher("blake2b512").update(data).digest()) : data;
  if (!verifySignature(null, message, key, sig.subarray(10))) return "signature doesn't match the file";
  const PREFIX = "trusted comment: ";
  if (!commentLine.startsWith(PREFIX)) return "trusted comment missing";
  const global = Buffer.from(globalLine, "base64");
  if (global.length !== 64) return "global signature missing";
  const signed = Buffer.concat([sig.subarray(10), Buffer.from(commentLine.slice(PREFIX.length), "utf8")]);
  return verifySignature(null, signed, key, global) ? null : "global signature doesn't match the trusted comment";
}

/** plugins.updater.pubkey from desktop/src-tauri/tauri.conf.json, if the updater is configured. */
function updaterPubkey(): string | null {
  const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf8")) as { plugins?: { updater?: { pubkey?: unknown } } };
  const key = conf.plugins?.updater?.pubkey;
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

// ---- CLI -------------------------------------------------------------------------------------------------------

function fail(message: string): never {
  console.error(`release-desktop: ${message}`);
  process.exit(1);
}

function sh(cmd: string[], o: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: o.cwd ?? ROOT, stdio: "inherit", env: { ...process.env, ...o.env } });
  if (r.status !== 0) fail(`failed: ${cmd.join(" ")}`);
}

function out(cmd: string[], env: Record<string, string> = {}): string {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0) fail(`failed: ${cmd.join(" ")}\n${r.stderr}`);
  return r.stdout.trim();
}

const bundleDir = (arch: Arch) => join(TAURI_DIR, "target", ARCHES[arch].triple, "release/bundle");
const appPath = (arch: Arch) => join(bundleDir(arch), "macos/nesev.app");

function sha256(file: string): string {
  return new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
}

/** Replaces the lines for `remove` in build/release/SHA256SUMS by fresh ones for `add`. */
function updateSums(remove: string[], add: string[]) {
  const file = join(RELEASE, "SHA256SUMS");
  const drop = new Set([...remove, ...add]);
  const keep = existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() && !drop.has(l.trim().split(/\s+\*?/).at(-1)!))
    : [];
  writeFileSync(file, `${[...keep, ...add.map((n) => `${sha256(join(RELEASE, n))}  ${n}`)].join("\n")}\n`);
}

function build(arches: Arch[], tag: string, requireUpdater: boolean) {
  if (process.platform !== "darwin") fail("the desktop app is built on macOS");
  if (!existsSync(TAURI_CLI)) fail("tauri CLI missing: bun install");
  const version = pkg.version;
  const hasKey = Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY?.trim());
  const pubkey = updaterPubkey();
  const missing = [
    hasKey ? null : "TAURI_SIGNING_PRIVATE_KEY is not set (repository secrets TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD)",
    pubkey ? null : "desktop/src-tauri/tauri.conf.json has no plugins.updater.pubkey (the app's updater isn't configured)",
  ].filter((m): m is string => m !== null);
  if (missing.length && requireUpdater) fail(`a release needs the updater artifacts: ${missing.join("; ")}. See docs/releasing.md.`);
  if (missing.length) console.warn(`release-desktop: warning: building without updater artifacts (no latest.json): ${missing.join("; ")}`);
  const key = missing.length === 0;
  mkdirSync(RELEASE, { recursive: true });
  // nothing left over from an earlier run (e.g. signed updater files next to an unsigned build)
  const ours = ["latest.json", ...arches.flatMap((a) => [dmgName(version, a), updaterName(a), `${updaterName(a)}.sig`])];
  for (const f of ours) rmSync(join(RELEASE, f), { force: true });
  updateSums(ours, []);
  const overlay = join(mkdtempSync(join(tmpdir(), "nesev-release-desktop-")), "tauri.release.conf.json");
  writeFileSync(overlay, JSON.stringify({ bundle: { createUpdaterArtifacts: Boolean(key) } }));

  const binaries = join(TAURI_DIR, "binaries");
  mkdirSync(binaries, { recursive: true });
  const added: string[] = [];
  const signatures: Partial<Record<Arch, string>> = {};
  for (const arch of arches) {
    const { triple, binary } = ARCHES[arch];
    const sidecar = join(ROOT, "build/bin", binary, "nesev");
    if (!existsSync(sidecar)) fail(`${relative(ROOT, sidecar)} missing: run scripts/build-binary.ts first`);
    const dest = join(binaries, `nesev-${triple}`);
    copyFileSync(sidecar, dest);
    chmodSync(dest, 0o755);
    rmSync(bundleDir(arch), { recursive: true, force: true });
    console.log(`\n== ${arch}: tauri build --target ${triple} (sidecar ${relative(ROOT, sidecar)})`);
    // CI=true: the DMG script skips its Finder window layout (AppleScript, needs Automation permission otherwise)
    sh([TAURI_CLI, "build", "--target", triple, "--bundles", "app,dmg", "--config", overlay], {
      cwd: join(ROOT, "desktop"),
      env: { CI: "true" },
    });
    if (!existsSync(appPath(arch))) fail(`${relative(ROOT, appPath(arch))} missing after the build`);
    const dmgs = readdirSync(join(bundleDir(arch), "dmg")).filter((f) => f.endsWith(".dmg"));
    if (dmgs.length !== 1) fail(`expected one DMG for ${arch}, found: ${dmgs.join(", ") || "none"}`);
    copyFileSync(join(bundleDir(arch), "dmg", dmgs[0]!), join(RELEASE, dmgName(version, arch)));
    added.push(dmgName(version, arch));
    if (key) {
      const tarball = join(bundleDir(arch), "macos/nesev.app.tar.gz");
      if (!existsSync(tarball) || !existsSync(`${tarball}.sig`)) fail(`updater artifacts missing for ${arch} (${relative(ROOT, tarball)})`);
      copyFileSync(tarball, join(RELEASE, updaterName(arch)));
      copyFileSync(`${tarball}.sig`, join(RELEASE, `${updaterName(arch)}.sig`));
      signatures[arch] = readFileSync(`${tarball}.sig`, "utf8");
      added.push(updaterName(arch));
    }
  }
  if (key) {
    const notes =
      changelogSection(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version) ??
      `nesev ${version}: https://github.com/${REPO}/releases/tag/${tag}`;
    const latest = buildLatestJson({ version, tag, notes, date: new Date(), signatures });
    writeFileSync(join(RELEASE, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`);
  }
  updateSums([], added);
  console.log(`\nDesktop assets in ${relative(ROOT, RELEASE)}/:`);
  for (const f of readdirSync(RELEASE).filter((f) => f.startsWith("nesev_") || f === "latest.json")) console.log(`  ${f}`);
}

function verify(arches: Arch[], tag: string) {
  const version = pkg.version;
  const problems: string[] = [];
  const check = (ok: boolean, what: string) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) problems.push(what);
  };
  const run = (cmd: string[], env: Record<string, string> = {}) =>
    spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", env: { ...process.env, ...env } });
  const hostArch: Arch = process.arch === "arm64" ? "aarch64" : "x64";

  for (const arch of arches) {
    const app = appPath(arch);
    const cs = run(["codesign", "--verify", "--deep", "--strict", "--verbose=2", app]);
    check(cs.status === 0, `${arch}: codesign --verify --deep --strict ${relative(ROOT, app)}${cs.status === 0 ? "" : `\n${cs.stderr}`}`);
    const plistVersion = out(["plutil", "-extract", "CFBundleShortVersionString", "raw", join(app, "Contents/Info.plist")]);
    check(plistVersion === version, `${arch}: Info.plist version ${plistVersion} = package.json ${version}`);
    const dmg = join(RELEASE, dmgName(version, arch));
    const hv = existsSync(dmg) ? run(["hdiutil", "verify", dmg]) : null;
    check(hv?.status === 0, `${arch}: hdiutil verify ${dmgName(version, arch)}${hv && hv.status !== 0 ? `\n${hv.stderr}` : ""}`);
    if (arch === hostArch) {
      const sidecar = join(app, "Contents/MacOS/nesev");
      const cache = mkdtempSync(join(tmpdir(), "nesev-sidecar-cache-"));
      const v = existsSync(sidecar) ? run([sidecar, "--version"], { NESEV_CACHE_DIR: cache }) : null;
      rmSync(cache, { recursive: true, force: true });
      check(v?.stdout.trim() === version, `${arch}: sidecar ${relative(app, sidecar)} --version = ${v?.stdout.trim() ?? "(missing)"}`);
    }
  }

  const latestFile = join(RELEASE, "latest.json");
  const pubkey = updaterPubkey();
  for (const arch of arches) {
    const tarball = join(RELEASE, updaterName(arch));
    if (!existsSync(tarball)) continue;
    const problem = !pubkey
      ? "no plugins.updater.pubkey in tauri.conf.json"
      : !existsSync(`${tarball}.sig`)
        ? `${updaterName(arch)}.sig missing`
        : verifyUpdaterSignature(new Uint8Array(readFileSync(tarball)), readFileSync(`${tarball}.sig`, "utf8"), pubkey);
    check(problem === null, `${arch}: ${updaterName(arch)} signature valid for the app's updater pubkey${problem ? ` (${problem})` : ""}`);
  }
  if (existsSync(latestFile)) {
    let json: unknown = null;
    try {
      json = JSON.parse(readFileSync(latestFile, "utf8"));
    } catch (err) {
      check(false, `latest.json parses (${(err as Error).message})`);
    }
    if (json) {
      const files = new Map<string, string>();
      for (const f of readdirSync(RELEASE)) files.set(f, f.endsWith(".sig") ? readFileSync(join(RELEASE, f), "utf8") : "");
      const latestProblems = checkLatestJson(json, { version, tag, arches, files });
      check(latestProblems.length === 0, `latest.json: version, platforms, URLs and signatures${latestProblems.map((p) => `\n  ${p}`).join("")}`);
    }
  } else {
    console.log("skip latest.json (built without updater artifacts)");
  }
  if (problems.length) fail(`${problems.length} check(s) failed`);
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const option = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const arches = (option("--arch") ?? "aarch64,x64").split(",").map((a) => {
    if (!(a in ARCHES)) fail(`unknown --arch ${a} (${Object.keys(ARCHES).join(", ")})`);
    return a as Arch;
  });
  const ref = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined;
  const tag = option("--tag") ?? ref ?? `v${pkg.version}`;
  if (cmd === "build") build(arches, tag, argv.includes("--require-updater"));
  else if (cmd === "verify") verify(arches, tag);
  else fail("usage: bun scripts/release-desktop.ts build|verify [--arch aarch64,x64] [--tag vX.Y.Z] [--require-updater]");
}

import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isCompiled, VERSION } from "../../cli/version";

// One server per data dir. Every server mode (bun run dev, bun start, nesev start/service, nesev desktop) claims
// <data dir>/server.json after resolving the data dir and before the DB is opened or a staged restore is applied,
// fills in its URL once it listens and removes the file on exit (only while it's still its own).
//
// A file counts as "live" only if its pid is alive AND its URL answers as nesev serving this same data dir
// (/api/setup/status), so stale files after a crash and reused PIDs/ports are overwritten. The own pid is never a
// conflict (bun --hot re-runs the entry module in the same process). A claim without URL means "starting": others wait
// for it (findLiveInstance), and so are owners whose pid is alive but that don't answer in time (a blocked event loop:
// a long sqlite write, a ZIP, a PDF): only a dead pid, a refused connection, or an answer from something that isn't nesev
// for this folder makes a file stale. Side-effect free on import and independent of the data dir (used by the CLI and the
// first-start setup); no DB, no lib/paths.

export const INSTANCE_FILE = "server.json";

/** What runs the server: the desktop app's sidecar, the background service, the release binary, `bun start`, `bun run dev`. */
export type InstanceShell = "desktop" | "service" | "binary" | "source" | "dev";

export interface InstanceInfo {
  pid: number;
  /** base URL (http://127.0.0.1:<port>); "" while the server is still starting */
  url: string;
  /** 0 while starting */
  port: number;
  version: string;
  shell: string;
  startedAt: string;
  /**
   * The URL also serves the web app (production: bun start, binary, service, desktop). `bun run dev` serves only the
   * API (the UI is Vite's), so its URL is no place to send a browser or the desktop window.
   */
  ui: boolean;
}

type Env = Record<string, string | undefined>;

export function currentShell(env: Env = process.env, compiled = isCompiled()): InstanceShell {
  if (env.NESEV_SHELL === "desktop") return "desktop";
  if (env.NESEV_SERVICE === "1") return "service";
  if (compiled) return "binary";
  return env.NODE_ENV === "production" ? "source" : "dev";
}

export const instanceFile = (dataDir: string) => join(dataDir, INSTANCE_FILE);

function parseInstance(raw: string | null): InstanceInfo | null {
  if (raw === null) return null;
  try {
    const j = JSON.parse(raw) as Partial<InstanceInfo> | null;
    if (!j || typeof j !== "object" || !Number.isInteger(j.pid) || (j.pid as number) <= 0) return null;
    const shell = typeof j.shell === "string" ? j.shell : "";
    return {
      pid: j.pid as number,
      url: typeof j.url === "string" ? j.url : "",
      port: Number.isInteger(j.port) ? (j.port as number) : 0,
      version: typeof j.version === "string" ? j.version : "",
      shell,
      startedAt: typeof j.startedAt === "string" ? j.startedAt : "",
      ui: typeof j.ui === "boolean" ? j.ui : shell !== "dev",
    };
  } catch {
    return null;
  }
}

function readRaw(dataDir: string): string | null {
  try {
    return readFileSync(instanceFile(dataDir), "utf8");
  } catch {
    return null;
  }
}

export function readInstance(dataDir: string): InstanceInfo | null {
  return parseInstance(readRaw(dataDir));
}

/** Signal 0 checks existence only; EPERM = exists but belongs to someone else (still alive). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProbeResult {
  /** "other" = something else answers there, "none" = nothing listens, "timeout" = no answer in time (busy or hung) */
  state: "nesev" | "other" | "none" | "timeout";
  /** the data dir that nesev serves (null in setup mode) */
  dataDir: string | null;
}

/** Is nesev (setup or app) answering at this base URL, and with which data dir? */
export async function probeNesev(baseUrl: string, timeoutMs = 2000): Promise<ProbeResult> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/setup/status`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => null)) as { configured?: unknown; dataDir?: unknown } | null;
    if (!body || typeof body.configured !== "boolean") return { state: "other", dataDir: null };
    return { state: "nesev", dataDir: typeof body.dataDir === "string" ? body.dataDir : null };
  } catch (err) {
    const name = (err as Error | undefined)?.name;
    return { state: name === "TimeoutError" || name === "AbortError" ? "timeout" : "none", dataDir: null };
  }
}

function canonical(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

export const sameDir = (a: string, b: string) => canonical(a) === canonical(b);

export class InstanceConflictError extends Error {
  constructor(readonly instance: InstanceInfo) {
    super(
      !instance.url
        ? `nesev startet gerade mit diesem Datenordner (Prozess ${instance.pid}). Bitte kurz warten und noch einmal versuchen.`
        : !instance.ui
          ? `nesev läuft bereits als Entwicklungsserver mit diesem Datenordner (${instance.url}). Bitte zuerst beenden.`
          : `nesev läuft bereits mit diesem Datenordner auf ${instance.url}`,
    );
    this.name = "InstanceConflictError";
  }
}

export interface LiveCheckDeps {
  selfPid?: number;
  /** how long to wait for an owner that doesn't listen yet (migrations, restore) or doesn't answer (busy) */
  waitMs?: number;
  alive?: (pid: number) => boolean;
  probe?: (url: string) => Promise<ProbeResult>;
  sleep?: (ms: number) => Promise<void>;
}

/** The judged file content and the live instance it describes (null = none, stale, or our own). */
async function judge(dataDir: string, d: LiveCheckDeps = {}): Promise<{ raw: string | null; live: InstanceInfo | null }> {
  const selfPid = d.selfPid ?? process.pid;
  const alive = d.alive ?? pidAlive;
  const probe = d.probe ?? ((url: string) => probeNesev(url));
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + (d.waitMs ?? 30_000);
  for (;;) {
    const raw = readRaw(dataDir);
    const info = parseInstance(raw);
    if (!info || info.pid === selfPid || !alive(info.pid)) return { raw, live: null };
    const r = info.url ? await probe(info.url) : null;
    if (!r || r.state === "timeout") {
      // claimed but not listening yet, or alive but not answering: wait; still so after the deadline counts as live
      // (never risk two servers on one folder)
      if (Date.now() >= deadline) return { raw, live: info };
      await sleep(r ? 1000 : 200);
      continue;
    }
    const owner = r.state === "nesev" && r.dataDir !== null && sameDir(r.dataDir, dataDir);
    return { raw, live: owner ? info : null };
  }
}

/** The other nesev server that currently owns this data dir, if any. */
export async function findLiveInstance(dataDir: string, deps: LiveCheckDeps = {}): Promise<InstanceInfo | null> {
  return (await judge(dataDir, deps)).live;
}

export interface InstanceClaim {
  url?: string;
  port?: number;
  shell: string;
  ui: boolean;
}

function fullInfo(o: InstanceClaim, pid: number): InstanceInfo {
  return { pid, url: o.url ?? "", port: o.port ?? 0, version: VERSION, shell: o.shell, startedAt: new Date().toISOString(), ui: o.ui };
}

function writeAtomic(dataDir: string, info: InstanceInfo) {
  const file = instanceFile(dataDir);
  const tmp = `${file}.${info.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(info)}\n`);
  renameSync(tmp, file);
}

// --- process-wide state (survives bun --hot re-evaluation) ----------------------------------------------------

const STATE_KEY = Symbol.for("nesev.instance");
interface InstanceState {
  /** the data dir whose server.json this process owns */
  dataDir: string | null;
  handlers: boolean;
}
function state(): InstanceState {
  const g = globalThis as { [STATE_KEY]?: InstanceState };
  g[STATE_KEY] ??= { dataDir: null, handlers: false };
  return g[STATE_KEY];
}

/**
 * Claims the data dir for this process or throws InstanceConflictError when another live nesev owns it. Without url
 * the claim says "starting" (publishInstance adds the URL once listening). Creates the file exclusively, so of two
 * servers starting at the same moment only one gets it; a stale file is removed only if unchanged since it was judged.
 */
export async function claimInstance(
  dataDir: string,
  o: InstanceClaim,
  deps: LiveCheckDeps = {},
): Promise<void> {
  const pid = deps.selfPid ?? process.pid;
  const json = `${JSON.stringify(fullInfo(o, pid))}\n`;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeFileSync(instanceFile(dataDir), json, { flag: "wx" });
      state().dataDir = dataDir;
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const { raw, live } = await judge(dataDir, deps);
    if (live) throw new InstanceConflictError(live);
    if (parseInstance(raw)?.pid === pid) {
      writeAtomic(dataDir, fullInfo(o, pid)); // our own (bun --hot): just refresh
      state().dataDir = dataDir;
      return;
    }
    if (readRaw(dataDir) === raw) rmSync(instanceFile(dataDir), { force: true });
  }
  throw new Error(`${instanceFile(dataDir)} konnte nicht angelegt werden.`);
}

/** Adds the real URL/port to this process's claim once it listens (keeps startedAt). */
export function publishInstance(dataDir: string, o: InstanceClaim & { url: string; port: number }, pid = process.pid): void {
  const current = readInstance(dataDir);
  if (current && current.pid !== pid) return; // not ours (anymore): never overwrite another server's file
  writeAtomic(dataDir, { ...fullInfo(o, pid), ...(current ? { startedAt: current.startedAt } : {}) });
  state().dataDir = dataDir;
}

/** Removes server.json if it's still this process's. */
export function releaseInstance(dataDir: string, pid = process.pid): void {
  if (readInstance(dataDir)?.pid !== pid) return;
  rmSync(instanceFile(dataDir), { force: true });
  if (state().dataDir === dataDir) state().dataDir = null;
}

/**
 * Once per process: remove the own server.json on exit, and turn SIGINT/SIGTERM/SIGHUP into a normal exit so the
 * exit handlers run (this one and the llama-server's, lib/llama/server.ts). Without a handler a signal would kill the
 * process without them.
 */
export function installInstanceCleanup(): void {
  const s = state();
  if (s.handlers) return;
  s.handlers = true;
  process.on("exit", () => {
    const dir = state().dataDir;
    if (dir) {
      try {
        releaseInstance(dir);
      } catch {}
    }
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => process.exit(sig === "SIGINT" ? 130 : 143));
  }
}

/** German one-line message for a fatal startup error (CLI, desktop protocol, `bun start`). */
export function startupErrorMessage(err: unknown, port?: number): string {
  if (err instanceof InstanceConflictError) return err.message;
  const e = err as NodeJS.ErrnoException | undefined;
  if (e?.code === "EADDRINUSE") {
    if (!port) return "Der Port ist schon belegt.";
    // the desktop app's user has no command line to pass --port
    return process.env.NESEV_SHELL === "desktop"
      ? `Port ${port} ist schon belegt (anderes Programm). Beende das Programm, das ihn verwendet, und versuche es erneut.`
      : `Port ${port} ist schon belegt (anderes Programm). Anderer Port: --port N`;
  }
  return `nesev konnte nicht starten: ${err instanceof Error ? err.message : String(err)}`;
}

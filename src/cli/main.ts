import { spawn } from "node:child_process";
import { existsSync, read as readFd, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { InstanceConflictError, probeNesev, startupErrorMessage } from "../server/lib/instance";
import { binaryServiceSpec, installedServicePort, installService, isServiceInstalled, restartService, serviceLocation, serviceStatusLines, uninstallService } from "./service";
import { appBundleOf, updateBinary } from "./update";
import { compareVersions, isCompiled, VERSION } from "./version";

// The `nesev` command (entry of the release binary via build/entry.ts, from source: `bun src/cli/main.ts`).
// Server modules are imported lazily: they read APP_ROOT/the data dir on import, and `nesev mcp` must install the
// stdout guard before anything else loads (lib/instance.ts is the exception: side-effect free, prints nothing).
// Output is German (end users), kept short.

const DEFAULT_PORT = 3998;

const HELP = `nesev ${VERSION} – Rechnungen und Buchhaltung, lokal auf diesem Computer

Verwendung:
  nesev                    startet nesev und öffnet es im Browser (läuft es schon: nur den Browser)
  nesev start              startet nur den Server (so läuft der Hintergrunddienst)
  nesev service install    Hintergrunddienst einrichten: nesev startet mit der Anmeldung
  nesev service uninstall  Hintergrunddienst entfernen
  nesev service status     Zustand des Hintergrunddienstes
  nesev update [--check]   auf die neueste Version aktualisieren
  nesev mcp                MCP-Server (stdio) für KI-Assistenten wie Claude
  nesev restore <datei>    Backup (.zip oder .db) einspielen [--data-dir ORDNER] [--yes]
  nesev uninstall          Dienst und Programm entfernen (deine Daten bleiben)
  nesev --version          Version anzeigen

Optionen: --port N (sonst PORT oder ${DEFAULT_PORT}), --dry-run (service, uninstall: nur anzeigen)
Mehr: https://github.com/nesevapp/nesev`;

class UsageError extends Error {}

/** --port, else PORT, else the installed service's port, else 3998 */
function parsePort(args: string[]): number {
  const i = args.indexOf("--port");
  const raw = i >= 0 ? args[i + 1] : process.env.PORT;
  const port = raw === undefined ? (installedServicePort() ?? DEFAULT_PORT) : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`Ungültiger Port: ${raw}`);
  return port;
}

const urlFor = (port: number) => `http://localhost:${port}`;

/** Is nesev (setup or app) answering on this port? "other" = something else holds the port (or doesn't answer). */
async function probe(port: number): Promise<"nesev" | "other" | "none"> {
  const { state } = await probeNesev(`http://127.0.0.1:${port}`);
  return state === "timeout" ? "other" : state;
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

async function startServer(port: number) {
  process.env.PORT = String(port);
  const state = await probe(port);
  if (state !== "none") {
    throw new Error(
      state === "nesev" ? `nesev läuft bereits auf ${urlFor(port)}.` : `Port ${port} ist schon belegt (anderes Programm). Anderer Port: --port N`,
    );
  }
  const { startServer } = await import("../server/index");
  try {
    await startServer(port);
  } catch (err) {
    if (err instanceof InstanceConflictError) throw err;
    throw new Error(startupErrorMessage(err, port));
  }
}

/**
 * Exit (normal exit path: exit handlers stop the llama-server child and remove server.json) once stdin reaches EOF.
 * A plain fs.read loop: Bun's process.stdin/Bun.stdin never report EOF for a FIFO on macOS, fs.read does (pipe, FIFO,
 * /dev/null, TTY). The pending read occupies one pool thread, which doesn't hold up other file I/O.
 */
function exitOnStdinEof() {
  const buf = Buffer.alloc(4096);
  const next = () =>
    readFd(0, buf, 0, buf.length, null, (err, n) => {
      if (err?.code === "EAGAIN") return void setTimeout(next, 250); // a non-blocking pipe: poll
      if (err || n === 0) {
        console.log("nesev: stdin closed (the app is gone), shutting down");
        process.exit(0);
      }
      next();
    });
  next();
}

/** One protocol line for the desktop app on stdout: `<tag> <json>` (see desktop()). */
function emit(tag: "NESEV_READY" | "NESEV_ERROR", data: object) {
  process.stdout.write(`${tag} ${JSON.stringify(data)}\n`);
}

/** `nesev desktop`'s port: stable from launch to launch (the web view's storage is per origin incl. port). */
export const DESKTOP_PORT = 3997;

/** A remembered desktop port from the config file, if usable. */
export function rememberedDesktopPort(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : null;
}

/** DESKTOP_PORT; tests replace it (NESEV_DESKTOP_DEFAULT_PORT) so they never take or depend on the real app's port. */
function defaultDesktopPort(): number {
  const v = Number(process.env.NESEV_DESKTOP_DEFAULT_PORT);
  return Number.isInteger(v) && v > 0 && v <= 65535 ? v : DESKTOP_PORT;
}

/** Ports to try in order: the remembered fallback, the default, then a free one chosen by the OS. */
export function desktopPorts(remembered: number | null, dflt = defaultDesktopPort()): number[] {
  return [...new Set([remembered ?? dflt, dflt, 0])];
}

/** What to store as "desktopPort" after starting on `used` (undefined = no change; null = back on the default, forget it). */
export function desktopPortToRemember(remembered: number | null, used: number, dflt = defaultDesktopPort()): number | null | undefined {
  if (used === (remembered ?? dflt)) return undefined;
  return used === dflt ? null : used;
}

/**
 * `nesev desktop` (internal, not in the help): the server as the desktop app's sidecar. Listens on 127.0.0.1 on
 * DESKTOP_PORT (3997); if that's taken on a free port, which is then remembered ("desktopPort" in the config file) and
 * tried first next time. --port N forces a port (0 = a free one, nothing remembered). Otherwise like `nesev start`. Talks to the app through stdout lines:
 *   NESEV_READY {"url":"http://127.0.0.1:<port>","pid":<pid>,"attached":false,"setup":<bool>}   serving
 *   NESEV_READY {"url":"<url>","pid":<pid>,"attached":true,"setup":false}   another live nesev owns the data dir: use it (exit 0)
 *   NESEV_ERROR {"message":"<German message>"}   fatal startup error (exit 1)
 * Everything else on stdout is free-form. Exits like on SIGTERM (llama-server child stopped, server.json removed) when
 * stdin reaches EOF: the app keeps stdin open as a pipe, so EOF means the app is gone.
 */
async function desktop(args: string[]) {
  process.env.NESEV_SHELL = "desktop";
  const pi = args.indexOf("--port");
  const explicit = pi >= 0 ? Number(args[pi + 1]) : null;
  if (explicit !== null && (!Number.isInteger(explicit) || explicit < 0 || explicit > 65535)) {
    emit("NESEV_ERROR", { message: `Ungültiger Port: ${args[pi + 1]}` });
    process.exit(1);
  }
  const port = explicit ?? 0;
  process.env.PORT = String(port);
  try {
    const { readConfig, writeConfig } = await import("../server/lib/data-location");
    const remembered = rememberedDesktopPort(readConfig().desktopPort);
    const { startServer } = await import("../server/index");
    const started = await startServer(explicit !== null ? explicit : desktopPorts(remembered));
    // a fallback port is kept for the next launches (only then the config file is written)
    const keep = explicit === null ? desktopPortToRemember(remembered, started.port) : undefined;
    if (keep !== undefined) {
      try {
        writeConfig({ desktopPort: keep ?? undefined }); // undefined drops the key
      } catch (err) {
        console.log(`nesev: could not remember the desktop port: ${(err as Error).message}`);
      }
    }
    emit("NESEV_READY", { url: started.url, pid: process.pid, attached: false, setup: started.setup });
    exitOnStdinEof();
  } catch (err) {
    // attach only to an instance that serves the web app (not `bun run dev`: its URL is the bare API)
    if (err instanceof InstanceConflictError && err.instance.url && err.instance.ui) {
      emit("NESEV_READY", { url: err.instance.url, pid: err.instance.pid, attached: true, setup: false });
      process.exit(0);
    }
    emit("NESEV_ERROR", { message: startupErrorMessage(err, port || undefined) });
    process.exit(1);
  }
}

async function open(port: number) {
  const url = urlFor(port);
  const state = await probe(port);
  if (state === "nesev") {
    console.log(`nesev läuft bereits: ${url}`);
    openBrowser(url);
    return;
  }
  try {
    await startServer(port);
  } catch (err) {
    // the data dir is already served elsewhere (other port, the desktop app): open that one
    if (!(err instanceof InstanceConflictError) || !err.instance.url || !err.instance.ui) throw err;
    console.log(`nesev läuft bereits: ${err.instance.url}`);
    openBrowser(err.instance.url);
    return;
  }
  console.log(`\nnesev ist bereit: ${url}  (beenden mit Strg+C)`);
  openBrowser(url);
}

function service(sub: string | undefined, args: string[]) {
  const dryRun = args.includes("--dry-run");
  if (sub === "install") {
    refuseInsideApp("service"); // a service pointing into the bundle would break with the next app update
    if (!isCompiled()) throw new UsageError("Aus dem Quellcode: bun run service:install");
    const port = parsePort(args);
    const spec = binaryServiceSpec({ execPath: process.execPath, port, dataDir: process.env.NESEV_DATA_DIR });
    const r = installService(spec, { dryRun });
    if (dryRun) {
      console.log(`${r.content}\nProbelauf: geschrieben nach ${r.file}, nichts installiert. Würde ausführen:\n  ${r.commands.join("\n  ")}`);
      return;
    }
    console.log(`Hintergrunddienst eingerichtet (${r.file}).\nnesev läuft auf ${urlFor(port)} und startet mit jeder Anmeldung.`);
  } else if (sub === "uninstall") {
    const commands = uninstallService({ dryRun });
    console.log(dryRun ? `Probelauf, würde ausführen:\n  ${commands.join("\n  ")}` : "Hintergrunddienst entfernt.");
  } else if (sub === "status") {
    for (const line of serviceStatusLines()) console.log(line);
  } else {
    throw new UsageError("Verwendung: nesev service install|uninstall|status [--port N] [--dry-run]");
  }
}

/** Inside the desktop app the binary is the app's sidecar: replacing or deleting it would break the app. */
function refuseInsideApp(what: "update" | "uninstall" | "service") {
  const app = appBundleOf(process.execPath);
  if (!app && process.env.NESEV_SHELL !== "desktop") return;
  const messages = {
    update:
      "Dieses nesev gehört zur Desktop-App und wird mit ihr aktualisiert: bitte die neue Version der App herunterladen (https://github.com/nesevapp/nesev/releases/latest) und die alte ersetzen. Deine Daten bleiben.",
    uninstall: `Dieses nesev gehört zur Desktop-App${app ? ` (${app})` : ""}: zum Entfernen die App löschen. Deine Daten bleiben.`,
    service:
      "Dieses nesev gehört zur Desktop-App, die ihren Server selbst startet. Für einen Hintergrunddienst, der mit der Anmeldung startet, bitte das nesev-Kommandozeilenprogramm verwenden (https://github.com/nesevapp/nesev#readme).",
  };
  throw new UsageError(messages[what]);
}

async function update(args: string[]) {
  refuseInsideApp("update");
  if (!isCompiled()) throw new UsageError("Aus dem Quellcode aktualisieren: git pull && bun install");
  const r = await updateBinary({
    current: VERSION,
    binaryPath: process.execPath,
    force: args.includes("--force"),
    checkOnly: args.includes("--check"),
    log: (m) => console.log(m),
  });
  if (!r.updated) {
    console.log(compareVersions(r.to, r.from) <= 0 ? `nesev ${r.from} ist aktuell.` : `Neue Version verfügbar: ${r.to} (installiert: ${r.from}). Aktualisieren: nesev update`);
    return;
  }
  console.log(`nesev ${r.from} → ${r.to} aktualisiert (${process.execPath}).`);
  if (restartService()) console.log("Hintergrunddienst neu gestartet.");
  else console.log("Läuft nesev gerade, bitte neu starten.");
}

/**
 * Restores a backup ZIP / .db (services/restore.ts). Into a new or empty folder right away (and it becomes the data
 * folder if none is set up yet); over existing data it's staged and applied on nesev's next start, which moves the
 * current data to backups/before-restore-<time>/.
 */
async function restore(args: string[]) {
  const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--data-dir");
  if (!file) throw new UsageError("Verwendung: nesev restore <backup.zip|.db> [--data-dir ORDNER] [--yes]");
  const di = args.indexOf("--data-dir");
  const { expandHome, resolveDataDir, writeConfig } = await import("../server/lib/data-location");
  const { restoreIntoEmptyDir, stageRestore } = await import("../server/services/restore");
  const configured = resolveDataDir();
  const target = di >= 0 && args[di + 1] ? resolve(expandHome(args[di + 1]!)) : configured?.dir;
  if (!target) throw new UsageError("nesev ist noch nicht eingerichtet: Zielordner mit --data-dir ORDNER angeben.");
  if (!existsSync(file)) throw new Error(`Datei nicht gefunden: ${file}`);
  const bytes = new Uint8Array(readFileSync(file));
  const describe = (s: Awaited<ReturnType<typeof stageRestore>>) =>
    `${s.companyName || "(ohne Firmenname)"}: ${s.clients} Kunden, ${s.invoices} Rechnungen, ${s.expenses} Ausgaben` +
    (s.latestDocumentDate ? `, letzte Rechnung ${s.latestDocumentDate}` : "");

  if (!existsSync(join(target, "nesev.db"))) {
    const summary = restoreIntoEmptyDir(target, bytes);
    console.log(`Backup eingespielt in ${target}
  ${describe(summary)}`);
    if (!configured) {
      writeConfig({ dataDir: target });
      console.log("Dieser Ordner ist jetzt der nesev-Datenordner.");
    }
    return;
  }
  if (!args.includes("--yes")) {
    if (!process.stdin.isTTY) throw new UsageError(`In ${target} liegen bereits Daten. Zum Ersetzen mit --yes bestätigen.`);
    const answer = prompt(`In ${target} liegen bereits Daten. Sie werden nach backups/ verschoben und durch das Backup ersetzt. Fortfahren? [j/N]`);
    if (!/^(j|ja|y|yes)$/i.test(answer?.trim() ?? "")) return console.log("Abgebrochen, nichts geändert.");
  }
  const summary = stageRestore(target, bytes, { confirmed: true });
  console.log(`Backup vorgemerkt: ${describe(summary)}
Die bisherigen Daten kommen beim Einspielen nach ${join(target, "backups")}/before-restore-….`);
  if (target === configured?.dir && restartService()) console.log("Hintergrunddienst neu gestartet: das Backup wird jetzt eingespielt.");
  else console.log("Wird beim nächsten Start von nesev eingespielt (läuft nesev gerade: bitte neu starten).");
}

async function uninstall(args: string[]) {
  refuseInsideApp("uninstall");
  const dryRun = args.includes("--dry-run");
  const { configFile, resolveDataDir } = await import("../server/lib/data-location");
  const { cacheDir } = await import("./embedded");
  const loc = serviceLocation();
  if (isServiceInstalled(loc)) {
    uninstallService({ dryRun });
    console.log(dryRun ? "Würde den Hintergrunddienst entfernen." : "Hintergrunddienst entfernt.");
  }
  if (isCompiled()) {
    if (!dryRun) {
      rmSync(process.execPath, { force: true });
      rmSync(cacheDir(), { recursive: true, force: true });
    }
    console.log(`${dryRun ? "Würde entfernen" : "Entfernt"}: ${process.execPath} und ${cacheDir()}`);
  }
  const data = resolveDataDir();
  console.log(
    `\nDeine Daten wurden NICHT gelöscht${data ? `: ${data.dir}` : ""}.\nEinstellung des Datenordners: ${configFile()}\nWer alles entfernen will, löscht diese selbst (vorher ein Backup aufheben!).`,
  );
}

export async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case "open":
      return open(parsePort(rest));
    case "start":
      return startServer(parsePort(rest));
    case "desktop":
      return desktop(rest);
    case "service":
      return service(rest[0], rest.slice(1));
    case "update":
      return update(rest);
    case "mcp": {
      await import("../mcp/stdout-guard"); // first, see src/mcp/stdout-guard.ts
      const { startStdio } = await import("../mcp/server");
      return startStdio();
    }
    case "restore":
      return restore(rest);
    case "uninstall":
      return uninstall(rest);
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    default:
      if (cmd.startsWith("--port")) return open(parsePort(argv));
      throw new UsageError(`Unbekannter Befehl: ${cmd}\n\n${HELP}`);
  }
}

export async function run(argv = process.argv.slice(2)) {
  try {
    await main(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(err instanceof UsageError ? 2 : 1);
  }
}

if (import.meta.main) await run();

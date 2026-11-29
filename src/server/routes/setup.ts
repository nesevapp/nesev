import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  appDataDir,
  cloudSyncWarning,
  configFile,
  documentsDataDir,
  inspectDataDir,
  missingDataDir,
  resolveDataDir,
  writeConfig,
} from "../lib/data-location";
import { canPickFolder, pickFolder, revealFolder } from "../lib/folder-dialog";
import { findLiveInstance, InstanceConflictError } from "../lib/instance";
import { validate } from "../lib/validate";
import { RestoreError, restoreIntoEmptyDir } from "../services/restore";

// First-start setup: choosing the data dir. Mounted in two places:
//  - setup mode (server/setup.ts, no data dir yet): the only API; /complete writes the config and starts the app
//  - the normal app (/api/setup): status for Einstellungen → Datenordner, reveal; /complete answers 409
// Must not import lib/paths or the DB (both resolve the data dir on import).

/** What the server (server/setup.ts → index.ts) does when the user picked a folder. */
export interface SetupHooks {
  /** claims the folder for this server (lib/instance.ts); throws InstanceConflictError when another nesev owns it */
  claim: (dir: string) => Promise<void>;
  /** gives the claim up again (the setup failed after claiming) */
  release: (dir: string) => void;
  /** loads the app; the config already names the folder */
  load: () => Promise<void>;
}

let hooks: SetupHooks | null = null;
/** a /complete or /restore is under way (its hooks are taken) */
let running = false;

/** Set by server/setup.ts while the server waits for a data dir. A bare function = load (claim only checks). */
export function setSetupCompleteHook(hook: SetupHooks | (() => Promise<void>) | null) {
  hooks =
    typeof hook === "function"
      ? {
          claim: async (dir) => {
            const live = await findLiveInstance(dir);
            if (live) throw new InstanceConflictError(live);
          },
          release: () => {},
          load: hook,
        }
      : hook;
  running = false;
}

/** Takes the hooks synchronously, before any await, so of two concurrent requests only one gets them. */
function takeHooks(): SetupHooks | { error: string } {
  if (running) return { error: "Die Einrichtung läuft gerade." };
  if (!hooks) return { error: "nesev ist bereits eingerichtet." };
  const taken = hooks;
  hooks = null;
  running = true;
  return taken;
}

const readRaw = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);

/**
 * The common end of /complete and /restore: claim the folder (nothing written before: a folder another nesev owns
 * stays untouched), `prepare` it (empty DB marker / restore the backup), point the config at it, load the app. Any
 * failure puts the previous config back, gives the claim up and re-arms the setup; the error is rethrown.
 */
async function completeSetup<T>(h: SetupHooks, dir: string, configPatch: { updateCheck?: boolean }, prepare: () => Promise<T>): Promise<T> {
  const file = configFile();
  const previousConfig = readRaw(file);
  let claimed = false;
  let configWritten = false;
  try {
    mkdirSync(dir, { recursive: true });
    await h.claim(dir);
    claimed = true;
    const result = await prepare();
    writeConfig({ dataDir: dir, ...configPatch });
    configWritten = true;
    await h.load();
    running = false;
    return result;
  } catch (err) {
    if (configWritten) {
      if (previousConfig === null) rmSync(file, { force: true });
      else writeFileSync(file, previousConfig);
    }
    if (claimed) h.release(dir);
    hooks = h;
    running = false;
    throw err;
  }
}

const pathBody = z.object({ path: z.string().max(4096) });
const completeBody = pathBody.extend({ updateCheck: z.boolean().optional() });

const app = new Hono()
  .get("/status", (c) => {
    const resolved = resolveDataDir();
    const suggestions = [
      {
        id: "app" as const,
        label: "Programmdaten (empfohlen)",
        path: appDataDir(),
        hint:
          process.platform === "darwin"
            ? "Im Benutzer-Library-Ordner, wird von Time Machine gesichert und nicht mit iCloud synchronisiert."
            : "Im Benutzerprofil, wo Programme ihre Daten ablegen; nicht cloud-synchronisiert.",
      },
      {
        id: "documents" as const,
        label: "Dokumente",
        path: documentsDataDir(),
        hint: "Leicht im Finder/Explorer zu finden.",
      },
    ].map((s) => ({ ...s, warning: cloudSyncWarning(s.path) }));
    return c.json({
      configured: resolved !== null,
      dataDir: resolved?.dir ?? null,
      /** configured folder without its database (moved, drive not connected) */
      missingDataDir: resolved ? null : missingDataDir(),
      source: resolved?.source ?? null,
      configFile: configFile(),
      platform: process.platform,
      canBrowse: canPickFolder(),
      suggestions,
    });
  })
  .post("/check", validate("json", pathBody), (c) => c.json(inspectDataDir(c.req.valid("json").path)))
  .post("/browse", async (c) => c.json({ path: await pickFolder("Ordner für die nesev-Daten wählen") }))
  .post("/complete", validate("json", completeBody), async (c) => {
    if (!hooks || running) return c.json({ error: running ? "Die Einrichtung läuft gerade." : "nesev ist bereits eingerichtet." }, 409);
    const { path, updateCheck } = c.req.valid("json");
    const check = inspectDataDir(path);
    if (!check.ok) return c.json({ error: check.error ?? "Ordner nicht verwendbar" }, 400);
    const h = takeHooks();
    if ("error" in h) return c.json({ error: h.error }, 409);
    const db = join(check.path, "nesev.db");
    try {
      await completeSetup(h, check.path, updateCheck === undefined ? {} : { updateCheck }, async () => {
        // an empty nesev.db marks the folder as nesev's before the config points at it: resolveDataDir() treats a
        // configured folder without one as moved/missing. SQLite opens a 0-byte file as a new database (migrations fill it).
        if (!check.hasData) closeSync(openSync(db, "a"));
      });
    } catch (err) {
      // remove the marker again if the app never got to use it
      if (!check.hasData && existsSync(db) && statSync(db).size === 0) rmSync(db, { force: true });
      if (err instanceof InstanceConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.json({ dataDir: check.path, hasData: check.hasData });
  })
  /**
   * multipart: "path" (the chosen data folder, new or empty) + "file" (backup ZIP or nesev .db). Restores the backup
   * there, then completes the setup like /complete. For moving to a new computer.
   */
  .post(
    "/restore",
    bodyLimit({ maxSize: 4 * 1024 ** 3, onError: (c) => c.json({ error: "Datei ist zu groß (max. 4 GB)" }, 413) }),
    validate(
      "form",
      z.object({
        path: z.string().max(4096),
        file: z.instanceof(File, { message: "Keine Datei hochgeladen" }),
        updateCheck: z.enum(["0", "1"]).optional(),
      }),
    ),
    async (c) => {
      if (!hooks || running) return c.json({ error: running ? "Die Einrichtung läuft gerade." : "nesev ist bereits eingerichtet." }, 409);
      const { path, file, updateCheck } = c.req.valid("form");
      const check = inspectDataDir(path);
      if (!check.ok) return c.json({ error: check.error ?? "Ordner nicht verwendbar" }, 400);
      if (check.hasData) return c.json({ error: "In diesem Ordner liegen bereits nesev-Daten. Für ein Backup bitte einen neuen oder leeren Ordner wählen." }, 400);
      const h = takeHooks();
      if ("error" in h) return c.json({ error: h.error }, 409);
      let summary;
      try {
        // restored only after the claim: a folder another nesev owns is never written to. If loading the app fails
        // afterwards, the restored data stays in the (until then empty) folder and the setup can pick it up again.
        summary = await completeSetup(h, check.path, updateCheck === undefined ? {} : { updateCheck: updateCheck === "1" }, async () =>
          restoreIntoEmptyDir(check.path, new Uint8Array(await file.arrayBuffer())),
        );
      } catch (err) {
        if (err instanceof InstanceConflictError) return c.json({ error: err.message }, 409);
        if (err instanceof RestoreError) return c.json({ error: err.message }, 422);
        throw err;
      }
      return c.json({ dataDir: check.path, summary });
    },
  )
  .post("/reveal", (c) => {
    const resolved = resolveDataDir();
    if (!resolved) return c.json({ error: "Noch kein Datenordner gewählt" }, 409);
    return c.json({ opened: revealFolder(resolved.dir) });
  });

export default app;

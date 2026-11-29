import type { Server } from "bun";
import { DEFAULT_PORT } from "./lib/app-files";
import { resolveDataDir } from "./lib/data-location";
import {
  claimInstance,
  currentShell,
  type InstanceClaim,
  InstanceConflictError,
  installInstanceCleanup,
  publishInstance,
  releaseInstance,
  startupErrorMessage,
} from "./lib/instance";
import { applyPendingRestore } from "./services/restore";
import { createSetupApp } from "./setup";

export type { AppType } from "./app";

// Server entry: `bun src/server/index.ts` (bun run dev / bun start) runs startServer() itself; the CLI (nesev start,
// service, desktop) imports it and calls startServer(port). With a data dir (lib/data-location.ts) it loads the app
// right away; without one it serves the first-start setup and loads the app in-process once the user picked a folder.
// Before the app loads (DB, staged restore) the data dir is claimed in <data dir>/server.json (lib/instance.ts): a
// second server for the same folder refuses to start. main.ts is imported dynamically because importing it opens the DB.

const isProd = process.env.NODE_ENV === "production";
// No auth: listen on the loopback interface only. NESEV_HOST=0.0.0.0 opens it to the network (at your own risk).
const hostname = process.env.NESEV_HOST ?? "127.0.0.1";
/** the host in self-URLs (server.json, logs): a wildcard bind is reached via loopback */
const selfHost = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname.includes(":") ? `[${hostname}]` : hostname;

type Fetch = (req: Request, server: Server<undefined>) => Response | Promise<Response>;

/** Background service (NESEV_SERVICE=1): how often to look whether the folder's other owner is gone. */
const SERVICE_WAIT_MS = Number(process.env.NESEV_SERVICE_WAIT_MS) || 10_000;

/**
 * claimInstance; under the background service a conflict waits instead of failing: launchd (KeepAlive) and systemd
 * (Restart=always) would otherwise start it again every few seconds for as long as e.g. the desktop app owns the folder.
 */
async function claimDataDir(dir: string, claim: InstanceClaim): Promise<void> {
  for (let logged = false; ; ) {
    try {
      return await claimInstance(dir, claim);
    } catch (err) {
      if (!(err instanceof InstanceConflictError) || claim.shell !== "service") throw err;
      if (!logged) console.log(`${err.message}. Der Dienst wartet, bis es beendet ist, und startet dann.`);
      logged = true;
      await Bun.sleep(SERVICE_WAIT_MS);
    }
  }
}

async function loadApp(dataDir: string): Promise<Fetch> {
  // "Backup einspielen" staged a restore: swap it in before main.ts opens the DB (services/restore.ts)
  const restored = applyPendingRestore(dataDir);
  if (restored) console.log(`nesev: backup restored, the previous data is in ${restored.previousDataDir ?? "(nothing replaced)"}`);
  const main = await import("./main");
  return main.fetch;
}

export interface StartedServer {
  url: string;
  /** the real port (also with port 0) */
  port: number;
  /** serving the first-start setup (no data dir yet) */
  setup: boolean;
}

/**
 * Claims the data dir (throws InstanceConflictError if another live nesev owns it), loads the app or the setup and
 * listens on `port` (0 = a free port chosen by the OS; a list = the first one that isn't taken). Sets process.env.PORT to the real port. Under bun --hot every
 * reload calls this again in the same process: Bun.serve then swaps the handler on the same port.
 */
export async function startServer(port: number | number[] = Number(process.env.PORT ?? DEFAULT_PORT)): Promise<StartedServer> {
  installInstanceCleanup();
  // the SPA is served only in production (main.ts); `bun run dev`'s UI is Vite's, its URL serves just the API
  const claim: InstanceClaim = { shell: currentShell(), ui: isProd };
  const resolved = resolveDataDir();
  let listening: { url: string; port: number } | null = null;
  let handler: Fetch;
  if (resolved) {
    await claimDataDir(resolved.dir, claim);
    handler = await loadApp(resolved.dir);
  } else {
    console.log("nesev: no data dir chosen yet, serving the setup");
    handler = createSetupApp({
      isProd,
      hooks: {
        claim: (dir) => claimInstance(dir, { ...claim, ...listening }),
        release: (dir) => releaseInstance(dir),
        load: async () => {
          const chosen = resolveDataDir();
          if (!chosen) throw new Error("Datenordner nicht gefunden");
          handler = await loadApp(chosen.dir);
        },
      },
    }).fetch;
  }

  const ports = Array.isArray(port) ? port : [port];
  let server: Server<undefined> | null = null;
  for (const [i, p] of ports.entries()) {
    try {
      server = Bun.serve({
        port: p,
        hostname,
        // Bun's default (128 MB) would cut off "Backup einspielen" uploads with receipt photos; the routes set their own limits
        maxRequestBodySize: 4 * 1024 ** 3,
        fetch: (req: Request, s: Server<undefined>) => handler(req, s),
      });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || i === ports.length - 1) throw err;
      console.log(`nesev: port ${p} is taken, trying ${ports[i + 1] || "a free port"}`);
    }
  }
  const realPort = server!.port ?? ports[0]!;
  listening = { url: `http://${selfHost}:${realPort}`, port: realPort };
  process.env.PORT = String(realPort);
  if (resolved) publishInstance(resolved.dir, { ...claim, ...listening });
  console.log(`nesev ${isProd ? "server" : "API"} listening on ${listening.url}`);
  return { ...listening, setup: !resolved };
}

if (import.meta.main) {
  try {
    await startServer();
  } catch (err) {
    console.error(startupErrorMessage(err, Number(process.env.PORT ?? DEFAULT_PORT)));
    process.exit(1);
  }
}

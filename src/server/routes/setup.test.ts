import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig, resolveDataDir } from "../lib/data-location";
import { InstanceConflictError } from "../lib/instance";
import setup, { setSetupCompleteHook } from "./setup";

// The setup routes read NESEV_CONFIG_DIR at request time; nothing here opens a DB.
let root: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nesev-setup-"));
  saved = { NESEV_CONFIG_DIR: process.env.NESEV_CONFIG_DIR, NESEV_DATA_DIR: process.env.NESEV_DATA_DIR };
  process.env.NESEV_CONFIG_DIR = join(root, "cfg");
  delete process.env.NESEV_DATA_DIR;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  setSetupCompleteHook(null);
  rmSync(root, { recursive: true, force: true });
});

const post = (path: string, body: unknown) =>
  setup.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("POST /complete", () => {
  test("a new folder is resolved as the data dir by the time the app loads", async () => {
    const dir = join(root, "books");
    let resolvedInHook: ReturnType<typeof resolveDataDir> | undefined;
    setSetupCompleteHook(async () => {
      resolvedInHook = resolveDataDir();
    });
    const res = await post("/complete", { path: dir });
    expect(res.status).toBe(200);
    expect(resolvedInHook).toEqual({ dir, source: "config" });
    expect(existsSync(join(dir, "nesev.db"))).toBe(true);
  });

  test("stores the update-check choice", async () => {
    setSetupCompleteHook(async () => {});
    await post("/complete", { path: join(root, "books"), updateCheck: false });
    expect(readConfig(join(root, "cfg", "config.json")).updateCheck).toBe(false);
  });

  const owner = { pid: 1, url: "http://127.0.0.1:4100", port: 4100, version: "", shell: "", startedAt: "", ui: true };
  const cfgFile = () => join(root, "cfg", "config.json");
  /** hooks whose claim fails for `busyDir` (another nesev owns it) and that record what happened */
  function recordingHooks(busyDir: string) {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setSetupCompleteHook({
      claim: async (dir) => {
        log.push(`claim ${dir}`);
        if (dir === busyDir) throw new InstanceConflictError(owner);
        await gate; // held open so a second request can race this one
      },
      release: (dir) => log.push(`release ${dir}`),
      load: async () => {
        log.push(`load ${resolveDataDir()?.dir}`);
      },
    });
    return { log, open: () => release() };
  }

  test("a folder another nesev owns → 409 with its message; nothing written, the setup stays open", async () => {
    const busy = join(root, "busy");
    mkdirSync(busy);
    const h = recordingHooks(busy);
    h.open();
    const res = await post("/complete", { path: busy });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("nesev läuft bereits mit diesem Datenordner auf http://127.0.0.1:4100");
    expect(existsSync(cfgFile())).toBe(false);
    expect(existsSync(join(busy, "nesev.db"))).toBe(false);
    expect((await post("/complete", { path: join(root, "other") })).status).toBe(200);
    expect(h.log).toEqual([`claim ${busy}`, `claim ${join(root, "other")}`, `load ${join(root, "other")}`]);
  });

  test("two concurrent requests: one completes, the other gets 409 and changes nothing", async () => {
    const h = recordingHooks("-");
    const first = post("/complete", { path: join(root, "a") });
    await Bun.sleep(20); // first is waiting in claim
    const second = await post("/complete", { path: join(root, "b") });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("Die Einrichtung läuft gerade.");
    expect(existsSync(join(root, "b"))).toBe(false);
    h.open();
    expect((await first).status).toBe(200);
    expect(readConfig(cfgFile()).dataDir).toBe(join(root, "a"));
    expect((await post("/complete", { path: join(root, "b") })).status).toBe(409); // set up now
  });

  test("loading fails → previous config restored, empty DB marker and claim removed, setup re-armed", async () => {
    mkdirSync(join(root, "cfg"), { recursive: true });
    writeFileSync(cfgFile(), JSON.stringify({ updateCheck: false }));
    const log: string[] = [];
    let fail = true;
    setSetupCompleteHook({
      claim: async () => {},
      release: (dir) => log.push(`release ${dir}`),
      load: async () => {
        if (fail) throw new Error("migration failed");
      },
    });
    const dir = join(root, "books");
    expect((await post("/complete", { path: dir })).status).toBe(500);
    expect(JSON.parse(readFileSync(cfgFile(), "utf8"))).toEqual({ updateCheck: false });
    expect(existsSync(join(dir, "nesev.db"))).toBe(false);
    expect(log).toEqual([`release ${dir}`]);
    fail = false;
    expect((await post("/complete", { path: dir })).status).toBe(200);
  });

  test("409 once set up, 400 for an unusable path", async () => {
    expect((await post("/complete", { path: join(root, "x") })).status).toBe(409);
    setSetupCompleteHook(async () => {});
    expect((await post("/complete", { path: "relative" })).status).toBe(400);
  });
});

describe("GET /status", () => {
  test("not configured → suggestions; configured folder gone → missingDataDir", async () => {
    let s = (await (await setup.request("/status")).json()) as { configured: boolean; missingDataDir: string | null };
    expect(s.configured).toBe(false);
    expect(s.missingDataDir).toBeNull();
    setSetupCompleteHook(async () => {});
    const dir = join(root, "books");
    await post("/complete", { path: dir });
    rmSync(dir, { recursive: true });
    s = (await (await setup.request("/status")).json()) as typeof s;
    expect(s).toMatchObject({ configured: false, missingDataDir: dir });
  });
});

describe("POST /restore", () => {
  const upload = (path: string, file: File) => {
    const form = new FormData();
    form.set("path", path);
    form.set("file", file);
    return setup.request("/restore", { method: "POST", body: form });
  };

  test("a folder another nesev owns → 409 before the backup is even read; nothing restored or configured", async () => {
    const busy = join(root, "busy");
    mkdirSync(busy);
    setSetupCompleteHook({
      claim: async () => {
        throw new InstanceConflictError({ pid: 1, url: "http://127.0.0.1:4100", port: 4100, version: "", shell: "", startedAt: "", ui: true });
      },
      release: () => {},
      load: async () => {},
    });
    const res = await upload(busy, new File(["nope"], "x.zip"));
    expect(res.status).toBe(409);
    expect(readdirSync(busy)).toEqual([]);
    expect(resolveDataDir()).toBeNull();
  });

  test("refuses a non-backup and a folder that already has data; nothing is configured", async () => {
    setSetupCompleteHook(async () => {});
    const res = await upload(join(root, "books"), new File(["nope"], "x.zip"));
    expect(res.status).toBe(422);
    expect(resolveDataDir()).toBeNull();

    const withData = join(root, "existing");
    await post("/complete", { path: withData });
    setSetupCompleteHook(async () => {});
    expect((await upload(withData, new File(["nope"], "x.zip"))).status).toBe(400);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimInstance,
  findLiveInstance,
  type InstanceInfo,
  InstanceConflictError,
  instanceFile,
  probeNesev,
  publishInstance,
  readInstance,
  releaseInstance,
  startupErrorMessage,
} from "./instance";

// Pure file + fake process/probe checks; the real processes are covered by src/cli/desktop.test.ts.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nesev-instance-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OTHER = 4242;
const SELF = 777;
const other = (over: Partial<InstanceInfo> = {}): InstanceInfo => ({
  pid: OTHER,
  url: "http://127.0.0.1:41000",
  port: 41000,
  version: "0.0.1",
  shell: "dev",
  startedAt: "2026-01-01T00:00:00.000Z",
  ui: true,
  ...over,
});
const put = (info: InstanceInfo) => writeFileSync(instanceFile(dir), JSON.stringify(info));
const deps = (o: { alive?: boolean; probe?: "nesev" | "other" | "none" | "timeout"; probeDir?: string | null } = {}) => ({
  selfPid: SELF,
  waitMs: 0,
  alive: () => o.alive ?? true,
  probe: async () => ({ state: o.probe ?? "nesev", dataDir: o.probeDir === undefined ? dir : o.probeDir }),
  sleep: async () => {},
});

describe("findLiveInstance", () => {
  test("live only when the pid is alive and its URL serves this data dir", async () => {
    expect(await findLiveInstance(dir, deps())).toBeNull(); // no file
    put(other());
    expect(await findLiveInstance(dir, deps())).toEqual(other());
    expect(await findLiveInstance(dir, deps({ alive: false }))).toBeNull(); // crashed
    expect(await findLiveInstance(dir, deps({ probe: "none" }))).toBeNull(); // pid reused, nothing listens
    expect(await findLiveInstance(dir, deps({ probe: "other" }))).toBeNull(); // port reused by another program
    expect(await findLiveInstance(dir, deps({ probeDir: "/elsewhere" }))).toBeNull(); // a nesev for another folder
    expect(await findLiveInstance(dir, deps({ probeDir: null }))).toBeNull(); // a nesev in setup mode
  });

  test("alive but not answering in time (busy event loop) is retried, then counts as live, never as stale", async () => {
    put(other());
    let probes = 0;
    const answersLater = await findLiveInstance(dir, {
      ...deps(),
      waitMs: 60_000,
      probe: async () => (++probes < 3 ? { state: "timeout", dataDir: null } : { state: "nesev", dataDir: dir }),
    });
    expect(probes).toBe(3);
    expect(answersLater).toEqual(other());
    expect(await findLiveInstance(dir, deps({ probe: "timeout" }))).toEqual(other()); // deadline passed: live
    expect(readInstance(dir)).toEqual(other());
  });

  test("ui: a dev server (API only) says so; older files without the field: everything but dev has a UI", async () => {
    expect(new InstanceConflictError(other({ ui: false, shell: "dev" })).message).toBe(
      "nesev läuft bereits als Entwicklungsserver mit diesem Datenordner (http://127.0.0.1:41000). Bitte zuerst beenden.",
    );
    const { ui: _, ...legacy } = other();
    writeFileSync(instanceFile(dir), JSON.stringify({ ...legacy, shell: "dev" }));
    expect(readInstance(dir)?.ui).toBe(false);
    writeFileSync(instanceFile(dir), JSON.stringify({ ...legacy, shell: "binary" }));
    expect(readInstance(dir)?.ui).toBe(true);
  });

  test("the own pid is never a conflict (bun --hot re-runs the entry in the same process)", async () => {
    put(other({ pid: SELF }));
    expect(await findLiveInstance(dir, deps())).toBeNull();
  });

  test("garbage is stale", async () => {
    writeFileSync(instanceFile(dir), "{not json");
    expect(await findLiveInstance(dir, deps())).toBeNull();
  });

  test("a claim without URL (starting) is waited for; still starting after the wait counts as live", async () => {
    put(other({ url: "", port: 0 }));
    let slept = 0;
    const live = await findLiveInstance(dir, {
      ...deps(),
      waitMs: 60_000,
      sleep: async () => {
        if (++slept === 3) put(other()); // it starts listening meanwhile
      },
    });
    expect(slept).toBe(3);
    expect(live?.url).toBe("http://127.0.0.1:41000");

    put(other({ url: "", port: 0 }));
    const starting = await findLiveInstance(dir, deps());
    expect(starting?.url).toBe("");
    expect(new InstanceConflictError(starting!).message).toContain("startet gerade");
  });
});

describe("claim / publish / release", () => {
  test("claim, then publish the real URL, release removes it", async () => {
    await claimInstance(dir, { shell: "desktop", ui: true }, deps());
    const claimed = readInstance(dir)!;
    expect(claimed).toMatchObject({ pid: SELF, url: "", port: 0, shell: "desktop" });
    publishInstance(dir, { url: "http://127.0.0.1:50123", port: 50123, shell: "desktop", ui: true }, SELF);
    expect(readInstance(dir)).toMatchObject({ pid: SELF, url: "http://127.0.0.1:50123", port: 50123, startedAt: claimed.startedAt });
    releaseInstance(dir, SELF);
    expect(readInstance(dir)).toBeNull();
  });

  test("a live owner → InstanceConflictError with its URL, its file untouched", async () => {
    put(other());
    const before = readFileSync(instanceFile(dir), "utf8");
    const err = await claimInstance(dir, { shell: "dev", ui: false }, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(InstanceConflictError);
    expect(err.message).toBe("nesev läuft bereits mit diesem Datenordner auf http://127.0.0.1:41000");
    expect(readFileSync(instanceFile(dir), "utf8")).toBe(before);
  });

  test("a stale file is replaced; the own file is refreshed", async () => {
    put(other());
    await claimInstance(dir, { shell: "dev", ui: false }, deps({ alive: false }));
    expect(readInstance(dir)?.pid).toBe(SELF);
    await claimInstance(dir, { shell: "dev", ui: false }, deps());
    expect(readInstance(dir)?.pid).toBe(SELF);
  });

  test("publish and release never touch another server's file", async () => {
    put(other());
    publishInstance(dir, { url: "http://127.0.0.1:1", port: 1, shell: "dev", ui: false }, SELF);
    releaseInstance(dir, SELF);
    expect(readInstance(dir)).toEqual(other());
  });
});

test("startupErrorMessage", () => {
  const inUse = Object.assign(new Error("in use"), { code: "EADDRINUSE" });
  expect(startupErrorMessage(new InstanceConflictError(other()))).toContain("läuft bereits");
  expect(startupErrorMessage(inUse, 4000)).toBe("Port 4000 ist schon belegt (anderes Programm). Anderer Port: --port N");
  expect(startupErrorMessage(new Error("boom"))).toBe("nesev konnte nicht starten: boom");
  const saved = process.env.NESEV_SHELL;
  process.env.NESEV_SHELL = "desktop"; // the app's user has no --port
  try {
    expect(startupErrorMessage(inUse, 3996)).toBe(
      "Port 3996 ist schon belegt (anderes Programm). Beende das Programm, das ihn verwendet, und versuche es erneut.",
    );
  } finally {
    if (saved === undefined) delete process.env.NESEV_SHELL;
    else process.env.NESEV_SHELL = saved;
  }
});

test("probeNesev: nothing listening = none, no answer in time = timeout", async () => {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); // accepts, never answers
  try {
    expect((await probeNesev(`http://127.0.0.1:${s.port}`, 300)).state).toBe("timeout");
  } finally {
    s.stop(true);
  }
  expect((await probeNesev(`http://127.0.0.1:${s.port}`, 300)).state).toBe("none");
});

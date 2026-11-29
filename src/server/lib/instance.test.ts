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
  ...over,
});
const put = (info: InstanceInfo) => writeFileSync(instanceFile(dir), JSON.stringify(info));
const deps = (o: { alive?: boolean; probe?: "nesev" | "other" | "none"; probeDir?: string | null } = {}) => ({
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
    await claimInstance(dir, { shell: "desktop" }, deps());
    const claimed = readInstance(dir)!;
    expect(claimed).toMatchObject({ pid: SELF, url: "", port: 0, shell: "desktop" });
    publishInstance(dir, { url: "http://127.0.0.1:50123", port: 50123, shell: "desktop" }, SELF);
    expect(readInstance(dir)).toMatchObject({ pid: SELF, url: "http://127.0.0.1:50123", port: 50123, startedAt: claimed.startedAt });
    releaseInstance(dir, SELF);
    expect(readInstance(dir)).toBeNull();
  });

  test("a live owner → InstanceConflictError with its URL, its file untouched", async () => {
    put(other());
    const before = readFileSync(instanceFile(dir), "utf8");
    const err = await claimInstance(dir, { shell: "dev" }, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(InstanceConflictError);
    expect(err.message).toBe("nesev läuft bereits mit diesem Datenordner auf http://127.0.0.1:41000");
    expect(readFileSync(instanceFile(dir), "utf8")).toBe(before);
  });

  test("a stale file is replaced; the own file is refreshed", async () => {
    put(other());
    await claimInstance(dir, { shell: "dev" }, deps({ alive: false }));
    expect(readInstance(dir)?.pid).toBe(SELF);
    await claimInstance(dir, { shell: "dev" }, deps());
    expect(readInstance(dir)?.pid).toBe(SELF);
  });

  test("publish and release never touch another server's file", async () => {
    put(other());
    publishInstance(dir, { url: "http://127.0.0.1:1", port: 1, shell: "dev" }, SELF);
    releaseInstance(dir, SELF);
    expect(readInstance(dir)).toEqual(other());
  });
});

test("startupErrorMessage", () => {
  expect(startupErrorMessage(new InstanceConflictError(other()))).toContain("läuft bereits");
  expect(startupErrorMessage(Object.assign(new Error("in use"), { code: "EADDRINUSE" }), 4000)).toContain("Port 4000 ist schon belegt");
  expect(startupErrorMessage(new Error("boom"))).toBe("nesev konnte nicht starten: boom");
});

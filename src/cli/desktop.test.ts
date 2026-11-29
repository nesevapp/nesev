import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DESKTOP_PORT, desktopPorts, rememberedDesktopPort } from "./main";
import { appBundleOf } from "./update";

// `nesev desktop` and the data-dir lock with real server processes (from source), each on its own temp data/config dir,
// a free port and a dead NESEV_API_URL. Only processes started here are stopped, by their handle.

const ROOT = resolve(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "nesev-desktop-"));
const procs = new Set<Bun.Subprocess<"pipe", "pipe", "pipe">>();
afterAll(async () => {
  for (const p of procs) p.kill();
  await Promise.all([...procs].map((p) => p.exited));
  rmSync(root, { recursive: true, force: true });
});

function env(o: { dataDir?: string; configDir: string }): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) e[k] = v;
  for (const k of ["PORT", "NESEV_DATA_DIR", "NESEV_SHELL", "NESEV_SERVICE", "NESEV_HOST", "NODE_ENV"]) delete e[k];
  return {
    ...e,
    NESEV_CONFIG_DIR: o.configDir,
    NESEV_API_URL: "http://127.0.0.1:9",
    NESEV_UPDATE_CHECK: "0",
    ...(o.dataDir ? { NESEV_DATA_DIR: o.dataDir } : {}),
  };
}

function spawn(args: string[], o: { dataDir?: string; configDir: string }) {
  const p = Bun.spawn([process.execPath, "src/cli/main.ts", ...args], { cwd: ROOT, env: env(o), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  procs.add(p);
  let out = "";
  const reader = p.stdout.getReader();
  const decoder = new TextDecoder();
  /** the first stdout line starting with one of the protocol tags */
  const line = async (timeoutMs = 30_000): Promise<{ tag: string; data: Record<string, unknown> }> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = out.match(/^(NESEV_READY|NESEV_ERROR) (.*)$/m);
      if (m) return { tag: m[1]!, data: JSON.parse(m[2]!) };
      if (Date.now() > deadline) throw new Error(`no protocol line; stdout: ${out}`);
      const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
      if (!chunk || chunk.done) {
        if (chunk?.done) throw new Error(`exited without protocol line; stdout: ${out}; stderr: ${await new Response(p.stderr).text()}`);
        continue;
      }
      out += decoder.decode(chunk.value);
    }
  };
  return { p, line, stdout: () => out };
}

const freshDirs = (name: string) => {
  const dataDir = join(root, name, "data");
  const configDir = join(root, name, "cfg");
  mkdirSync(dataDir, { recursive: true });
  return { dataDir, configDir };
};

async function freePort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

describe("nesev desktop", () => {
  const a = freshDirs("a");
  let first: ReturnType<typeof spawn>;
  let url = "";

  test("port 0 → ready line with the real port; server.json written; the URL answers", async () => {
    first = spawn(["desktop", "--port", "0"], a);
    const { tag, data } = await first.line();
    expect(tag).toBe("NESEV_READY");
    expect(data).toMatchObject({ pid: first.p.pid, attached: false, setup: false });
    url = data.url as string;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(url.endsWith(":0")).toBe(false);
    const info = JSON.parse(readFileSync(join(a.dataDir, "server.json"), "utf8"));
    expect(info).toMatchObject({ pid: first.p.pid, url, port: Number(url.split(":")[2]), shell: "desktop" });
    const status = await (await fetch(`${url}/api/setup/status`)).json();
    expect(status).toMatchObject({ configured: true, dataDir: a.dataDir });
    const update = await (await fetch(`${url}/api/update`)).json();
    expect(update.install).toBe("desktop");
  }, 40_000);

  test("a second desktop process for the same data dir attaches and exits 0", async () => {
    const second = spawn(["desktop", "--port", "0"], a);
    const { tag, data } = await second.line();
    expect(tag).toBe("NESEV_READY");
    expect(data).toEqual({ url, pid: first.p.pid, attached: true, setup: false });
    expect(await second.p.exited).toBe(0);
    expect(JSON.parse(readFileSync(join(a.dataDir, "server.json"), "utf8")).pid).toBe(first.p.pid);
  }, 40_000);

  test("nesev start for the same data dir refuses with the German message", async () => {
    const start = spawn(["start", "--port", String(await freePort())], a);
    expect(await start.p.exited).toBe(1);
    expect(await new Response(start.p.stderr).text()).toContain(`nesev läuft bereits mit diesem Datenordner auf ${url}`);
  }, 40_000);

  test("a setup-mode server can't take a folder a live instance owns", async () => {
    const configDir = join(root, "setup", "cfg");
    const setup = spawn(["desktop", "--port", "0"], { configDir });
    const { data } = await setup.line();
    expect(data).toMatchObject({ attached: false, setup: true, pid: setup.p.pid });
    const complete = (path: string) =>
      fetch(`${data.url}/api/setup/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    const res = await complete(a.dataDir);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(`nesev läuft bereits mit diesem Datenordner auf ${url}`);
    expect(existsSync(join(configDir, "config.json"))).toBe(false);
    // another folder works, and is then claimed by this server
    const own = join(root, "setup", "books");
    expect((await complete(own)).status).toBe(200);
    expect(JSON.parse(readFileSync(join(own, "server.json"), "utf8"))).toMatchObject({ pid: setup.p.pid, url: data.url });
    setup.p.stdin.end();
    expect(await setup.p.exited).toBe(0);
    expect(existsSync(join(own, "server.json"))).toBe(false);
  }, 60_000);

  test("stdin EOF → clean exit, server.json removed", async () => {
    first.p.stdin.end();
    expect(await first.p.exited).toBe(0);
    expect(existsSync(join(a.dataDir, "server.json"))).toBe(false);
  }, 20_000);

  test("a stale server.json (crashed instance) is overwritten", async () => {
    const dead = Bun.spawnSync(["true"]).pid; // exited: its pid is free
    writeFileSync(join(a.dataDir, "server.json"), JSON.stringify({ pid: dead, url: url, port: 1, version: "0", shell: "desktop", startedAt: "" }));
    const again = spawn(["desktop", "--port", "0"], a);
    const { data } = await again.line();
    expect(data).toMatchObject({ attached: false, pid: again.p.pid });
    expect(JSON.parse(readFileSync(join(a.dataDir, "server.json"), "utf8")).pid).toBe(again.p.pid);
    again.p.kill("SIGTERM");
    expect(await again.p.exited).toBe(143);
    expect(existsSync(join(a.dataDir, "server.json"))).toBe(false);
  }, 40_000);

  test("--port N in use → NESEV_ERROR, exit 1", async () => {
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
    try {
      const b = freshDirs("b");
      const busy = spawn(["desktop", "--port", String(blocker.port)], b);
      const { tag, data } = await busy.line();
      expect(tag).toBe("NESEV_ERROR");
      expect(data.message).toContain(`Port ${blocker.port} ist schon belegt`);
      expect(await busy.p.exited).toBe(1);
      expect(existsSync(join(b.dataDir, "server.json"))).toBe(false);
    } finally {
      blocker.stop(true);
    }
  }, 40_000);
});

describe("stable desktop port (the web view's storage is per origin incl. port)", () => {
  test("default 3997, else a remembered fallback, then a free port", () => {
    expect(desktopPorts(null)).toEqual([DESKTOP_PORT, 0]);
    expect(desktopPorts(41234)).toEqual([41234, 0]);
    expect(rememberedDesktopPort(41234)).toBe(41234);
    for (const bad of [0, 80, 70000, 1.5, "41234", null, undefined]) expect(rememberedDesktopPort(bad)).toBeNull();
  });

  test("a taken port falls back to a free one, which is remembered and used again next launch", async () => {
    const dirs = freshDirs("port");
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
    const configFile = join(dirs.configDir, "config.json");
    mkdirSync(dirs.configDir, { recursive: true });
    writeFileSync(configFile, JSON.stringify({ desktopPort: blocker.port }));
    let fallback = 0;
    try {
      const one = spawn(["desktop"], dirs);
      const { data } = await one.line();
      fallback = Number((data.url as string).split(":")[2]);
      expect(fallback).not.toBe(blocker.port);
      expect(JSON.parse(readFileSync(configFile, "utf8")).desktopPort).toBe(fallback);
      one.p.stdin.end();
      expect(await one.p.exited).toBe(0);
    } finally {
      blocker.stop(true);
    }
    const two = spawn(["desktop"], dirs);
    expect((await two.line()).data.url).toBe(`http://127.0.0.1:${fallback}`);
    two.p.stdin.end();
    expect(await two.p.exited).toBe(0);
    expect(JSON.parse(readFileSync(configFile, "utf8")).desktopPort).toBe(fallback);
  }, 60_000);
});

describe("inside the desktop app", () => {
  test("appBundleOf", () => {
    expect(appBundleOf("/Applications/nesev.app/Contents/MacOS/nesev")).toBe("/Applications/nesev.app");
    expect(appBundleOf("/Users/x/Apps/My Tools.app/Contents/Resources/bin/nesev")).toBe("/Users/x/Apps/My Tools.app");
    expect(appBundleOf("/Users/x/.local/bin/nesev")).toBeNull();
    expect(appBundleOf("/Users/x/app/Contents/nesev")).toBeNull();
  });

  test("nesev update, uninstall and service install refuse to run", async () => {
    const dirs = freshDirs("upd");
    for (const cmd of [["update"], ["uninstall"], ["service", "install", "--dry-run"]]) {
      const p = Bun.spawnSync([process.execPath, "src/cli/main.ts", ...cmd], { cwd: ROOT, env: { ...env(dirs), NESEV_SHELL: "desktop" } });
      expect(p.exitCode).toBe(2);
      expect(p.stderr.toString()).toContain("Desktop-App");
    }
  }, 20_000);
});

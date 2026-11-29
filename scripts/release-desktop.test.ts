import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildLatestJson, changelogSection, checkLatestJson, dmgName, updaterName, updaterUrl, verifyUpdaterSignature } from "./release-desktop";

const TAURI = resolve(import.meta.dir, "../node_modules/.bin/tauri");

describe("release-desktop", () => {
  test("stable asset names", () => {
    expect(dmgName("0.2.0", "aarch64")).toBe("nesev_0.2.0_aarch64.dmg");
    expect(dmgName("0.2.0", "x64")).toBe("nesev_0.2.0_x64.dmg");
    expect(updaterName("x64")).toBe("nesev_x64.app.tar.gz");
    expect(updaterUrl("v0.2.0", "aarch64")).toBe("https://github.com/nesevapp/nesev/releases/download/v0.2.0/nesev_aarch64.app.tar.gz");
  });

  test("changelogSection takes the version's section only", () => {
    const log = "# Changelog\n\n## [Unreleased]\n\n## [0.2.0] – 2026-12-01\n\n### Added\n\n- Thing\n\n## [0.1.9] – x\n\n- old\n";
    expect(changelogSection(log, "0.2.0")).toBe("### Added\n\n- Thing");
    expect(changelogSection(log, "0.1.9")).toBe("- old");
    expect(changelogSection(log, "9.9.9")).toBeNull();
  });

  test("latest.json in Tauri's static format, checked against the release files", () => {
    const latest = buildLatestJson({
      version: "0.2.0",
      tag: "v0.2.0",
      notes: "- Thing",
      date: new Date("2026-12-01T10:00:00Z"),
      signatures: { aarch64: "SIGA\n", x64: "SIGX" },
    });
    expect(latest).toEqual({
      version: "0.2.0",
      notes: "- Thing",
      pub_date: "2026-12-01T10:00:00.000Z",
      platforms: {
        "darwin-aarch64": { signature: "SIGA", url: "https://github.com/nesevapp/nesev/releases/download/v0.2.0/nesev_aarch64.app.tar.gz" },
        "darwin-x86_64": { signature: "SIGX", url: "https://github.com/nesevapp/nesev/releases/download/v0.2.0/nesev_x64.app.tar.gz" },
      },
    });
    const files = new Map([
      ["nesev_aarch64.app.tar.gz", ""],
      ["nesev_aarch64.app.tar.gz.sig", "SIGA\n"],
      ["nesev_x64.app.tar.gz", ""],
      ["nesev_x64.app.tar.gz.sig", "SIGX"],
    ]);
    const o = { version: "0.2.0", tag: "v0.2.0", arches: ["aarch64", "x64"] as const, files };
    expect(checkLatestJson(JSON.parse(JSON.stringify(latest)), { ...o, arches: [...o.arches] })).toEqual([]);

    files.set("nesev_x64.app.tar.gz.sig", "OTHER");
    files.delete("nesev_aarch64.app.tar.gz");
    expect(checkLatestJson(latest, { ...o, arches: [...o.arches], tag: "v0.2.1" })).toEqual([
      expect.stringContaining("aarch64: url"),
      "aarch64: nesev_aarch64.app.tar.gz is not among the release files",
      expect.stringContaining("x64: url"),
      "x64: signature ≠ nesev_x64.app.tar.gz.sig",
    ]);
  });

  test("updater signatures are checked against the app's pubkey (throwaway keys made here)", () => {
    const dir = mkdtempSync(join(tmpdir(), "nesev-sig-"));
    try {
      const env = { ...process.env };
      for (const k of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PATH", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]) delete env[k];
      const run = (args: string[]) => {
        const r = spawnSync(TAURI, args, { encoding: "utf8", env });
        if (r.status !== 0) throw new Error(r.stderr);
      };
      for (const k of ["a", "b"]) run(["signer", "generate", "--ci", "-p", "pw", "-w", join(dir, `${k}.key`)]);
      const file = join(dir, "nesev.app.tar.gz");
      writeFileSync(file, "the app archive");
      run(["signer", "sign", "-f", join(dir, "a.key"), "-p", "pw", file]);
      const data = new Uint8Array(readFileSync(file));
      const sig = readFileSync(`${file}.sig`, "utf8");
      const pubA = readFileSync(join(dir, "a.key.pub"), "utf8");
      const pubB = readFileSync(join(dir, "b.key.pub"), "utf8");
      expect(verifyUpdaterSignature(data, sig, pubA)).toBeNull();
      expect(verifyUpdaterSignature(new TextEncoder().encode("tampered"), sig, pubA)).toBe("signature doesn't match the file");
      expect(verifyUpdaterSignature(data, sig, pubB)).toContain("another key");
      // the .sig is base64 of a minisign file: untrusted comment, signature, trusted comment, global signature
      const lines = Buffer.from(sig, "base64").toString("utf8").split("\n");
      const reencode = (l: string[]) => Buffer.from(l.join("\n")).toString("base64");
      const comment = [...lines];
      comment[2] = `${comment[2]} (edited)`;
      expect(verifyUpdaterSignature(data, reencode(comment), pubA)).toBe("global signature doesn't match the trusted comment");
      const global = [...lines];
      const g = Buffer.from(global[3]!, "base64");
      g[0] = g[0]! ^ 0xff;
      global[3] = g.toString("base64");
      expect(verifyUpdaterSignature(data, reencode(global), pubA)).toBe("global signature doesn't match the trusted comment");
      expect(verifyUpdaterSignature(data, reencode(lines.slice(0, 2)), pubA)).toBe("trusted comment missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

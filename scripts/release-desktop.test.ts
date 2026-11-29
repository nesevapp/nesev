import { describe, expect, test } from "bun:test";
import { buildLatestJson, changelogSection, checkLatestJson, dmgName, updaterName, updaterUrl } from "./release-desktop";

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
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test helper: validates annual returns against the BMF schemas. The XSDs aren't in the repo (bmf.gv.at content, see
// tax-xml.test.ts); they are downloaded on first use from bmf.gv.at → FinanzOnline → Informationen für Softwarehersteller →
// Jahreserklärungen into the same cache dir. Offline or without
// xmllint: null (skipped, with a warning); in CI that is an error, or a missing schema would look like a passed check.

const XSD_URLS: Record<number, string> = {
  2025: "https://www.bmf.gv.at/dam/jcr:7206213b-d350-4799-b630-48de1b2f82b4/BMF_XSD_Jahreserklaerungen_2025.2025-11-21-10-09-45.xsd",
  2026: "https://www.bmf.gv.at/dam/jcr:851bfd37-75d3-499c-90f5-14801bbde8c0/BMF_XSD_Jahreserklaerungen_2026.2026-11-04-13-45-06.xsd",
};
const DIR = process.env.NESEV_FINANZONLINE_XSD_DIR ?? join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "nesev", "finanzonline");
const fileOf = (year: number) => join(DIR, `Jahreserklaerungen_${year}.xsd`);

async function fetchXsds(): Promise<boolean> {
  try {
    if (!Bun.which("xmllint")) throw new Error("xmllint missing");
    mkdirSync(DIR, { recursive: true });
    for (const [year, url] of Object.entries(XSD_URLS)) {
      const file = fileOf(Number(year));
      if (existsSync(file)) continue;
      const get = () => fetch(url, { signal: AbortSignal.timeout(15_000) });
      const res = await get().catch(get); // one retry: a failed download fails CI
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!res.ok || !new TextDecoder().decode(bytes.subarray(0, 300)).includes("<xs:schema")) throw new Error(`${url}: HTTP ${res.status}`);
      writeFileSync(file, bytes);
    }
    return true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(`[annual returns] BMF schemas not available, skipping schema validation (${e instanceof Error ? e.message : e})`);
    return false;
  }
}

// while the module loads, not in the first test: a download can take longer than the test timeout
const ready = await fetchXsds();

/** xmllint --schema for one or many files of a year: "ok", the messages, or null when it can't run. */
export async function validateAnnual(year: number, xml: string | string[]): Promise<string | null> {
  if (!ready) return null;
  const dir = mkdtempSync(join(tmpdir(), "nesev-annual-"));
  try {
    const files = [xml].flat().map((x, i) => {
      const file = join(dir, `${i}.xml`);
      writeFileSync(file, x, "latin1");
      return file;
    });
    const res = Bun.spawnSync(["xmllint", "--noout", "--schema", fileOf(year), ...files]);
    return res.exitCode === 0 ? "ok" : res.stderr.toString().replace(/^.* validates$\n?/gm, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_OCR_SETTINGS, type OcrSettings, type ReceiptFields, separateOriginalAmount } from "../../../shared/receipts";
import { EVAL_TODAY, OWN, RECEIPTS, type ReceiptCase } from "./receipts";
import { formatMisses, formatTotals, keyFieldsRight, median, type ReceiptScore, scoreReceipt, totals } from "./score";

// bun run eval:receipts – runs the receipt analysis (the real analyzeReceipt, in-memory DB) on invented receipts and
// scores every field against the ground truth (receipts.ts). Its own llama-server, stopped at the end; its own temp data
// dir (only the compiled OCR helper goes there). Three variants: rules alone, model alone, the full pipeline.

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string" },
    "llama-server": { type: "string", default: "" },
    "rules-only": { type: "boolean", default: false },
    runs: { type: "string", default: "1" },
    filter: { type: "string" },
    json: { type: "string" },
    rescore: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

if (flags.help || (!flags.model && !flags["rules-only"] && !flags.rescore)) {
  console.log(`bun run eval:receipts --model <gguf> [--llama-server <path>] [--runs N] [--filter <id|tag>[,…]] [--json <file>]
bun run eval:receipts --rules-only [--filter …] [--json <file>]
bun run eval:receipts --rescore <file.json>…     score stored runs again with the current ground truth`);
  process.exit(flags.help ? 0 : 2);
}

type Variant = "rules" | "model" | "full";
interface StoredResult {
  id: string;
  run: number;
  /** analyzeReceipt with the model, without the server start */
  ms: number | null;
  /** model step failed: the full result is then rules only */
  error: string;
  warnings: string[];
  text: string;
  /** the model's answer as sent */
  answer: unknown;
  fields: Partial<Record<Variant, ReceiptFields>>;
  scores: Partial<Record<Variant, ReceiptScore>>;
}

const caseOf = (id: string) => RECEIPTS.find((c) => c.id === id);
function scoreAll(fields: StoredResult["fields"], c: ReceiptCase): StoredResult["scores"] {
  return Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, scoreReceipt(c.truth, f)]));
}

function summary(results: readonly StoredResult[]) {
  const scoresOf = (v: Variant) => results.flatMap((r) => r.scores[v] ?? []);
  const variants = Object.fromEntries((["rules", "model", "full"] as const).filter((v) => scoresOf(v).length).map((v) => [v, totals(scoresOf(v))]));
  const ms = results.flatMap((r) => r.ms ?? []);
  return { variants, secondsMedian: round(median(ms) / 1000), secondsMean: round(ms.reduce((s, x) => s + x, 0) / Math.max(1, ms.length) / 1000), modelErrors: results.filter((r) => r.error).length };
}
const round = (n: number) => Math.round(n * 100) / 100;

function report(results: readonly StoredResult[]) {
  const s = summary(results);
  const shown: Variant = results.some((r) => r.scores.full) ? "full" : "rules";
  console.log(`\nNot right (${shown}):\n${results.flatMap((r) => formatMisses(`${r.id} #${r.run}`, r.scores[shown]!)).join("\n") || "  –"}`);
  console.log(`\n${formatTotals(s.variants)}`);
  if (s.secondsMedian) console.log(`\n${s.secondsMedian} s per receipt (median), ${s.secondsMean} s (mean); model errors: ${s.modelErrors}`);
}

if (flags.rescore) {
  for (const file of positionals) {
    const stored = JSON.parse(readFileSync(file, "utf8")) as { results: StoredResult[] };
    for (const r of stored.results) {
      const c = caseOf(r.id);
      if (!c) throw new Error(`${file}: unknown receipt ${r.id}`);
      r.scores = scoreAll(r.fields, c);
    }
    console.log(`\n=== ${file}`);
    report(stored.results);
    writeFileSync(file, JSON.stringify({ ...stored, rescored: new Date().toISOString(), summary: summary(stored.results) }, null, 2));
  }
  process.exit(0);
}

const wanted = flags.filter?.split(",").map((s) => s.trim());
const cases = RECEIPTS.filter((c) => !wanted || wanted.some((w) => w === c.id || c.tags.includes(w)));
if (!cases.length) {
  console.error(`No receipt matches --filter ${flags.filter}. Ids: ${RECEIPTS.map((c) => c.id).join(", ")}`);
  process.exit(2);
}

// The data dir is resolved when the server modules are imported: point it away from the user's first.
const dir = mkdtempSync(join(tmpdir(), "nesev-eval-receipts-"));
process.env.NESEV_DATA_DIR = join(dir, "data");
process.env.NESEV_CONFIG_DIR = join(dir, "cfg");
process.env.NESEV_API_URL = "http://127.0.0.1:9";
mkdirSync(process.env.NESEV_DATA_DIR);
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const { createTestDb } = await import("../../db/client");
const { analyzeReceipt, defaultTools } = await import("../../services/receipt-pipeline");
const { extractFields } = await import("../../services/receipt-llm");
const { llamaConfigFor } = await import("../../services/receipt-llama");
const { LlamaServerManager, defaultDeps, installExitHandlers } = await import("../../lib/llama/server");
const { LlamaLease } = await import("../../lib/llama/lease");
const { ensureHelper, runHelper } = await import("../../lib/ocr/helper");
const { textPdf } = await import("./pdf");

/** The receipt as a file, plus the tools that deliver its text (the real ones for real files). */
async function prepare(c: ReceiptCase) {
  const { input } = c;
  const file = (ext: string, data: string | Uint8Array) => {
    const path = join(dir, `${c.id}.${ext}`);
    writeFileSync(path, data);
    return path;
  };
  const unused = async () => {
    throw new Error("not expected for this receipt");
  };
  if (input.kind === "eml") return { file: file("eml", input.source), tools: { pdfText: unused, ocr: unused, pageImages: unused } };
  if (input.kind === "pdf_text") {
    return { file: file("pdf", "%PDF-1.4\n"), tools: { pdfText: async () => ({ pageCount: input.pages.length, pages: [...input.pages] }), ocr: unused, pageImages: unused } };
  }
  if (input.kind === "ocr") {
    const text = input.text;
    return { file: file("jpg", "image"), tools: { pdfText: unused, ocr: async () => ({ text, source: "vision" as const, pageCount: 1, warnings: [] }), pageImages: unused } };
  }
  const pdf = file("pdf", textPdf(input.lines));
  if (!input.image) return { file: pdf, tools: defaultTools };
  const out = join(dir, `${c.id}-pages`);
  mkdirSync(out);
  const rendered = await runHelper<{ files: string[] }>(["render", pdf, out, "--dpi", "150", "--max-pages", "1"]);
  return { file: rendered.files[0]!, tools: defaultTools };
}

const settings: OcrSettings = { ...DEFAULT_OCR_SETTINGS, llamaServerPath: flags["llama-server"], llamaModelPath: flags.model ? resolve(flags.model) : "" };
const manager = new LlamaServerManager(defaultDeps(null));
installExitHandlers();
const lease = new LlamaLease(manager);
const results: StoredResult[] = [];
let serverStartMs: number | null = null;
let exitCode = 0;
try {
  // compiled before anything is timed
  if (cases.some((c) => c.input.kind === "pdf")) await ensureHelper();
  const files = new Map<string, Awaited<ReturnType<typeof prepare>>>();
  for (const c of cases) files.set(c.id, await prepare(c));
  const db = createTestDb();
  if (flags.model) {
    serverStartMs = await lease.run("ocr", llamaConfigFor(settings), async (server) => server.startMs);
    console.log(`Model ${basename(flags.model)}, server start ${(serverStartMs / 1000).toFixed(1)} s, ${cases.length} receipt(s) × ${flags.runs} run(s)\n`);
  }
  for (let run = 1; run <= Math.max(1, Number(flags.runs) || 1); run++) {
    for (const c of cases) {
      const input = { ...files.get(c.id)!, context: OWN, db, today: EVAL_TODAY };
      const rules = await analyzeReceipt({ ...input, settings: { ...settings, llmEnabled: false } });
      const r: StoredResult = { id: c.id, run, ms: null, error: "", warnings: rules.result.warnings, text: rules.text, answer: null, fields: { rules: rules.result.fields }, scores: {} };
      if (flags.model) {
        // keep the one answer, so "model alone" scores exactly what went into the full result
        let body = "";
        const t0 = performance.now();
        const full = await analyzeReceipt({
          ...input,
          settings,
          llama: lease,
          fetchFn: async (url, init) => {
            const res = await fetch(url, init);
            body = await res.clone().text();
            return res;
          },
        });
        r.ms = Math.round(performance.now() - t0);
        r.error = full.error;
        r.warnings = full.result.warnings;
        r.fields.full = full.result.fields;
        const replay = await extractFields({ baseUrl: "", apiKey: "", model: "", text: full.text, context: OWN, fetchFn: async () => new Response(body) }).catch(() => null);
        r.answer = replay?.raw ?? body;
        r.fields.model = separateOriginalAmount(replay?.fields ?? {});
      }
      r.scores = scoreAll(r.fields, c);
      results.push(r);
      const shown = r.scores.full ?? r.scores.rules!;
      const misses = formatMisses("", shown);
      console.log(`${keyFieldsRight(shown) ? "ok  " : "MISS"} ${c.id} #${run}${r.ms === null ? "" : `  ${(r.ms / 1000).toFixed(1)} s`}  ${misses.length ? `${misses.length} field(s) not right` : ""}${r.error ? `  ERROR ${r.error}` : ""}`);
    }
  }
} catch (err) {
  console.error(`eval aborted: ${(err as Error).stack ?? err}`);
  exitCode = 1;
} finally {
  await manager.stop();
}

if (results.length) {
  report(results);
  if (flags.json) {
    const head = { model: flags.model ?? null, llamaServer: flags["llama-server"] || null, date: new Date().toISOString(), complete: exitCode === 0, serverStartMs };
    writeFileSync(flags.json, JSON.stringify({ ...head, summary: summary(results), results }, null, 2));
    console.log(`\nJSON: ${flags.json}`);
  }
}
process.exit(exitCode);

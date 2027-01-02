import type { ReceiptFields } from "../../../shared/receipts";
import type { Accept, ReceiptTruth, TaxRow } from "./receipts";

// Scoring of the receipt eval (pure; the runner is run.ts).

export const SCORED_FIELDS = [
  "supplierName",
  "supplierUid",
  "supplierInvoiceNumber",
  "issueDate",
  "dueDate",
  "currency",
  "amount",
  "taxLines",
  "vatTreatment",
  "category",
  "iban",
] as const;
export type ScoredField = (typeof SCORED_FIELDS)[number];

/** What has to be right for a receipt to be booked without corrections. */
export const KEY_FIELDS: readonly ScoredField[] = ["supplierName", "issueDate", "amount", "taxLines", "vatTreatment"];

/**
 * correct: an acceptable value, or rightly empty · wrong: another value · missing: no value although the receipt has one ·
 * hallucinated: a value although the receipt has none · na: not scored
 */
export type Verdict = "correct" | "wrong" | "missing" | "hallucinated" | "na";

export interface FieldScore {
  verdict: Verdict;
  /** what came out, short, null = nothing */
  got: string | null;
  want: string;
  confidence: number | null;
}
export type ReceiptScore = Record<ScoredField, FieldScore>;

/** „Alle übernehmen“ in the editor skips suggestions below this (confidenceLevel "low") */
export const TAKEN_OVER_FROM = 0.5;

// --- comparing ------------------------------------------------------------------------------------------------------

const LEGAL_FORMS = /(?<![\p{L}\d])(gesellschaft m\.?\s?b\.?\s?h\.?|ges\.?\s?m\.?\s?b\.?\s?h\.?|gmbh|e\.?\s?u\.?|e\.?\s?gen\.?|s\.?\s?r\.?\s?l\.?|sarl|inc\.?|ltd\.?|limited|ag|og|kg)(?![\p{L}\d])/giu;

export const nameKey = (name: string) => name.replace(LEGAL_FORMS, "").toLowerCase().replace(/[^\p{L}\d]/gu, "");
const idKey = (id: string) => id.toUpperCase().replace(/^(NR|NO)\b\.?/, "").replace(/[\s#:]/g, "");

const list = <T>(accept: Accept<T>): readonly (T | null)[] => (Array.isArray(accept) ? accept : [accept as T | null]);

function judge<T>(accept: Accept<T>, got: T | null | undefined, same: (a: T, b: T) => boolean): Verdict {
  const accepted = list(accept);
  const values = accepted.filter((a): a is T => a !== null);
  if (got === null || got === undefined) return accepted.includes(null) ? "correct" : "missing";
  if (values.some((v) => same(v, got))) return "correct";
  return values.length ? "wrong" : "hallucinated";
}

const cents = (n: number) => (n / 100).toFixed(2);
const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const rowsText = (rows: readonly TaxRow[]) => (rows.length ? rows.map(([bp, n, t, g]) => `${bp / 100}%: ${cents(n)}+${cents(t)}=${cents(g)}`).join(", ") : "no VAT");

function judgeTaxLines(truth: ReceiptTruth, got: readonly TaxRow[] | null): Verdict {
  if (truth.currency !== "EUR") return "na"; // nesev drops the rows of a foreign currency receipt
  const rows = (got ?? []).filter((r) => r[1] !== 0 || r[2] !== 0 || r[3] !== 0);
  if (!truth.taxLines.length) {
    // no VAT on the receipt: nothing, or 0 % rows that make the total
    if (!rows.length) return "correct";
    if (rows.some((r) => r[0] !== 0 || r[2] !== 0)) return "hallucinated";
    return near(rows.reduce((s, r) => s + r[3], 0), truth.amountCents) ? "correct" : "wrong";
  }
  if (!rows.length) return "missing";
  const sorted = (x: readonly TaxRow[]) => [...x].sort((a, b) => a[0] - b[0]);
  const want = sorted(truth.taxLines);
  const have = sorted(rows);
  return have.length === want.length && have.every((r, i) => r.every((v, k) => (k === 0 ? v === want[i]![0] : near(v, want[i]![k]!)))) ? "correct" : "wrong";
}

/** The total with its currency: a foreign amount offered as euros is wrong. */
function amountOf(f: ReceiptFields): { currency: string; cents: number } | null {
  if (f.originalAmount) return f.originalAmount.value;
  return f.grossCents ? { currency: "EUR", cents: f.grossCents.value } : null;
}

export function scoreReceipt(truth: ReceiptTruth, f: ReceiptFields): ReceiptScore {
  const amount = amountOf(f);
  const rows = f.taxLines?.value.map((r): TaxRow => [r.taxRateBp, r.netCents, r.taxCents, r.grossCents]) ?? null;
  const show = <T>(accept: Accept<T>) => list(accept).map((v) => (v === null ? "–" : String(v))).join(" | ");
  const field = (verdict: Verdict, got: string | null | undefined, want: string, confidence: number | undefined): FieldScore => ({
    verdict,
    got: got ?? null,
    want,
    confidence: confidence ?? null,
  });
  const str = (accept: Accept<string>, s: { value: string; confidence: number } | undefined, key: (v: string) => string) =>
    field(judge(accept, s?.value, (a, b) => key(a) === key(b)), s?.value, show(accept), s?.confidence);
  return {
    supplierName: str(truth.supplierName, f.supplierName, nameKey),
    supplierUid: str(truth.supplierUid, f.supplierUid, idKey),
    supplierInvoiceNumber: str(truth.supplierInvoiceNumber, f.supplierInvoiceNumber, idKey),
    issueDate: str(truth.issueDate, f.issueDate, (v) => v),
    dueDate: str(truth.dueDate, f.dueDate, (v) => v),
    currency: str(truth.currency, f.currency, (v) => v),
    amount: field(
      judge({ currency: truth.currency, cents: truth.amountCents }, amount, (a, b) => a.currency === b.currency && a.cents === b.cents),
      amount && `${cents(amount.cents)} ${amount.currency}`,
      `${cents(truth.amountCents)} ${truth.currency}`,
      (f.originalAmount ?? f.grossCents)?.confidence,
    ),
    taxLines: field(judgeTaxLines(truth, rows), rows && rowsText(rows), rowsText(truth.taxLines), f.taxLines?.confidence),
    vatTreatment: str(truth.vatTreatment, f.vatTreatment, (v) => v),
    category: str(truth.category, f.category, (v) => v),
    iban: str(truth.iban, f.iban, idKey),
  };
}

export const keyFieldsRight = (s: ReceiptScore) => KEY_FIELDS.every((k) => s[k].verdict === "correct" || s[k].verdict === "na");

// --- totals ---------------------------------------------------------------------------------------------------------

export interface Tally {
  correct: number;
  wrong: number;
  missing: number;
  hallucinated: number;
  /** scored fields */
  total: number;
}
const emptyTally = (): Tally => ({ correct: 0, wrong: 0, missing: 0, hallucinated: 0, total: 0 });
function count(t: Tally, v: Verdict) {
  if (v === "na") return;
  t[v]++;
  t.total++;
}

export interface VariantTotals extends Tally {
  correctPct: number;
  /** +1 correct, 0 missing, −1 wrong or hallucinated, as % of the scored fields: a wrong value costs more than none */
  weightedPct: number;
  /** wrong or hallucinated values the user takes over with „Alle übernehmen“ (confidence ≥ 0.5) */
  badTakenOver: number;
  receipts: number;
  keyFieldsRight: number;
  perField: Record<ScoredField, Tally>;
}

const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

export function totals(scores: readonly ReceiptScore[]): VariantTotals {
  const all = emptyTally();
  const perField = Object.fromEntries(SCORED_FIELDS.map((k) => [k, emptyTally()])) as Record<ScoredField, Tally>;
  let badTakenOver = 0;
  for (const s of scores) {
    for (const k of SCORED_FIELDS) {
      const { verdict, confidence } = s[k];
      count(all, verdict);
      count(perField[k], verdict);
      if ((verdict === "wrong" || verdict === "hallucinated") && (confidence ?? 0) >= TAKEN_OVER_FROM) badTakenOver++;
    }
  }
  return {
    ...all,
    correctPct: pct(all.correct, all.total),
    weightedPct: pct(all.correct - all.wrong - all.hallucinated, all.total),
    badTakenOver,
    receipts: scores.length,
    keyFieldsRight: scores.filter(keyFieldsRight).length,
    perField,
  };
}

export const median = (values: readonly number[]) => {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return !v.length ? 0 : v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
};

// --- output ---------------------------------------------------------------------------------------------------------

export function formatTotals(variants: Record<string, VariantTotals>): string {
  const names = Object.keys(variants);
  const line = (label: string, cell: (t: VariantTotals) => string) => `${label.padEnd(24)}${names.map((n) => cell(variants[n]!).padStart(16)).join("")}`;
  return [
    `${"".padEnd(24)}${names.map((n) => n.padStart(16)).join("")}`,
    line("correct fields", (t) => `${t.correct}/${t.total} ${t.correctPct}%`),
    line("weighted", (t) => `${t.weightedPct}%`),
    line("wrong / missing / hall.", (t) => `${t.wrong} / ${t.missing} / ${t.hallucinated}`),
    line("bad, taken over", (t) => String(t.badTakenOver)),
    line("key fields all right", (t) => `${t.keyFieldsRight}/${t.receipts}`),
    ...SCORED_FIELDS.map((k) => line(`  ${k}`, (t) => `${t.perField[k].correct}/${t.perField[k].total}`)),
  ].join("\n");
}

const MARK: Record<Verdict, string> = { correct: "ok", na: "ok", wrong: "WRONG", missing: "missing", hallucinated: "HALLUCINATED" };

/** One line per field that isn't right. */
export function formatMisses(id: string, s: ReceiptScore): string[] {
  return SCORED_FIELDS.filter((k) => s[k].verdict !== "correct" && s[k].verdict !== "na").map(
    (k) => `  ${id} ${k}: ${MARK[s[k].verdict]} ${s[k].got ?? "–"} (want ${s[k].want}${s[k].confidence === null ? "" : `, conf ${s[k].confidence}`})`,
  );
}

import { BRANCHES } from "./branches";
import { formatDate } from "./dates";
import type { TaxYearAnswers } from "./schemas/tax-year";
import { z } from "./schemas/zod";
import { ALLOWANCE_LABELS } from "./allowances";
import { e1Rows } from "./e1";
import { formatCents } from "./money";
import { parsePeriod, UVA_KZ } from "./tax-report";
import { u1Rows } from "./u1";
import type { YearEndReport, YearEndResult, YearEndRow } from "./year-end";

// Filed tax reports ("Als abgegeben markieren"): the figures frozen per filing and how they are compared. The lock
// itself (which change is refused) lives in src/server/services/tax-filings.ts.
//
// Every kind is flattened to `sections` of entries (key, label, cents). Two sets of figures are compared per entry, and
// only in sections the FROZEN figures have: a later version may add a section to a kind (e.g. "u1" for the year) without
// making older filings look changed. Kind "year" also has `answers`: what the form says apart from amounts, compared by
// value under the same rule.

export const TAX_FILING_KINDS = ["uva", "zm", "year"] as const;
export type TaxFilingKind = (typeof TAX_FILING_KINDS)[number];

export const TAX_FILING_KIND_LABELS: Record<TaxFilingKind, string> = {
  uva: "UVA",
  zm: "ZM",
  year: "Jahreserklärung",
};

/** "UVA 1. Quartal 2026", "Jahreserklärung 2025" */
export function filingName(kind: TaxFilingKind, periodKey: string): string {
  return `${TAX_FILING_KIND_LABELS[kind]} ${kind === "year" ? periodKey : (parsePeriod(periodKey)?.label ?? periodKey)}`;
}

const cents = z.number().int();
const entrySchema = z.object({ key: z.string(), label: z.string(), amountCents: cents });
export type FilingEntry = z.infer<typeof entrySchema>;

/** Fields are only ever added (optional), never renamed: old rows must stay readable. */
export const uvaFiguresSchema = z.object({
  version: z.literal(1),
  /** report option the UVA was filed with; the live figures are computed with the same one */
  euServicesIn021: z.boolean(),
  /** non-zero Kennzahlen and always KZ 095; taxCents null = the KZ has no tax column */
  lines: z.array(z.object({ kz: z.string(), label: z.string(), amountCents: cents, taxCents: cents.nullable() })),
});
export type UvaFigures = z.infer<typeof uvaFiguresSchema>;

export const zmFiguresSchema = z.object({
  version: z.literal(1),
  rows: z.array(z.object({ uid: z.string(), name: z.string(), amountCents: cents })),
  totalCents: cents,
});
export type ZmFigures = z.infer<typeof zmFiguresSchema>;

/** Sections of kind "year"; add new ones here and in yearFigures(). */
export const YEAR_SECTION_LABELS: Record<string, string> = {
  summary: "Ergebnis",
  e1a: "E1a",
  corrections: "E1a, steuerliche Korrekturen",
  categories: "Kategorien",
  // final values of the page „Jahresabschluss“ (shared/year-end.ts); absent for years nesev has no amounts for
  yearResult: "Jahresabschluss",
  yearE1a: "E1a laut Jahresabschluss",
  yearCorrections: "E1a Korrekturen laut Jahresabschluss",
  yearAllowances: "Gewinnfreibetrag",
  yearAssets: "Freibetrag je Anlage",
  u1: "U1",
  e1: "E1",
  answers: "Angaben",
};

/** `value` is compared, `text` is what it read like (German) when it was filed. */
const answerSchema = z.object({ key: z.string(), label: z.string(), value: z.string(), text: z.string() });
export type FilingAnswer = z.infer<typeof answerSchema>;

export const yearFiguresSchema = z.object({
  version: z.literal(1),
  sections: z.record(z.string(), z.array(entrySchema)),
  /** the decisive answers of the Jahresabschluss; absent in older filings and for years without amounts */
  answers: z.array(answerSchema).optional(),
});
export type YearFigures = z.infer<typeof yearFiguresSchema>;

// Figures from the reports. The server freezes them; the web app builds the same ones from the report on the page and
// sends them along, so that a filing never contains something the user hasn't seen.

type KzRow = { kz: string; label: string; amountCents: number };

export function uvaFigures(r: { euServicesIn021: boolean; lines: (KzRow & { taxCents: number | null })[] }): UvaFigures {
  return {
    version: 1,
    euServicesIn021: r.euServicesIn021,
    lines: r.lines
      .filter((l) => l.kz === "095" || l.amountCents !== 0 || (l.taxCents ?? 0) !== 0)
      .map((l) => ({ kz: l.kz, label: l.label, amountCents: l.amountCents, taxCents: l.taxCents })),
  };
}

export function zmFigures(r: { rows: { uid: string; clientNames: string[]; amountCents: number }[]; totalCents: number }): ZmFigures {
  return {
    version: 1,
    rows: r.rows.map((x) => ({ uid: x.uid, name: x.clientNames.join(", "), amountCents: x.amountCents })),
    totalCents: r.totalCents,
  };
}

/** A new section is added here: older filings don't have it and are compared without it. */
export function yearFigures(
  r: {
    incomeCents: number;
    expensesCents: number;
    profitCents: number;
    taxProfitCents: number;
    e1a: KzRow[];
    corrections: KzRow[];
    groups: { categories: { key: string; label: string; amountCents: number }[] }[];
  },
  yearEnd: YearEndResult,
  answers: TaxYearAnswers,
  u1: Parameters<typeof u1Rows>[0],
): YearFigures {
  const kzEntry = (k: KzRow) => ({ key: k.kz, label: `KZ ${k.kz} ${k.label}`, amountCents: k.amountCents });
  // the form E 1a-K (kz null) has no Kennzahlen here: its lines are told apart by their label
  const rowEntry = (k: YearEndRow) => (k.kz ? kzEntry({ ...k, kz: k.kz }) : { key: k.label, label: k.label, amountCents: k.amountCents });
  return {
    version: 1,
    sections: {
      summary: [
        { key: "income", label: "Einnahmen", amountCents: r.incomeCents },
        { key: "expenses", label: "Ausgaben", amountCents: r.expensesCents },
        { key: "profit", label: "Gewinn / Verlust laut EAR", amountCents: r.profitCents },
        { key: "taxProfit", label: "Steuerlicher Gewinn / Verlust", amountCents: r.taxProfitCents },
      ],
      e1a: r.e1a.map(kzEntry),
      corrections: r.corrections.map(kzEntry),
      categories: r.groups.flatMap((g) => g.categories.map((c) => ({ key: c.key, label: c.label, amountCents: c.amountCents }))),
      ...(yearEnd.supported ? yearEndSections(yearEnd, rowEntry) : {}),
      u1: u1Rows(u1).map(kzEntry),
      // the form E 1a-K leads to the same Kennzahl of the E 1
      ...(yearEnd.supported ? { e1: e1Rows(answers.incomeType, yearEnd.result.taxProfitCents).map(kzEntry) } : {}),
    },
    ...(yearEnd.supported ? { answers: yearAnswers(yearEnd, answers) } : {}),
  };
}

/**
 * What E 1a and E 1 say apart from amounts. Unanswered questions with a default (method, waiver, Mischbetrieb, whole
 * year) have the default's value, so confirming it later isn't a change. The others are frozen as „nicht beantwortet“.
 * Left out: the questions that only decide whether nesev can make the E 1 file (E1_GATES in shared/e1.ts). They are on
 * no form nesev fills, so they can still be answered after filing.
 */
function yearAnswers(r: YearEndReport, a: TaxYearAnswers): FilingAnswer[] {
  const open = { value: "", text: "nicht beantwortet" };
  const yesNo = (v: boolean | undefined) => (v ? { value: "yes", text: "Ja" } : { value: "no", text: "Nein" });
  // the rate of the Kleinunternehmerpauschalierung follows from the Branchenkennzahl
  const method = r.method === "basis" ? r.result.key : r.method;
  return [
    {
      key: "incomeType",
      label: "Art der Tätigkeit",
      ...(a.incomeType ? { value: a.incomeType, text: a.incomeType === "gewerbe" ? "Gewerblich (§ 23)" : "Freiberuflich (§ 22)" } : open),
    },
    { key: "branchCode", label: "Branchenkennzahl", ...(a.branchCode ? { value: a.branchCode, text: [a.branchCode, BRANCHES[a.branchCode]].filter(Boolean).join(" ") } : open) },
    { key: "mixedBusiness", label: "Mischbetrieb", ...yesNo(a.mixedBusiness) },
    { key: "period", label: "Wirtschaftsjahr", value: `${r.businessFrom}/${r.businessTo}`, text: `${formatDate(r.businessFrom)} – ${formatDate(r.businessTo)}` },
    { key: "profitMethod", label: "Gewinnermittlung", value: method, text: r.result.label },
    { key: "waiveBasicAllowance", label: "Verzicht auf den Grundfreibetrag", ...yesNo(a.waiveBasicAllowance) },
    { key: "noticeIncome", label: "Einnahmen laut Mitteilung § 109a (KZ 9050)", value: String(a.noticeIncomeCents ?? 0), text: formatCents(a.noticeIncomeCents ?? 0) },
    { key: "claimsStudy", label: "Arbeitszimmer", ...yesNo(a.claimsStudy && a.worksAtHome !== false) },
    { key: "employers", label: "Arbeitgeber (E 1)", ...(a.employers === undefined ? open : { value: String(a.employers), text: String(a.employers) }) },
  ];
}

function yearEndSections({ result: x }: YearEndReport, entry: (r: YearEndRow) => FilingEntry): YearFigures["sections"] {
  return {
    yearResult: [
      { key: "profit", label: "Gewinn / Verlust vor Korrekturen", amountCents: x.profitCents },
      { key: "corrected", label: "Gewinn / Verlust nach Korrekturen", amountCents: x.correctedProfitCents },
      { key: "final", label: "Steuerlicher Gewinn / Verlust laut Jahresabschluss", amountCents: x.taxProfitCents },
    ],
    yearE1a: [...x.income, ...x.expenses].map(entry),
    yearCorrections: x.corrections.map(entry),
    yearAllowances: x.allowances.map(entry),
    // the evidence for a later disposal (§ 10 Abs 7, § 11 Abs 6 EStG): services/tax-years.ts reads it back
    yearAssets: x.assetAllowances.map((g) => ({ key: String(g.assetId), label: `${g.number} ${g.name}: ${ALLOWANCE_LABELS[g.allowance]}`, amountCents: g.amountCents })),
  };
}

/** A ZM without a single row: nothing to report, "filing" it only confirms that. */
export const isEmptyZm = (kind: TaxFilingKind, figures: FilingFigures) => kind === "zm" && (figures as ZmFigures).rows.length === 0;

/** Same sections, entries, amounts and answers (labels don't matter)? */
export function sameFigures(kind: TaxFilingKind, a: FilingFigures, b: FilingFigures): boolean {
  const names = (f: FilingFigures) =>
    [...Object.keys(filingSections(kind, f)).sort(), ...((kind === "year" && (f as YearFigures).answers) || []).map((x) => `answer:${x.key}`)].join();
  return names(a) === names(b) && changedRows(compareFigures(kind, a, b)).length === 0;
}

export interface FilingFiguresByKind {
  uva: UvaFigures;
  zm: ZmFigures;
  year: YearFigures;
}
export type FilingFigures = FilingFiguresByKind[TaxFilingKind];
/** A kind with its figures: checking `kind` narrows `figures`. */
export type FiguresOfKind = { [K in TaxFilingKind]: { kind: K; figures: FilingFiguresByKind[K] } }[TaxFilingKind];

const FIGURES_SCHEMAS = { uva: uvaFiguresSchema, zm: zmFiguresSchema, year: yearFiguresSchema } as const;

/** Validates figures read from the DB; throws (ZodError) when the row is damaged. */
export function parseFigures<K extends TaxFilingKind>(kind: K, value: unknown): FilingFiguresByKind[K] {
  return FIGURES_SCHEMAS[kind].parse(value) as FilingFiguresByKind[K];
}

/** Frozen allowance of an asset acquired in the filed year (0 = none claimed); null = the filing doesn't say. */
export function filedAllowance(figures: YearFigures, assetId: number): number | null {
  const assets = figures.sections.yearAssets;
  return assets ? (assets.find((e) => e.key === String(assetId))?.amountCents ?? 0) : null;
}

/** Figures flattened to sections → entries. Keys are unique within a section. */
export function filingSections(kind: TaxFilingKind, figures: FilingFigures): Record<string, FilingEntry[]> {
  if (kind === "uva") {
    const f = figures as UvaFigures;
    return {
      kz: f.lines.flatMap((l) => [
        { key: l.kz, label: `KZ ${l.kz} ${l.label}`, amountCents: l.amountCents },
        ...(l.taxCents == null ? [] : [{ key: `${l.kz}:tax`, label: `KZ ${l.kz} Umsatzsteuer`, amountCents: l.taxCents }]),
      ]),
    };
  }
  if (kind === "zm") {
    const f = figures as ZmFigures;
    return {
      zm: [
        ...f.rows.map((r) => ({ key: r.uid || `?${r.name}`, label: [r.uid || "ohne UID", r.name].filter(Boolean).join(" · "), amountCents: r.amountCents })),
        { key: "total", label: "Summe", amountCents: f.totalCents },
      ],
    };
  }
  return (figures as YearFigures).sections;
}

export interface FilingComparisonRow {
  section: string;
  key: string;
  label: string;
  reportedCents: number;
  currentCents: number;
  changed: boolean;
  /** an answer instead of an amount (section "answers"): show these, the cents are 0 */
  text?: { reported: string; current: string };
}

/** Entry by entry, a missing entry counting as 0. Sections that `reported` doesn't have are ignored (see top of file). */
export function compareFigures(kind: TaxFilingKind, reported: FilingFigures, current: FilingFigures): FilingComparisonRow[] {
  const now = filingSections(kind, current);
  const rows: FilingComparisonRow[] = [];
  for (const [section, entries] of Object.entries(filingSections(kind, reported))) {
    const live = new Map((now[section] ?? []).map((e) => [e.key, e]));
    for (const e of entries) {
      const currentCents = live.get(e.key)?.amountCents ?? 0;
      live.delete(e.key);
      rows.push({ section, key: e.key, label: e.label, reportedCents: e.amountCents, currentCents, changed: currentCents !== e.amountCents });
    }
    for (const e of live.values()) {
      rows.push({ section, key: e.key, label: e.label, reportedCents: 0, currentCents: e.amountCents, changed: e.amountCents !== 0 });
    }
  }
  if (kind === "year") {
    const live = new Map((current as YearFigures).answers?.map((x) => [x.key, x]));
    for (const x of (reported as YearFigures).answers ?? []) {
      const c = live.get(x.key);
      rows.push({ section: "answers", key: x.key, label: x.label, reportedCents: 0, currentCents: 0, changed: c?.value !== x.value, text: { reported: x.text, current: c?.text ?? "–" } });
    }
  }
  return kind === "uva" ? rows.sort((a, b) => kzOrder(a.key) - kzOrder(b.key)) : rows;
}

/** form order (U 30), a tax column right after its base */
function kzOrder(key: string): number {
  const i = UVA_KZ.findIndex((k) => k.kz === key.split(":")[0]);
  return (i < 0 ? UVA_KZ.length : i) + (key.includes(":") ? 0.5 : 0);
}

export const changedRows = (rows: FilingComparisonRow[]) => rows.filter((r) => r.changed);

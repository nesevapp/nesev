import { z } from "./schemas/zod";
import { parsePeriod, UVA_KZ } from "./tax-report";

// Filed tax reports ("Als abgegeben markieren"): the figures frozen per filing and how they are compared. The lock
// itself (which change is refused) lives in src/server/services/tax-filings.ts.
//
// Every kind is flattened to `sections` of entries (key, label, cents). Two sets of figures are compared per entry, and
// only in sections the FROZEN figures have: a later version may add a section to a kind (e.g. "u1" for the year) without
// making older filings look changed.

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

/** Sections of kind "year"; add new ones (U1, E1) here and in yearFigures(). */
export const YEAR_SECTION_LABELS: Record<string, string> = {
  summary: "Ergebnis",
  e1a: "E1a",
  corrections: "E1a, steuerliche Korrekturen",
  categories: "Kategorien",
};

export const yearFiguresSchema = z.object({
  version: z.literal(1),
  sections: z.record(z.string(), z.array(entrySchema)),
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

/** A new section (U1, E1) is added here: older filings don't have it and are compared without it. */
export function yearFigures(r: {
  incomeCents: number;
  expensesCents: number;
  profitCents: number;
  taxProfitCents: number;
  e1a: KzRow[];
  corrections: KzRow[];
  groups: { categories: { key: string; label: string; amountCents: number }[] }[];
}): YearFigures {
  const kzEntry = (k: KzRow) => ({ key: k.kz, label: `KZ ${k.kz} ${k.label}`, amountCents: k.amountCents });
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
    },
  };
}

/** A ZM without a single row: nothing to report, "filing" it only confirms that. */
export const isEmptyZm = (kind: TaxFilingKind, figures: FilingFigures) => kind === "zm" && (figures as ZmFigures).rows.length === 0;

/** Same sections, entries and amounts (labels don't matter)? */
export function sameFigures(kind: TaxFilingKind, a: FilingFigures, b: FilingFigures): boolean {
  const names = (f: FilingFigures) => Object.keys(filingSections(kind, f)).sort().join();
  return names(a) === names(b) && changedRows(compareFigures(kind, a, b)).length === 0;
}

export interface FilingFiguresByKind {
  uva: UvaFigures;
  zm: ZmFigures;
  year: YearFigures;
}
export type FilingFigures = FilingFiguresByKind[TaxFilingKind];

const FIGURES_SCHEMAS = { uva: uvaFiguresSchema, zm: zmFiguresSchema, year: yearFiguresSchema } as const;

/** Validates figures read from the DB; throws (ZodError) when the row is damaged. */
export function parseFigures<K extends TaxFilingKind>(kind: K, value: unknown): FilingFiguresByKind[K] {
  return FIGURES_SCHEMAS[kind].parse(value) as FilingFiguresByKind[K];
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
  return kind === "uva" ? rows.sort((a, b) => kzOrder(a.key) - kzOrder(b.key)) : rows;
}

/** form order (U 30), a tax column right after its base */
function kzOrder(key: string): number {
  const i = UVA_KZ.findIndex((k) => k.kz === key.split(":")[0]);
  return (i < 0 ? UVA_KZ.length : i) + (key.includes(":") ? 0.5 : 0);
}

export const changedRows = (rows: FilingComparisonRow[]) => rows.filter((r) => r.changed);

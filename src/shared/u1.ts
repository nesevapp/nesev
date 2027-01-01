// Umsatzsteuererklärung (U 1), the annual VAT return: form labels, and the comparison of the year with the UVAs filed
// for it. Pure; services/u1.ts loads the data and documents how the year is computed.

import { UVA_KZ, type KzMeta } from "./tax-report";

/** Wording of the form U 1 (2025) where it differs from the U 30. */
const LABELS: Record<string, string> = {
  "056": "Steuerschuld gemäß § 11 Abs. 12 und 14, § 16 Abs. 2 sowie gemäß Art. 7 Abs. 4",
  "067": "Berichtigung gemäß § 16",
  "095": "Zahllast (+) / Gutschrift (−)",
};

/** The Kennzahlen nesev can fill, in form order. KZ 021 is always empty (services/u1.ts). */
export const U1_KZ: readonly KzMeta[] = UVA_KZ.map((k) => ({ ...k, label: LABELS[k.kz] ?? k.label }));

/** Freezes the U1 with the year (shared/tax-filings.ts): amounts in form order, KZ 000 and 095 always. */
export function u1Rows(r: { required: boolean; lines: { kz: string; label: string; amountCents: number }[] }): { kz: string; label: string; amountCents: number }[] {
  if (!r.required) return []; // nothing filed; if tax becomes due later, the new rows show up as a difference
  return r.lines.filter((l) => l.amountCents !== 0 || l.kz === "000" || l.kz === "095").map(({ kz, label, amountCents }) => ({ kz, label, amountCents }));
}

// ── Comparison with the UVAs ────────────────────────────────────────────────────

/**
 * filed: active filing · correcting: reopened, its figures still are the last ones reported · open: over, never
 * marked as filed · running: not over yet · not_needed: Kleinunternehmer with nothing but exempt turnover, or no
 * business and no figures in the period. Set by uvaPeriods (services/u1.ts), also for the checklist.
 */
export type U1PeriodState = "filed" | "correcting" | "open" | "running" | "not_needed";

export const U1_PERIOD_STATE_LABELS: Record<U1PeriodState, string> = {
  filed: "abgegeben",
  correcting: "in Korrektur",
  open: "nicht abgegeben",
  running: "läuft noch",
  not_needed: "keine UVA nötig",
};

/** Kennzahl → amount; missing = 0 */
export type KzAmounts = Record<string, number>;

interface Adjustment {
  kz: string;
  amountCents: number;
  reason: "negative" | "prior_year";
}

export interface U1PeriodInput {
  key: string;
  label: string;
  state: U1PeriodState;
  filedOn: string | null;
  /** figures frozen by the newest filing (filed/correcting), else null */
  reported: KzAmounts | null;
  /** the UVA as nesev computes it today, with the filing's options */
  live: KzAmounts;
  /** what the UVA moved between Kennzahlen today */
  adjustments: Adjustment[];
}

export interface U1Period {
  key: string;
  label: string;
  state: U1PeriodState;
  filedOn: string | null;
  /** KZ 095 as reported; null = no filing in nesev */
  reportedCents: number | null;
  /** KZ 095 as computed today */
  liveCents: number;
}

export interface U1Reason {
  text: string;
  amountCents: number;
}

export interface U1Difference {
  kz: string;
  label: string;
  annualCents: number;
  reportedCents: number;
  /** annual − reported = Σ reasons */
  differenceCents: number;
  reasons: U1Reason[];
}

export interface U1Reconciliation {
  periods: U1Period[];
  /** number of periods with reported figures */
  reportedCount: number;
  /** Σ KZ 095 of the filed UVAs: what was reported, not what was paid */
  reportedCents: number;
  /** Σ KZ 095 of all periods as computed today */
  liveCents: number;
  annualCents: number;
  /** annual − reported: > 0 Restschuld, < 0 Gutschrift */
  balanceCents: number;
  /** labels of the periods that are over and not marked as filed */
  missing: string[];
  /** nothing missing, running or in correction: the balance is final */
  complete: boolean;
  /** Kennzahlen that differ; reasons that cancel out (difference 0) aren't listed */
  differences: U1Difference[];
}

const listOf = (labels: string[]) => (labels.length > 4 ? `${labels.slice(0, 3).join(", ")} und ${labels.length - 3} weitere` : labels.join(", "));

/**
 * Year vs. filed UVAs. Every difference is split into exact parts: periods without a filing, changes since the filing,
 * and what the two forms do differently. What is left is rounding (the year's tax comes from the year's base).
 */
export function reconcileU1(annual: { amounts: KzAmounts; adjustments: Adjustment[] }, periods: readonly U1PeriodInput[]): U1Reconciliation {
  const sum = (list: readonly { amountCents: number }[]) => list.reduce((s, x) => s + x.amountCents, 0);
  const moved = (list: readonly Adjustment[], kz: string, reason: Adjustment["reason"]) => sum(list.filter((a) => a.kz === kz && a.reason === reason));

  const difference = ({ kz, label }: KzMeta): U1Difference => {
    const annualCents = annual.amounts[kz] ?? 0;
    const reasons: U1Reason[] = [];
    const add = (text: string, amountCents: number) => {
      if (amountCents) reasons.push({ text, amountCents });
    };
    const live = (p: U1PeriodInput) => p.live[kz] ?? 0;
    const filed = periods.filter((p) => p.reported);
    const reportedCents = filed.reduce((s, p) => s + (p.reported![kz] ?? 0), 0);

    const unfiled = periods.filter((p) => !p.reported && live(p) !== 0);
    add(`Kein Eintrag „abgegeben“: ${listOf(unfiled.map((p) => p.label))}`, unfiled.reduce((s, p) => s + live(p), 0));
    const changed = filed.filter((p) => live(p) !== (p.reported![kz] ?? 0));
    add(`Seit der Abgabe geändert: ${listOf(changed.map((p) => p.label))}`, changed.reduce((s, p) => s + live(p) - (p.reported![kz] ?? 0), 0));
    // only 000/021 of filings made with the option „EU-Leistungen in KZ 000/021“
    if (kz === "000" || kz === "021") {
      const eu = periods.reduce((s, p) => s + (p.live["021"] ?? 0) - moved(p.adjustments, "021", "negative"), 0);
      add("EU-Leistungen: in der UVA in KZ 000/021 gemeldet, im U 1 nicht enthalten", -eu);
    }
    add(
      "Gutschriften waren in einem Zeitraum höher als die Umsätze: Die UVA berichtigt dann über KZ 090/067, im Jahr wird direkt verrechnet",
      moved(annual.adjustments, kz, "negative") - periods.reduce((s, p) => s + moved(p.adjustments, kz, "negative"), 0),
    );
    add("Gutschrift zu einem Umsatz aus einem früheren Jahr: im U 1 nur die Steuer in KZ 090", moved(annual.adjustments, kz, "prior_year"));
    add("Rundung: Steuer aus der Jahressumme statt je Zeitraum", annualCents - reportedCents - sum(reasons));
    return { kz, label, annualCents, reportedCents, differenceCents: annualCents - reportedCents, reasons };
  };

  const all = U1_KZ.map(difference);
  const total = all.find((d) => d.kz === "095")!;
  const missing = periods.filter((p) => p.state === "open").map((p) => p.label);
  return {
    periods: periods.map((p) => ({
      key: p.key,
      label: p.label,
      state: p.state,
      filedOn: p.filedOn,
      reportedCents: p.reported ? (p.reported["095"] ?? 0) : null,
      liveCents: p.live["095"] ?? 0,
    })),
    reportedCount: periods.filter((p) => p.reported).length,
    reportedCents: total.reportedCents,
    liveCents: periods.reduce((s, p) => s + (p.live["095"] ?? 0), 0),
    annualCents: total.annualCents,
    balanceCents: total.differenceCents,
    missing,
    complete: periods.every((p) => p.state === "filed" || p.state === "not_needed"),
    differences: all.filter((d) => d.differenceCents !== 0),
  };
}

// Investitionsfreibetrag (IFB, § 11 EStG) and investitionsbedingter Gewinnfreibetrag (GFB, § 10 EStG) per asset:
// which asset qualifies, at what rate, and until when it has to stay in the business. The year's amounts come from
// src/shared/year-end.ts.
//
// - Claimed only in the year of acquisition (§ 11 Abs 4, § 10 Abs 1 Z 5): the acquisition date counts, not the payment
//   or the start of use (EStR 2000 Rz 3804/3819).
// - One asset, one allowance: § 11 Abs 3 Z 1 excludes assets used for the GFB (fixed_assets.allowance is one value).
// - Private use: an asset predominantly used for the business counts with its full cost, otherwise not at all (GFB:
//   EStR 2000 Rz 3716/3717 as of the 2023 update; IFB: Rz 3811 refers to the same rules on business property, the full
//   cost there is an inference, docs/tax-notes.md). At exactly 50 % nesev takes business property (Rz 479).
// - Kept for less than four years → taxed again in the year of disposal (§ 11 Abs 5, § 10 Abs 5). Counted day by day
//   from the day after the acquisition: acquired 12.8.2022 → the period ends 12.8.2026, 24:00 (Rz 3827, 3736).
//   Not when force majeure or an official intervention was the reason (same provisions).

import { isBusinessProperty } from "./assets";
import { roundHalfAwayFromZero, BP_SCALE, formatCents } from "./money";
import { PROFIT_TIERS } from "./tax-params";

export const ALLOWANCES = ["none", "ifb", "ifb_eco", "gfb"] as const;
export type Allowance = (typeof ALLOWANCES)[number];

export const ALLOWANCE_LABELS: Record<Allowance, string> = {
  none: "keiner",
  ifb: "Investitionsfreibetrag",
  ifb_eco: "Investitionsfreibetrag (Öko)",
  gfb: "Gewinnfreibetrag (investitionsbedingt)",
};

/** § 10 Abs 3 Z 1 and § 11 Abs 2 EStG */
export const ALLOWANCE_MIN_LIFE_YEARS = 4;
export const RETENTION_YEARS = 4;

export interface AllowanceAsset {
  acquisitionDate: string;
  costCents: number;
  usefulLifeYears: number;
  isUsed: boolean;
  businessShareBp: number;
}

/** First acquisition day of today's IFB: § 124b Z 386 EStG (assets acquired after 31.12.2022). */
export const IFB_START = "2023-01-01";

/**
 * Rate and E1a Kennzahl by acquisition date. 10 % / 15 % (§ 11 Abs 1 Z 1); 20 % / 22 % for costs after 31.10.2025 and
 * before 1.1.2027 (§ 124b Z 480). Null before 2023.
 */
export function ifbRate(acquisitionDate: string, eco: boolean): { rateBp: number; kz: "9276" | "9277" | "9344" | "9345" } | null {
  if (acquisitionDate < IFB_START) return null;
  if (acquisitionDate >= "2025-11-01" && acquisitionDate <= "2026-12-31") return eco ? { rateBp: 2200, kz: "9345" } : { rateBp: 2000, kz: "9344" };
  return eco ? { rateBp: 1500, kz: "9277" } : { rateBp: 1000, kz: "9276" };
}

export const ifbAmount = (costCents: number, rateBp: number) => roundHalfAwayFromZero((costCents * rateBp) / BP_SCALE);

/** Why an asset can't have the allowance as far as nesev knows (German); empty = possible, see ALLOWANCE_CONDITIONS. */
export function allowanceProblems(a: AllowanceAsset, allowance: Allowance): string[] {
  if (allowance === "none") return [];
  const out: string[] = [];
  if (a.usefulLifeYears < ALLOWANCE_MIN_LIFE_YEARS) out.push(`Die Nutzungsdauer muss mindestens ${ALLOWANCE_MIN_LIFE_YEARS} Jahre betragen (hier ${a.usefulLifeYears}).`);
  if (a.isUsed) out.push("Gebraucht gekaufte Wirtschaftsgüter sind ausgeschlossen.");
  if (!isBusinessProperty(a.businessShareBp)) out.push("Bei überwiegend privater Nutzung gehört die Anlage nicht zum Betriebsvermögen.");
  if (allowance !== "gfb" && a.acquisitionDate < IFB_START) out.push("Den Investitionsfreibetrag gibt es erst für Anschaffungen ab 2023.");
  return out;
}

/**
 * An emission-free car can have the IFB, but only from at most this cost (PKW-Angemessenheitsverordnung; EStR 2000
 * Rz 3817). nesev doesn't know whether an asset is a car: it says so and warns above the amount.
 */
export const CAR_COST_CAP_CENTS = 4_000_000;

/** Conditions nesev can't check; shown next to the choice (§ 11 Abs 2/3, § 10 Abs 3/4 EStG). */
export const ALLOWANCE_CONDITIONS: Record<Exclude<Allowance, "none">, string[]> = {
  ifb: [
    "Kein Auto (außer mit 0 g CO₂), kein Gebäude und keine Anlage, die fossile Energie direkt nutzt.",
    `Bei einem Auto mit 0 g CO₂ zählen höchstens ${formatCents(CAR_COST_CAP_CENTS)} der Kosten. nesev kürzt das nicht selbst.`,
    "Software und andere unkörperliche Güter nur aus den Bereichen Digitalisierung, Ökologisierung oder Gesundheit, und nie, wenn du sie entgeltlich weiterlizenzierst.",
    "Nicht möglich, wenn du die Ausgaben pauschalierst.",
  ],
  ifb_eco: [
    "Nur für Investitionen, die laut Öko-IFB-Verordnung zur Ökologisierung zählen: Liste dort nachsehen.",
    `Bei einem Auto (nur mit 0 g CO₂) zählen höchstens ${formatCents(CAR_COST_CAP_CENTS)} der Kosten. nesev kürzt das nicht selbst.`,
    "Kein Gebäude und keine Anlage, die fossile Energie direkt nutzt.",
    "Nicht möglich, wenn du die Ausgaben pauschalierst.",
  ],
  gfb: [
    "Nur körperliche Wirtschaftsgüter: keine Software, keine Rechte.",
    "Kein Auto (auch kein E-Auto), kein Kauf von einem Unternehmen, das du beherrschst.",
    `Wirkt nur, wenn der Gewinn über ${formatCents(PROFIT_TIERS[0].widthCents)} liegt und du die Ausgaben nicht pauschalierst.`,
  ],
};

/** Last day of the four-year period; a disposal up to and including this day is taxed again. */
export function retentionEnd(acquisitionDate: string): string {
  const year = Number(acquisitionDate.slice(0, 4)) + RETENTION_YEARS;
  const rest = acquisitionDate.slice(4);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return rest === "-02-29" && !leap ? `${year}-02-28` : `${year}${rest}`;
}

export const isRecaptured = (a: { acquisitionDate: string; disposalDate: string | null }) => a.disposalDate != null && a.disposalDate <= retentionEnd(a.acquisitionDate);

/**
 * Is the allowance of this asset taxed again in `year`? Disposed of in it within four years, and acquired in an earlier
 * year: bought and gone in the same year means nothing was claimed.
 */
export const recapturedIn = (a: { allowance: Allowance; acquisitionDate: string; disposalDate: string | null }, year: number) =>
  a.allowance !== "none" && !!a.disposalDate?.startsWith(String(year)) && Number(a.acquisitionDate.slice(0, 4)) < year && isRecaptured(a);

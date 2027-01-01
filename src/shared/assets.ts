// Anlagenverzeichnis / AfA (Absetzung für Abnutzung) — shared by server (EAR, dashboard) and web (live preview).
// A helper modelled on §§ 7, 13 EStG, not tax advice.
//
// - Assets with Anschaffungskosten (net + non-deductible VAT) above GWG_LIMIT_CENTS are depreciated
//   straight-line over the useful life; up to the limit they can be expensed at once (category hardware_gwg).
// - Annual AfA = cost / usefulLifeYears, rounded to the cent. Halbjahres-AfA: in service on or before 30.6.
//   → full annual AfA in the first year, otherwise half (and then one extra calendar year that takes the rest).
// - The last year takes whatever is left, so the AfA always sums to the cost exactly. No year exceeds the
//   remaining book value.
// - Disposal (sold / scrapped): the year of disposal gets the full annual AfA after more than six months of use in
//   it, otherwise half (§ 7 Abs 2 EStG; usedMoreThanSixMonths). The remaining book value goes out in that year as well
//   (disposalCents). Nothing after that.
//   Sold → the book value goes to E1a KZ 9210, scrapped / destroyed → KZ 9130 (disposalBookValueKz). The proceeds
//   are income (KZ 9060) at payment and taxable revenue in the UVA: see services/asset-sales.ts.
// - AfA is booked at year end: the book value at a date only drops for years that ended on or before it.
// - Privatanteil (fixed_assets.businessShareBp, 10000 = 100 % betrieblich): the schedule (book values, half-year
//   rule, remaining value) always runs on the full cost. Only the AfA's Betriebsausgabe is scaled: round(AfA × s)
//   (businessShareOf); the rest is private (Privatanteil, info only). The disposal isn't scaled: a movable asset is
//   business or private property as a whole, so the remaining book value and the proceeds count in full or not at all
//   (businessDisposalOf).

import { BP_SCALE, roundHalfAwayFromZero } from "./money";

/** GWG limit (net) since 2023: up to 1.000 € an asset can be expensed in full. */
export const GWG_LIMIT_CENTS = 100000;
export const MIN_USEFUL_LIFE_YEARS = 1;
export const MAX_USEFUL_LIFE_YEARS = 50;

/** Useful-life suggestions shown in the UI ("Vorschlag"); the user can enter anything from 1 to 50 years. */
export const USEFUL_LIFE_SUGGESTIONS = [
  { key: "computer", label: "Computer / Laptop", years: 3 },
  { key: "smartphone", label: "Smartphone / Tablet", years: 3 },
  { key: "software", label: "Software", years: 4 },
  { key: "furniture", label: "Büromöbel", years: 10, hint: "üblich 5–10 Jahre" },
  { key: "machine", label: "Maschinen / Geräte", years: 8, hint: "üblich 5–10 Jahre" },
  { key: "car", label: "PKW", years: 8, hint: "mindestens 8 Jahre (§ 8 Abs. 6 EStG)" },
] as const satisfies readonly { key: string; label: string; years: number; hint?: string }[];

/** PKW / Kombi: § 8 Abs. 6 EStG prescribes at least 8 years. */
export const CAR_MIN_USEFUL_LIFE_YEARS = 8;

export interface AssetInput {
  costCents: number;
  usefulLifeYears: number;
  /** Inbetriebnahme "YYYY-MM-DD" */
  inServiceDate: string;
  disposalDate?: string | null;
}

export interface AfaYear {
  year: number;
  /** book value at 1.1. (or the cost in the first year) */
  startCents: number;
  /** regular AfA of the year */
  afaCents: number;
  /** remaining book value written off on disposal (only in the disposal year) */
  disposalCents: number;
  /** book value at 31.12. */
  endCents: number;
}

export const DISPOSAL_KINDS = ["sold", "scrapped"] as const;
export type DisposalKind = (typeof DISPOSAL_KINDS)[number];
export const DISPOSAL_KIND_LABELS: Record<DisposalKind, string> = { sold: "verkauft", scrapped: "verschrottet / zerstört" };

/** VAT rates offered for a sale without a nesev invoice (basis points). */
export const DISPOSAL_TAX_RATES_BP = [2000, 1300, 1000, 0] as const;

/**
 * E1a Kennzahl of the remaining book value. BMF Ausfüllhilfe E1/E1a 2025 (E 2) Anm. 40: KZ 9210 = "Summe der Buchwerte
 * von im Wirtschaftsjahr abgegangenen Anlagen"; "außerordentliche Abschreibungen (zB in Folge Zerstörung eines
 * Anlagegutes, vgl. § 8 Abs. 4) sind in Kennzahl 9130 einzutragen".
 */
export function disposalBookValueKz(kind: DisposalKind | null): "9210" | "9130" {
  return kind === "sold" ? "9210" : "9130";
}

/**
 * A sale recorded without the data the EAR and UVA need: neither a linked invoice nor a VAT rate (sales from before
 * nesev asked for them, or the linked invoice was removed). It counts nowhere until completed; a missing payment date
 * alone is a sale that is simply not paid yet.
 */
export function isDisposalIncomplete(a: {
  disposalDate: string | null;
  disposalKind: DisposalKind | null;
  disposalDocumentId: number | null;
  disposalTaxRateBp: number | null;
}): boolean {
  return a.disposalDate != null && a.disposalKind === "sold" && a.disposalDocumentId == null && a.disposalTaxRateBp == null;
}

const yearOf = (date: string) => Number(date.slice(0, 4));
const monthOf = (date: string) => Number(date.slice(5, 7));

/** In service on or before 30.6. → full AfA in the first year. */
export function isFirstHalf(inServiceDate: string): boolean {
  return monthOf(inServiceDate) <= 6;
}

/**
 * Use of more than six months in the calendar year `disposalDate` lies in, from 1 January or the later in-service date
 * up to the disposal. § 7 Abs 2 EStG: "Wird das Wirtschaftsgut im Wirtschaftsjahr mehr als sechs Monate genutzt, dann
 * ist der gesamte auf ein Jahr entfallende Betrag abzusetzen, sonst die Hälfte dieses Betrages."
 */
export function usedMoreThanSixMonths(inServiceDate: string, disposalDate: string): boolean {
  const year = yearOf(disposalDate);
  const from = inServiceDate > `${year}-01-01` ? inServiceDate : `${year}-01-01`;
  const month = monthOf(from) + 6;
  if (month > 12) return false; // in service in the second half-year
  const day = Math.min(Number(from.slice(8, 10)), new Date(Date.UTC(year, month, 0)).getUTCDate());
  return disposalDate >= `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Regular annual AfA (cost / useful life, rounded to the cent). */
export function annualAfaCents(a: Pick<AssetInput, "costCents" | "usefulLifeYears">): number {
  return roundHalfAwayFromZero(a.costCents / Math.max(1, a.usefulLifeYears));
}

/** The full depreciation schedule, one row per calendar year from the year it was put in service. */
export function assetSchedule(a: AssetInput): AfaYear[] {
  const life = Math.max(1, Math.trunc(a.usefulLifeYears));
  if (a.costCents <= 0) return [];
  const annual = annualAfaCents({ costCents: a.costCents, usefulLifeYears: life });
  const firstYear = yearOf(a.inServiceDate);
  const firstHalf = isFirstHalf(a.inServiceDate);
  /** index of the year that takes the rest */
  const lastIndex = firstHalf ? life - 1 : life;
  const disposalYear = a.disposalDate ? Math.max(firstYear, yearOf(a.disposalDate)) : null;

  const rows: AfaYear[] = [];
  let remaining = a.costCents;
  for (let i = 0; i <= lastIndex && remaining > 0; i++) {
    const year = firstYear + i;
    if (disposalYear != null && year > disposalYear) break;
    const shortUse = year === disposalYear && !usedMoreThanSixMonths(a.inServiceDate, a.disposalDate!);
    const half = shortUse || (i === 0 && !firstHalf);
    const planned = half ? roundHalfAwayFromZero(annual / 2) : annual;
    const afaCents = i === lastIndex && !shortUse ? remaining : Math.min(planned, remaining);
    const startCents = remaining;
    remaining -= afaCents;
    const disposalCents = year === disposalYear ? remaining : 0;
    remaining -= disposalCents;
    rows.push({ year, startCents, afaCents, disposalCents, endCents: remaining });
  }
  return rows;
}

/** Business part of an AfA amount: round(cents × businessShareBp). */
export function businessShareOf(cents: number, businessShareBp: number): number {
  if (businessShareBp >= BP_SCALE) return cents;
  return roundHalfAwayFromZero((cents * businessShareBp) / BP_SCALE);
}

/** Exactly half business use: neither use prevails, the taxpayer chooses (EStR 2000 Rz 479); nesev takes business. */
export const HALF_BUSINESS_SHARE_BP = BP_SCALE / 2;

/**
 * Is an asset with this business share business property? EStR 2000 Rz 479: a movable asset used both ways belongs to
 * the business or to private property as a whole, and the predominant use decides.
 */
export function isBusinessProperty(businessShareBp: number): boolean {
  return businessShareBp >= HALF_BUSINESS_SHARE_BP;
}

/**
 * What counts in the EAR of an amount tied to the disposal (proceeds, remaining book value): all of it for business
 * property, nothing otherwise. EStR 2000 Rz 480: the proceeds of a predominantly business asset are "zur Gänze eine
 * Betriebseinnahme (kein Ausscheiden eines Privatanteiles)", the sale of an asset that is not business property is
 * "zur Gänze kein betrieblicher Vorgang". Applied to scrapped assets as well (inference, docs/tax-notes.md 13).
 */
export function businessDisposalOf(cents: number, businessShareBp: number): number {
  return isBusinessProperty(businessShareBp) ? cents : 0;
}

export interface AfaShare {
  /** Betriebsausgabe: round(AfA × s) + the disposal write-off of business property (businessDisposalOf) */
  businessCents: number;
  /** Privatanteil of AfA + disposal write-off */
  privateCents: number;
}

/** AfA of a year (regular + disposal write-off) split into the business and the private part. */
export function afaShare(row: { afaCents: number; disposalCents: number }, businessShareBp: number): AfaShare {
  const businessCents = businessShareOf(row.afaCents, businessShareBp) + businessDisposalOf(row.disposalCents, businessShareBp);
  return { businessCents, privateCents: row.afaCents + row.disposalCents - businessCents };
}

/** AfA and disposal write-off of one year (zeros outside the schedule). */
export function afaForYear(a: AssetInput, year: number): { afaCents: number; disposalCents: number } {
  const row = assetSchedule(a).find((r) => r.year === year);
  return { afaCents: row?.afaCents ?? 0, disposalCents: row?.disposalCents ?? 0 };
}

/** Book value at 31.12. of `year`: the cost before the first AfA year, 0 once fully depreciated or disposed. */
export function bookValueAtYearEnd(a: AssetInput, year: number): number {
  if (a.costCents <= 0) return 0;
  const rows = assetSchedule(a);
  if (rows.length === 0 || year < rows[0]!.year) return a.costCents;
  const last = [...rows].reverse().find((r) => r.year <= year);
  return last ? last.endCents : a.costCents;
}

/** Book value at a date. AfA is booked at year end, so within a year this is the value at the previous 31.12. */
export function bookValueAt(a: AssetInput, date: string): number {
  const year = yearOf(date);
  return date.slice(5) === "12-31" ? bookValueAtYearEnd(a, year) : bookValueAtYearEnd(a, year - 1);
}

/**
 * AfA of `year` split into the two half-years [Jän–Jun, Jul–Dez], for the Anlagen chart. The regular AfA is split
 * evenly (cent remainder in H2), except when the asset was used in one half only: put in service in H2 of its first
 * year → all in H2, disposed in H1 → all in H1. A disposal write-off falls into the half of the disposal date. The two halves always
 * add up to afaForYear (afaCents + disposalCents).
 */
export function halfYearAfa(a: AssetInput, year: number): [number, number] {
  const { afaCents, disposalCents } = afaForYear(a, year);
  const h2Only = yearOf(a.inServiceDate) === year && !isFirstHalf(a.inServiceDate);
  const h1Only = !!a.disposalDate && yearOf(a.disposalDate) === year && isFirstHalf(a.disposalDate);
  const h1 = h2Only ? 0 : h1Only ? afaCents : Math.trunc(afaCents / 2);
  const out: [number, number] = [h1, afaCents - h1];
  if (disposalCents && a.disposalDate) out[isFirstHalf(a.disposalDate) ? 0 : 1] += disposalCents;
  return out;
}

/**
 * AfA of `year` per month (index 0 = January), consistent with halfYearAfa: each half-year's amount spread evenly
 * over its six months (cent remainder in June / December), so an asset put into service in H2 of its first year
 * starts in July; the disposal write-off goes into the month of disposal. With a business share below 100 % only
 * the business part (Betriebsausgabe, see afaShare).
 */
export function monthlyAfaOf(a: AssetInput, year: number, businessShareBp = BP_SCALE): number[] {
  const { disposalCents } = afaForYear(a, year);
  const halves = halfYearAfa(a, year);
  if (disposalCents) halves[isFirstHalf(a.disposalDate!) ? 0 : 1] -= disposalCents;
  const [h1, h2] = halves;
  const half = (cents: number) => {
    const m = Math.trunc(cents / 6);
    return [m, m, m, m, m, cents - m * 5];
  };
  let out = [...half(h1), ...half(h2)];
  // business share: cumulative rounding, so the months add up to round(AfA × s) exactly
  if (businessShareBp < BP_SCALE) {
    let cum = 0;
    let prev = 0;
    out = out.map((c) => {
      cum += c;
      const next = businessShareOf(cum, businessShareBp);
      const m = next - prev;
      prev = next;
      return m;
    });
  }
  if (disposalCents) out[monthOf(a.disposalDate!) - 1]! += businessDisposalOf(disposalCents, businessShareBp);
  return out;
}

/**
 * An annual amount spread evenly over 12 months (index 0 = January); the cent remainder goes to December.
 * Used where AfA is shown per month (dashboard, EAR monthly view).
 */
export function spreadOverMonths(annualCents: number): number[] {
  const monthly = Math.trunc(annualCents / 12);
  const out = Array<number>(12).fill(monthly);
  out[11] = annualCents - monthly * 11;
  return out;
}

/** Display form of an asset number: 1 → "AV-0001". */
export function formatAssetNumber(n: number): string {
  return `AV-${String(n).padStart(4, "0")}`;
}

/** "AV-0012", "av12", "0012" or "12" → 12; anything else → null. */
export function parseAssetNumber(input: string): number | null {
  const m = /^(?:av-?)?0*(\d{1,9})$/i.exec(input.trim());
  return m ? Number(m[1]) : null;
}

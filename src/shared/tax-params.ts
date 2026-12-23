// Amounts and rates of the annual income tax return per calendar year. A year that isn't in the table is "not
// supported" (taxParams → null): amounts of another year are never used in its place.
//
// Sources: EStG 1988 and UStG 1994 (RIS consolidated versions of 31.12.2025 and 22.12.2026), BMF form E 1a 2025,
// Ausfüllhilfe E 2 2025 and the BMF plausibility rules "Jahreserklärung 2025" (24.04.2026).
// 2027 is left out on purpose: the Arbeitsplatzpauschale is repealed for business years starting after 31.12.2026
// (§ 124b Z 495 EStG, BGBl I 62/2026) and the form isn't published yet.

import { SMALL_BUSINESS_LIMIT_CENTS, SMALL_BUSINESS_TOLERANCE_CENTS } from "./small-business";

/**
 * Last calendar year with an Arbeitsplatzpauschale: for business years starting after 31.12.2026, § 4 Abs 4 Z 8 EStG
 * (BGBl I 62/2026, § 124b Z 495) only allows ergonomic furniture, up to 300 a year.
 */
export const WORKPLACE_LAST_YEAR = 2026;

export interface ProfitTier {
  /** width of the bracket */
  widthCents: number;
  rateBp: number;
}

export interface TaxYearParams {
  year: number;
  /** Arbeitsplatzpauschale, § 4 Abs 4 Z 8 EStG */
  workplace: {
    bigCents: number;
    smallCents: number;
    /** other active income with a workplace elsewhere: MORE than this → the small one (lit. b) */
    otherIncomeLimitCents: number;
    /** ergonomic furniture next to the small one, per year */
    furnitureCents: number;
  };
  /** Investitionsfreibetrag, § 11 Abs 1 Z 2 EStG: at most from this cost per business year (1/12 per month) */
  investmentCostCapCents: number;
  /** months of the year with the raised IFB rates (§ 124b Z 480 EStG: costs after 31.10.2025 and before 1.1.2027) */
  raisedIfbMonths: number;
  /** Gewinnfreibetrag, § 10 Abs 1 Z 2 EStG; the first tier is the Grundfreibetrag */
  profitTiers: readonly [ProfitTier, ...ProfitTier[]];
  /** Basispauschalierung, § 17 Abs 1 and 2 EStG */
  basis: {
    standard: { rateBp: number; capCents: number };
    reduced: { rateBp: number; capCents: number };
    /** turnover of the PREVIOUS business year, not more than */
    turnoverLimitCents: number;
    /** voluntary exit → back at the earliest after this many business years (§ 17 Abs 3) */
    lockYears: number;
  };
  /** Kleinunternehmerpauschalierung, § 17 Abs 3a EStG with § 6 Abs 1 Z 27 UStG */
  small: {
    standard: { rateBp: number; capCents: number };
    service: { rateBp: number; capCents: number };
    /** turnover of the previous year, not more than */
    turnoverLimitCents: number;
    /** turnover of the year itself, not more than (limit + 10 %) */
    toleranceCents: number;
    /** § 17 Abs 3a Z 9 */
    lockYears: number;
  };
  /** Vorsteuerpauschale, § 14 Abs 1 Z 1 UStG */
  inputVat: { rateBp: number; capCents: number };
}

/**
 * § 10 Abs 1 Z 2 EStG (same text in both consolidated versions): 15 % up to 33,000, 13 % of the next 145,000, 7 % of
 * the next 175,000, 4.5 % of the next 230,000; together at most 4,950 + 18,850 + 12,250 + 10,350 = 46,400, the figure
 * the BMF plausibility rules check.
 */
export const PROFIT_TIERS = [
  { widthCents: 3_300_000, rateBp: 1500 },
  { widthCents: 14_500_000, rateBp: 1300 },
  { widthCents: 17_500_000, rateBp: 700 },
  { widthCents: 23_000_000, rateBp: 450 },
] as const satisfies readonly ProfitTier[];

/** § 17 Abs 3a Z 4 EStG; § 6 Abs 1 Z 27 UStG since 2025; "ohne Umsatzsteuer": EStR 2000 Rz 4139ec (draft 2025). */
const SMALL = {
  standard: { rateBp: 4500, capCents: 2_475_000 },
  service: { rateBp: 2000, capCents: 1_100_000 },
  turnoverLimitCents: SMALL_BUSINESS_LIMIT_CENTS,
  toleranceCents: SMALL_BUSINESS_TOLERANCE_CENTS,
  lockYears: 3,
} as const;

const PARAMS: Record<number, TaxYearParams> = {
  2025: {
    year: 2025,
    // § 4 Abs 4 Z 8 lit b EStG for 2025: 13,308 (E 2 Anm. 42; Anm. 44 still prints the 2024 figure)
    workplace: { bigCents: 120_000, smallCents: 30_000, otherIncomeLimitCents: 1_330_800, furnitureCents: 30_000 },
    investmentCostCapCents: 100_000_000,
    raisedIfbMonths: 2,
    profitTiers: PROFIT_TIERS,
    // § 124b Z 474 EStG: 2025 = 13.5 % / 43,200 and 6 % / 19,200, turnover 320,000
    basis: {
      standard: { rateBp: 1350, capCents: 4_320_000 },
      reduced: { rateBp: 600, capCents: 1_920_000 },
      turnoverLimitCents: 32_000_000,
      lockYears: 5,
    },
    small: SMALL,
    // § 14 Abs 1 Z 1 UStG: "Abweichend davon … für den Veranlagungszeitraum 2025 höchstens 5 760 Euro"
    inputVat: { rateBp: 180, capCents: 576_000 },
  },
  2026: {
    year: 2026,
    // § 4 Abs 4 Z 8 lit b EStG as adjusted for inflation: 13,539 (BGBl II 191/2025; § 124b Z 481)
    workplace: { bigCents: 120_000, smallCents: 30_000, otherIncomeLimitCents: 1_353_900, furnitureCents: 30_000 },
    investmentCostCapCents: 100_000_000,
    raisedIfbMonths: 12,
    profitTiers: PROFIT_TIERS,
    // § 17 Abs 1 and Abs 2 Z 2 EStG "ab der Veranlagung 2026"
    basis: {
      standard: { rateBp: 1500, capCents: 6_300_000 },
      reduced: { rateBp: 600, capCents: 2_520_000 },
      turnoverLimitCents: 42_000_000,
      lockYears: 5,
    },
    small: SMALL,
    inputVat: { rateBp: 180, capCents: 756_000 },
  },
};

export const SUPPORTED_TAX_YEARS: readonly number[] = Object.keys(PARAMS).map(Number);

/** Parameters of a year, or null: nesev doesn't know this year's amounts. */
export function taxParams(year: number): TaxYearParams | null {
  return PARAMS[year] ?? null;
}

export function unsupportedYearMessage(year: number): string {
  return `Für ${year} kennt nesev die Pauschalen, Freibeträge und Grenzen nicht (unterstützt: ${SUPPORTED_TAX_YEARS.join(", ")}). Es wird nichts aus einem anderen Jahr übernommen.`;
}

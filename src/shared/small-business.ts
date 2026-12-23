// Kleinunternehmerregelung (§ 6 Abs. 1 Z 27 UStG), rules since 1.1.2025:
// - Exempt if the turnover of the previous calendar year did not exceed € 55.000 and that of the current year
//   does not exceed it. VAT isn't part of that turnover (§ 4 Abs. 10 UStG); an exempt invoice counts in full.
// - Tolerance: exceeding the limit by at most 10 % (≤ € 60.500) in the current year keeps the exemption until
//   the end of that year; next year it no longer applies (the previous year is then over the limit).
// - Above € 60.500 the exemption ends at once: the invoice that crosses the line already carries VAT.
// - The turnover counts by the time of supply (Leistungszeitpunkt), also for Istbesteuerung: the date the
//   money comes in doesn't matter (VwGH; BFG RV/5100868/2012; see docs/architecture.md "Dashboard" for sources).
// Turnover here = net of finalized invoices − finalized credit notes taxable in Austria (no EU reverse charge /
// third country), by service date (see services/small-business.ts).
// Sales of fixed assets (Hilfsgeschäfte) are left out. A planning aid only; some other turnover (certain exempt sales)
// doesn't count towards the limit either, which nesev can't tell apart.

import { formatCents } from "./money";

export const SMALL_BUSINESS_LIMIT_CENTS = 5_500_000;
/** first year of these limits */
export const SMALL_BUSINESS_LIMIT_SINCE = 2025;
/** limit + 10 % tolerance */
export const SMALL_BUSINESS_TOLERANCE_CENTS = 6_050_000;
/** share of the limit from which the dashboard warns */
export const SMALL_BUSINESS_WARN_RATIO = 0.8;

/**
 * Erwerbsschwelle (Art. 1 Abs. 4 Z 2 UStG, Anhang Binnenmarkt): a Kleinunternehmer has no innergemeinschaftlicher Erwerb while
 * the net total of goods bought from other EU countries exceeded this neither last year nor so far this year; from the
 * purchase that crosses it on, it is taxed. New vehicles and excise goods don't count and are always taxed (Abs. 4, 6).
 * Waiving it (Abs. 5) binds for two years; using a UID applied for on that ground counts as a waiver. nesev knows neither
 * the waiver nor whether a purchase was goods, so it only explains.
 */
export const ACQUISITION_THRESHOLD_CENTS = 1_100_000;

/** For an expense booked as ig. Erwerb by a Kleinunternehmer (German). */
export const ACQUISITION_THRESHOLD_HINT = `Als Kleinunternehmer versteuerst du Waren aus anderen EU-Ländern erst, wenn diese Einkäufe im Vorjahr oder heuer zusammen ${formatCents(ACQUISITION_THRESHOLD_CENTS)} netto überschritten haben (Erwerbsschwelle, Art. 1 Abs. 4 UStG). Darunter verrechnet der Lieferant seine eigene Umsatzsteuer: Dann passt „ohne USt“ mit dem Bruttobetrag. „Innergemeinschaftlicher Erwerb“ passt über der Schwelle, nach einem Verzicht auf sie (auch durch eine dafür beantragte UID) und immer bei neuen Fahrzeugen, Alkohol, Tabak und Energieerzeugnissen. Dienstleistungen zählen nicht zur Schwelle.`;

/**
 * ok: below 80 % · warn: ≥ 80 % of the limit · tolerance: over € 55.000 but ≤ € 60.500 (exempt this year, not
 * next year) · exceeded: over € 60.500 (exemption ended with the invoice that crossed it).
 */
export type SmallBusinessLevel = "ok" | "warn" | "tolerance" | "exceeded";

export function smallBusinessLevel(cents: number): SmallBusinessLevel {
  if (cents > SMALL_BUSINESS_TOLERANCE_CENTS) return "exceeded";
  if (cents > SMALL_BUSINESS_LIMIT_CENTS) return "tolerance";
  if (cents >= SMALL_BUSINESS_LIMIT_CENTS * SMALL_BUSINESS_WARN_RATIO) return "warn";
  return "ok";
}

export interface SmallBusinessLimit {
  year: number;
  limitCents: number;
  toleranceCents: number;
  /** net turnover of `year` so far, by service date */
  turnoverCents: number;
  /** part of turnoverCents already paid (for comparison only; doesn't affect the limit) */
  receivedCents: number;
  /** turnover + projected runs of active recurring invoices until 31.12. (current year only, else = turnover) */
  projectedCents: number;
  /** net turnover of the previous year */
  previousYearCents: number;
  level: SmallBusinessLevel;
  projectedLevel: SmallBusinessLevel;
  /** previous year over the limit: the exemption doesn't apply in `year` at all */
  previousYearExceeded: boolean;
  /** service date of the invoice that took the turnover over € 60.500, if any */
  exceededOn: string | null;
  /** the exemption ends on this date by the limit (exceededOn, or 1.1. when the previous year was over it), but the
   *  Steuerstatus history still says Kleinunternehmer then: a hint to add an entry (set by the dashboard) */
  statusEndsOn: string | null;
}

export function smallBusinessLimit(args: {
  year: number;
  turnoverCents: number;
  receivedCents: number;
  projectedCents: number;
  previousYearCents: number;
  exceededOn: string | null;
}): SmallBusinessLimit {
  return {
    ...args,
    limitCents: SMALL_BUSINESS_LIMIT_CENTS,
    toleranceCents: SMALL_BUSINESS_TOLERANCE_CENTS,
    level: smallBusinessLevel(args.turnoverCents),
    projectedLevel: smallBusinessLevel(args.projectedCents),
    previousYearExceeded: args.previousYearCents > SMALL_BUSINESS_LIMIT_CENTS,
    statusEndsOn: null,
  };
}

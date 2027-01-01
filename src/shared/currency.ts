import { formatCentsPlain } from "./money";

// Receipts in a foreign currency (expenses.originalCurrency / originalCents). nesev loads no exchange rates: the euro
// amount comes from the bank booking (services/bank-matching.ts) or is typed in. The ranges below only tell a possible
// booking from an impossible one.

/** Amount as printed on a receipt that isn't in euros. `cents` = hundredths of the unit, also for JPY and the like. */
export interface OriginalAmount {
  currency: string;
  cents: number;
}

/** Offered currencies: German name and what one euro bought in the last years, with room for fees. */
export const CURRENCIES: Record<string, { name: string; range: readonly [number, number] }> = {
  USD: { name: "US-Dollar", range: [0.9, 1.4] },
  GBP: { name: "Britisches Pfund", range: [0.75, 0.98] },
  CHF: { name: "Schweizer Franken", range: [0.85, 1.2] },
  AUD: { name: "Australischer Dollar", range: [1.4, 2.1] },
  CAD: { name: "Kanadischer Dollar", range: [1.3, 1.85] },
  CNY: { name: "Chinesischer Yuan", range: [6.5, 9.5] },
  CZK: { name: "Tschechische Krone", range: [22, 28] },
  DKK: { name: "Dänische Krone", range: [7.2, 7.7] },
  HUF: { name: "Ungarischer Forint", range: [320, 450] },
  JPY: { name: "Japanischer Yen", range: [115, 220] },
  NOK: { name: "Norwegische Krone", range: [9, 13.5] },
  PLN: { name: "Polnischer Złoty", range: [3.9, 5.1] },
  RON: { name: "Rumänischer Leu", range: [4.6, 5.7] },
  SEK: { name: "Schwedische Krone", range: [9.5, 12.8] },
};

/** 57, "USD" → "0,57 USD" */
export function formatOriginal(o: OriginalAmount): string {
  return `${formatCentsPlain(o.cents)} ${o.currency}`;
}

/** The original amount of an expense, null for a receipt in euros. */
export function originalAmountOf(e: { originalCurrency?: string | null; originalCents?: number | null }): OriginalAmount | null {
  return e.originalCurrency && e.originalCents ? { currency: e.originalCurrency, cents: e.originalCents } : null;
}

/** The receipt is in a foreign currency and nobody knows the euro amount yet: the expense counts nowhere. */
export function isEuroMissing(e: { originalCurrency?: string | null; originalCents?: number | null; grossCents: number }): boolean {
  return e.grossCents === 0 && originalAmountOf(e) !== null;
}

/** The foreign amount was entered as euros: the lines keep category, description and rate, the euros are still to come. */
export function withoutAmounts<T extends { netCents: number; taxCents: number }>(lines: readonly T[]): T[] {
  return lines.map((l) => ({ ...l, netCents: 0, taxCents: 0 }));
}

const rateFormatter = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** "1 € = 1,0962 USD", null when there is no rate */
export function rateText(o: OriginalAmount, euroCents: number): string | null {
  const rate = o.cents / euroCents;
  return Number.isFinite(rate) && rate > 0 ? `1 € = ${rateFormatter.format(rate)} ${o.currency}` : null;
}

/** how far a rate may be from a known one of about the same time: the market moves, and cards add a fee */
const KNOWN_RATE_TOLERANCE = 0.12;

/**
 * Can `euroCents` be what `o` cost? `knownRate` = rate of another expense of about that time. Both amounts are rounded
 * to the cent, which matters for small ones. null = currency without a range and no known rate.
 */
export function ratePlausible(o: OriginalAmount, euroCents: number, knownRate?: number | null): boolean | null {
  if (o.cents * euroCents <= 0) return false;
  const range = knownRate ? [knownRate * (1 - KNOWN_RATE_TOLERANCE), knownRate * (1 + KNOWN_RATE_TOLERANCE)] : CURRENCIES[o.currency]?.range;
  if (!range) return null;
  const [cents, euros] = [Math.abs(o.cents), Math.abs(euroCents)];
  return (cents - 0.5) / (euros + 0.5) <= range[1]! && (cents + 0.5) / (euros - 0.5) >= range[0]!;
}

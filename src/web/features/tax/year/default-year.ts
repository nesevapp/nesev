import { todayIso } from "@shared/dates";

/** The return is due by the end of June of the following year: until then the previous year is the one in question. */
export function defaultTaxYear(today = todayIso()): number {
  const year = Number(today.slice(0, 4));
  return Number(today.slice(5, 7)) <= 6 ? year - 1 : year;
}

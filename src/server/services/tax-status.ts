import { asc } from "drizzle-orm";
import { todayIso } from "../../shared/dates";
import { DEFAULT_TAX_STATUS, TAX_STATUS_BEGINNING, type TaxStatus, type TaxStatusPeriod, TaxStatusTimeline } from "../../shared/tax-status";
import type { DbOrTx } from "../db/client";
import { type TaxStatusPeriodRow, taxStatusPeriods } from "../db/schema";

// Steuerstatus history (Kleinunternehmer, Soll/Ist) with valid-from dates; rules and reference dates in
// src/shared/tax-status.ts. Every computation loads the history once (loadTaxStatus) and asks it per date. Changing it:
// tax-status-write.ts.

export function toTaxStatusPeriod(r: TaxStatusPeriodRow): TaxStatusPeriod {
  return { id: r.id, validFrom: r.validFrom, smallBusiness: r.smallBusiness, vatBasis: r.vatBasis, note: r.note };
}

/** All entries, oldest first. Creates the first entry ("von Beginn an", defaults) if the table is empty. */
export function listTaxStatusPeriods(db: DbOrTx): TaxStatusPeriod[] {
  const rows = db.select().from(taxStatusPeriods).orderBy(asc(taxStatusPeriods.validFrom)).all();
  if (rows.length) return rows.map(toTaxStatusPeriod);
  // the migration inserts the first entry; this only covers a table emptied by hand
  const row = db.insert(taxStatusPeriods).values({ validFrom: TAX_STATUS_BEGINNING, ...DEFAULT_TAX_STATUS }).returning().get();
  return [toTaxStatusPeriod(row)];
}

/** The history as a lookup, loaded once (use it for whole reports instead of taxStatusAt per item). */
export function loadTaxStatus(db: DbOrTx): TaxStatusTimeline {
  return new TaxStatusTimeline(listTaxStatusPeriods(db));
}

/** Status valid on `date` (default today). */
export function taxStatusAt(db: DbOrTx, date: string = todayIso()): TaxStatus {
  return loadTaxStatus(db).at(date);
}

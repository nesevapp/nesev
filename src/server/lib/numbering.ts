import { and, eq, sql } from "drizzle-orm";
import type { NumberedType } from "../../shared/documents";
import { formatNumber, MAX_SEQUENCE, type NumberFormats, resolveNumberFormats } from "../../shared/numbering";
import type { DbOrTx } from "../db/client";
import { documents, expenses, numberSequences, reminders, settings } from "../db/schema";

// Number sequences per (type, year) in `number_sequences.lastNumber`, formatted with the type's pattern from
// settings.numberFormats (src/shared/numbering.ts; default "RE-2026-0001"). Numbers that already exist in the target
// table (e.g. imported invoices that kept their original number, or a number of another document type with the same
// shape) are skipped, so finalizing never hits the unique index; nesev's own sequence stays gapless otherwise.

/** The number patterns currently configured (defaults for missing/invalid entries). */
export function getNumberFormats(db: DbOrTx): NumberFormats {
  return resolveNumberFormats(db.select({ f: settings.numberFormats }).from(settings).get()?.f ?? null);
}

/** True when `number` is already used by a record sharing the type's unique index (documents share one across types). */
export function numberTaken(db: DbOrTx, type: NumberedType, number: string): boolean {
  if (type === "reminder") return !!db.select({ id: reminders.id }).from(reminders).where(eq(reminders.number, number)).get();
  if (type === "expense") return !!db.select({ id: expenses.id }).from(expenses).where(eq(expenses.number, number)).get();
  return !!db.select({ id: documents.id }).from(documents).where(eq(documents.number, number)).get();
}

function lastNumber(db: DbOrTx, type: NumberedType, year: number): number {
  return (
    db
      .select({ last: numberSequences.lastNumber })
      .from(numberSequences)
      .where(and(eq(numberSequences.type, type), eq(numberSequences.year, year)))
      .get()?.last ?? 0
  );
}

const exhausted = (type: NumberedType, year: number) => new Error(`Nummernkreis ${type} ${year}: keine freie Nummer bis ${MAX_SEQUENCE}`);

/**
 * Atomically increments and returns the next free number for (type, year), e.g. "RE-2026-0001" or "RE-16/2026".
 * Gapless only if called inside the same transaction that finalizes the document —
 * if that transaction rolls back, the increment rolls back too:
 *
 *   db.transaction((tx) => {
 *     const { number } = nextNumber(tx, "invoice", 2026);
 *     tx.update(documents).set({ number, status: "final", ... }).where(...).run();
 *   });
 */
export function nextNumber(db: DbOrTx, type: NumberedType, year: number): { seq: number; number: string } {
  // the first statement writes (takes the write lock), so a second process can't read the same lastNumber
  let pattern: string | null = null;
  for (;;) {
    const row = db
      .insert(numberSequences)
      .values({ type, year, lastNumber: 1 })
      .onConflictDoUpdate({
        target: [numberSequences.type, numberSequences.year],
        set: { lastNumber: sql`${numberSequences.lastNumber} + 1` },
      })
      .returning({ seq: numberSequences.lastNumber })
      .get();
    if (row.seq > MAX_SEQUENCE) throw exhausted(type, year);
    pattern ??= getNumberFormats(db)[type];
    const number = formatNumber(pattern, year, row.seq);
    if (!numberTaken(db, type, number)) return { seq: row.seq, number };
  }
}

/** The sequence number and number that nextNumber() would assign, without consuming it. */
export function peekNext(db: DbOrTx, type: NumberedType, year: number, pattern = getNumberFormats(db)[type]): { seq: number; number: string } {
  for (let seq = lastNumber(db, type, year) + 1; seq <= MAX_SEQUENCE; seq++) {
    const number = formatNumber(pattern, year, seq);
    if (!numberTaken(db, type, number)) return { seq, number };
  }
  throw exhausted(type, year);
}

/** The number that nextNumber() would assign, without consuming it (for previews). */
export function peekNextNumber(db: DbOrTx, type: NumberedType, year: number): string {
  return peekNext(db, type, year).number;
}

/** Sets the sequence so that the next number for (type, year) is `next` (or the first free one after it). */
export function setNextSequence(db: DbOrTx, type: NumberedType, year: number, next: number): void {
  db.insert(numberSequences)
    .values({ type, year, lastNumber: next - 1 })
    .onConflictDoUpdate({ target: [numberSequences.type, numberSequences.year], set: { lastNumber: next - 1 } })
    .run();
}

import { asc, eq } from "drizzle-orm";
import { isEuroMissing } from "../../shared/currency";
import {
  calcExpenseTotals,
  DEFAULT_EXPENSE_CATEGORY,
  expenseTaxCents,
  FULL_BUSINESS_SHARE_BP,
  getExpenseCategory,
  isSelfAssessed,
  netFromGross,
  type VatTreatment,
} from "../../shared/expenses";
import type { ExpenseLineInput } from "../../shared/schemas/expense";
import type { DbOrTx } from "../db/client";
import { type ExpenseLine, expenseLines, expenses } from "../db/schema";

// Writing expense lines. Apart from services/expenses.ts so the bank matching can fill in a euro amount
// (expenses.ts imports the matching).

/** A line as services take it: businessShareBp may be left out (100 % betrieblich). */
export type ExpenseLineValues = Omit<ExpenseLineInput, "category" | "businessShareBp"> & { category: string; businessShareBp?: number };

/** Replaces all lines and rewrites the cached totals. "none" carries no VAT: lines get rate 0 and tax 0. */
export function writeLines(tx: DbOrTx, expenseId: number, lines: readonly ExpenseLineValues[], treatment: VatTreatment) {
  const values = lines.map((l, position) => ({
    expenseId,
    position,
    category: l.category,
    description: l.description,
    netCents: l.netCents,
    taxRateBp: treatment === "none" ? 0 : l.taxRateBp,
    taxCents: treatment === "none" ? 0 : l.taxCents,
    deductibleBp: l.deductibleBp,
    businessShareBp: l.businessShareBp ?? FULL_BUSINESS_SHARE_BP,
  }));
  tx.delete(expenseLines).where(eq(expenseLines.expenseId, expenseId)).run();
  if (values.length) tx.insert(expenseLines).values(values).run();
  tx.update(expenses).set(calcExpenseTotals(values, treatment)).where(eq(expenses.id, expenseId)).run();
}

const linesOf = (tx: DbOrTx, expenseId: number): ExpenseLine[] =>
  tx.select().from(expenseLines).where(eq(expenseLines.expenseId, expenseId)).orderBy(asc(expenseLines.position), asc(expenseLines.id)).all();

/**
 * Receipt in a foreign currency without a euro amount: `euroCents` (what was debited) becomes the amount payable, on
 * the first line, whose category, rate and shares stay. Returns false when the expense has its euro amount already.
 */
export function fillEuroAmount(tx: DbOrTx, expenseId: number, euroCents: number): boolean {
  const e = tx.select().from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!e || !isEuroMissing(e)) return false;
  const treatment = e.vatTreatment as VatTreatment;
  const [first, ...rest] = linesOf(tx, expenseId);
  const line: ExpenseLineValues = first ?? {
    category: DEFAULT_EXPENSE_CATEGORY,
    description: e.description,
    netCents: 0,
    taxRateBp: 2000,
    taxCents: 0,
    deductibleBp: getExpenseCategory(DEFAULT_EXPENSE_CATEGORY)!.defaultDeductibleBp,
  };
  const rate = treatment === "none" ? 0 : line.taxRateBp;
  const amounts = isSelfAssessed(treatment) ? { netCents: euroCents, taxCents: expenseTaxCents(euroCents, rate) } : netFromGross(euroCents, rate);
  writeLines(tx, expenseId, [{ ...line, ...amounts }, ...rest], treatment);
  return true;
}

/** Takes back what fillEuroAmount entered, unless the amount was changed since. */
export function clearEuroAmount(tx: DbOrTx, expenseId: number, euroCents: number): void {
  const e = tx.select().from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!e?.originalCents || e.grossCents !== euroCents) return;
  writeLines(tx, expenseId, linesOf(tx, expenseId).map((l) => ({ ...l, netCents: 0, taxCents: 0 })), e.vatTreatment as VatTreatment);
}

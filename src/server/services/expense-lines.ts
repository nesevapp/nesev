import { and, asc, eq, sql } from "drizzle-orm";
import { originalAmountOf } from "../../shared/currency";
import {
  allotPayable,
  calcExpenseTotals,
  DEFAULT_EXPENSE_CATEGORY,
  FULL_BUSINESS_SHARE_BP,
  getExpenseCategory,
  isSelfAssessed,
  type VatTreatment,
} from "../../shared/expenses";
import type { ExpenseLineInput } from "../../shared/schemas/expense";
import type { DbOrTx } from "../db/client";
import { bankMatches, type Expense, type ExpenseLine, expenseLines, expenses } from "../db/schema";
import { nextNumber } from "../lib/numbering";

// Writing expense lines. Apart from services/expenses.ts so the bank matching can fill in a euro amount
// (expenses.ts imports the matching).

/** A line as services take it: businessShareBp may be left out (100 % betrieblich). */
export type ExpenseLineValues = Omit<ExpenseLineInput, "category" | "businessShareBp"> & { category: string; businessShareBp?: number };

/**
 * Replaces all lines and rewrites the cached totals. "none" carries no VAT: lines get rate 0 and tax 0.
 * The first lines also bring the expense its number, in the year of its date: a draft from a dropped receipt or a mail
 * starts with a provisional date, and a number never changes afterwards. Write a new date before the lines.
 */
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
  if (values.length) assignNumber(tx, expenseId);
}

function assignNumber(tx: DbOrTx, expenseId: number): void {
  const row = tx.select({ number: expenses.number, issueDate: expenses.issueDate }).from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!row || row.number) return;
  const { number } = nextNumber(tx, "expense", Number(row.issueDate.slice(0, 4)));
  tx.update(expenses).set({ number }).where(eq(expenses.id, expenseId)).run();
}

const linesOf = (tx: DbOrTx, expenseId: number): ExpenseLine[] =>
  tx.select().from(expenseLines).where(eq(expenseLines.expenseId, expenseId)).orderBy(asc(expenseLines.position), asc(expenseLines.id)).all();

/**
 * Gives a receipt in a foreign currency its euro amount: what was debited is the amount payable. Lines keep category, rate
 * and shares and get it in proportion to `shares` (default: their present amounts; none: the first line gets all). A draft
 * without lines gets one, with VAT only where the recipient owes it (no receipt says that any was charged). 0 takes the
 * amount back.
 */
export function setEuroAmount(tx: DbOrTx, e: Expense, euroCents: number, shares?: readonly number[]): void {
  const treatment = e.vatTreatment as VatTreatment;
  const lines: ExpenseLineValues[] = linesOf(tx, e.id);
  if (!lines.length)
    lines.push({
      category: DEFAULT_EXPENSE_CATEGORY,
      description: e.description,
      netCents: 0,
      taxRateBp: isSelfAssessed(treatment) ? 2000 : 0,
      taxCents: 0,
      deductibleBp: getExpenseCategory(DEFAULT_EXPENSE_CATEGORY)!.defaultDeductibleBp,
    });
  writeLines(tx, e.id, allotPayable(lines, euroCents, treatment, shares), treatment);
}

/**
 * The euro amount, if it came from bank bookings (bank_matches.setsAmount) and wasn't changed since; else null. Only such
 * an amount may grow with a further booking or shrink when a match is removed.
 */
export function euroFromBank(tx: DbOrTx, e: Expense): number | null {
  if (!originalAmountOf(e)) return null;
  const { cents } = tx
    .select({ cents: sql<number>`coalesce(sum(${bankMatches.amountCents}), 0)` })
    .from(bankMatches)
    .where(and(eq(bankMatches.expenseId, e.id), eq(bankMatches.setsAmount, true)))
    .get()!;
  return cents && cents === e.grossCents ? cents : null;
}

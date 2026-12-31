import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { uvaFigures } from "../../shared/tax-filings";
import { parsePeriod } from "../../shared/tax-report";
import { createTestDb, type Db } from "../db/client";
import { bankAccounts, bankTransactions } from "../db/schema";
import { applyMatch, autoMatch, searchCandidates, unmatch, withSuggestions } from "./bank-matching";
import { getTransaction } from "./bank";
import { accountingExportSummary } from "./export-accounting";
import { createExpense, deleteExpense, type ExpenseCreateInput, getExpense, listExpenses, updateExpense } from "./expenses";
import { computeEar, computeUva } from "./tax";
import { createTaxFiling, FilingLockError } from "./tax-filings";
import { setTaxStatus } from "./tax-status-write";
import { seedSeller } from "./test-seller";
import { yearChecklist } from "./year-checklist";

const TODAY = "2026-12-22";
const LINE = { category: "software_abos", description: "Hosting", netCents: 0, taxRateBp: 2000, taxCents: 0, deductibleBp: 10000 };

function setup() {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis: "accrual" });
  const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
  let seq = 0;
  const booking = (amountCents: number, bookingDate = "2026-03-06", counterpartyName = "MUSTERCLOUD INC") =>
    db.insert(bankTransactions).values({ accountId: account.id, bookingDate, amountCents, counterpartyName, importHash: `h${++seq}` }).returning().get();
  const usd = (cents: number, more: ExpenseCreateInput = {}) =>
    createExpense(db, { supplierName: "Mustercloud, Inc.", supplierCountry: "US", vatTreatment: "reverse_charge", issueDate: "2026-03-05", originalCurrency: "USD", originalCents: cents, lines: [LINE], ...more });
  return { db, booking, usd };
}
const suggestions = (db: Db, id: number) => withSuggestions(db, [getTransaction(db, id)])[0]!.suggestions;
const assign = (db: Db, id: number, expenseId: number, amountCents: number) => applyMatch(db, id, { allocations: [{ expenseId, amountCents }] });

describe("original amount of an expense", () => {
  test("stored in pairs, euros are none", () => {
    const { db, usd } = setup();
    const e = usd(57);
    expect(e).toMatchObject({ originalCurrency: "USD", originalCents: 57, grossCents: 0, euroMissing: true, incomplete: false });
    expect(() => createExpense(db, { originalCurrency: "USD" })).toThrow(HTTPException);
    expect(createExpense(db, { originalCurrency: "EUR", originalCents: 57 })).toMatchObject({ originalCurrency: null, originalCents: null, euroMissing: false });
    expect(updateExpense(db, e.id, { notes: "x" })).toMatchObject({ originalCurrency: "USD", originalCents: 57 });
    expect(updateExpense(db, e.id, { originalCents: 60 })).toMatchObject({ originalCurrency: "USD", originalCents: 60 });
    expect(updateExpense(db, e.id, { originalCurrency: null })).toMatchObject({ originalCurrency: null, originalCents: null, euroMissing: false });
  });

  test("the list filter follows the euro amount typed in", () => {
    const { db, usd } = setup();
    const e = usd(57);
    const missing = () => listExpenses(db, { status: "euro_missing" }).map((x) => x.id);
    expect(missing()).toEqual([e.id]);
    expect(updateExpense(db, e.id, { lines: [{ ...LINE, netCents: 52, taxCents: 10 }] }).euroMissing).toBe(false);
    expect(missing()).toEqual([]);
  });
});

describe("bank matching", () => {
  test("suggested by name, rate and date, with the rate, never applied by itself", () => {
    const { db, booking, usd } = setup();
    const e = usd(57);
    const t = booking(-52);
    expect(autoMatch(db, { mode: "aggressive" })).toEqual({ matched: 0, locked: 0 });
    const [s] = suggestions(db, t.id);
    expect(s).toMatchObject({ id: e.id, amountCents: 52, original: { currency: "USD", cents: 57 }, confidence: "medium", auto: false });
    expect(s!.reasons.map((r) => r.code)).toEqual(["euro_missing", "rate_ok", "date_near", "name"]);
    expect(s!.reasons[1]!.label).toBe("Kurs plausibel (1 € = 1,0962 USD)");
  });

  test("an impossible rate is no suggestion, but can be found by hand", () => {
    const { db, booking, usd } = setup();
    usd(57);
    const t = booking(-520);
    expect(suggestions(db, t.id)).toEqual([]);
    const [found] = searchCandidates(db, { direction: "out", transactionId: t.id });
    expect(found).toMatchObject({ amountCents: 520, original: { cents: 57 } });
    expect(found!.reasons.map((r) => r.code)).toContain("rate_off");
  });

  test("rate and date alone are no suggestion", () => {
    const { db, booking, usd } = setup();
    const e = usd(2000);
    const t = booking(-1800, "2026-03-06", "GASTHAUS ZUR POST");
    expect(suggestions(db, t.id)).toEqual([]);
    expect(searchCandidates(db, { direction: "out", transactionId: t.id })[0]!.id).toBe(e.id);
  });

  test("a rate known from another expense narrows it down", () => {
    const { db, booking, usd } = setup();
    usd(2000);
    const t = booking(-1550);
    expect(suggestions(db, t.id)).toHaveLength(1);
    usd(11000, { supplierName: "Other LLC", issueDate: "2026-02-01", lines: [{ ...LINE, netCents: 10000, taxCents: 2000 }] });
    expect(suggestions(db, t.id)).toEqual([]);
  });

  test("months of a subscription: the invoice around the booking comes first", () => {
    const { db, booking, usd } = setup();
    usd(2000, { issueDate: "2026-01-05" });
    usd(2000, { issueDate: "2026-02-05" });
    const march = usd(2000);
    expect(suggestions(db, booking(-1820).id)[0]!.id).toBe(march.id);
  });

  test("confirming sets euro amount and payment date, removing takes both back", () => {
    const { db, booking, usd } = setup();
    // marked as paid by hand: the booking still counts, and knows better when
    const e = usd(57, { paidAt: "2026-03-05" });
    const t = booking(-52);
    assign(db, t.id, e.id, 52);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 52, netCents: 52, taxCents: 10, paidAt: "2026-03-06", euroMissing: false, originalCents: 57 });
    expect(getExpense(db, e.id)!.lines).toMatchObject([{ category: "software_abos", description: "Hosting", netCents: 52, taxRateBp: 2000, taxCents: 10 }]);
    expect(getTransaction(db, t.id).status).toBe("matched");
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, taxCents: 0, paidAt: null, euroMissing: true });
    expect(getExpense(db, e.id)!.lines).toMatchObject([{ category: "software_abos", netCents: 0 }]);
  });

  test("the debited amount is the amount payable for every VAT treatment", () => {
    const { db, booking, usd } = setup();
    const amounts = (treatment: "domestic" | "none" | "ig_acquisition", lines = [LINE]) => {
      const e = usd(1200, { vatTreatment: treatment, lines });
      assign(db, booking(-1100).id, e.id, 1100);
      const { netCents, taxCents, grossCents } = getExpense(db, e.id)!;
      return [netCents, taxCents, grossCents];
    };
    expect(amounts("domestic")).toEqual([917, 183, 1100]);
    expect(amounts("none")).toEqual([1100, 0, 1100]);
    expect(amounts("ig_acquisition")).toEqual([1100, 220, 1100]);
    // a draft without lines gets one
    expect(amounts("none", [])).toEqual([1100, 0, 1100]);
  });

  test("an amount typed in or changed by hand survives removing the match", () => {
    const { db, booking, usd } = setup();
    const typed = usd(2000, { lines: [{ ...LINE, netCents: 1820, taxCents: 364 }] });
    const t = booking(-1820);
    assign(db, t.id, typed.id, 1820);
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, typed.id)).toMatchObject({ grossCents: 1820, paidAt: null });

    const changed = usd(57);
    const t2 = booking(-52);
    assign(db, t2.id, changed.id, 52);
    updateExpense(db, changed.id, { lines: [{ ...LINE, netCents: 50, taxCents: 10 }] });
    unmatch(db, { transactionId: t2.id });
    expect(getExpense(db, changed.id)!.grossCents).toBe(50);
  });

  test("one booking for two receipts: each gets its part", async () => {
    const { db, booking, usd } = setup();
    const [a, b] = [usd(1000), usd(2000)];
    const t = booking(-2730);
    applyMatch(db, t.id, { allocations: [{ expenseId: a.id, amountCents: 910 }, { expenseId: b.id, amountCents: 1820 }] });
    expect([a, b].map((e) => getExpense(db, e.id)!.grossCents)).toEqual([910, 1820]);
    await deleteExpense(db, a.id, "/nonexistent");
    expect(getExpense(db, b.id)!.grossCents).toBe(1820);
    expect(getTransaction(db, t.id)).toMatchObject({ status: "open", remainingCents: 910 });
  });
});

describe("reports", () => {
  const march = parsePeriod("2026-03")!;

  test("counts nowhere without euros, and every report says so", () => {
    const { db, booking, usd } = setup();
    const e = usd(57);
    const text = `Euro-Betrag fehlt, deshalb nicht berücksichtigt: ${e.number} Mustercloud, Inc. (0,57 USD).`;
    expect(computeUva(db, march).warnings.join()).toContain(text);
    expect(computeUva(db, parsePeriod("2026-04")!).warnings).toEqual([]);
    expect(computeEar(db, 2026).warnings.join()).toContain(text);
    expect(accountingExportSummary(db, { from: "2026-01-01", to: "2026-12-31" }, {} as never)).toMatchObject({ expenses: 0, warnings: [`Euro-Betrag fehlt, nicht enthalten: ${e.number} (0,57 USD).`] });
    const item = () => yearChecklist(db, 2026, { today: TODAY }).items.find((i) => i.key === "euro-missing");
    expect(item()).toMatchObject({ state: "todo", title: "1 Ausgabe hat noch keinen Euro-Betrag" });

    assign(db, booking(-52).id, e.id, 52);
    expect(computeUva(db, march).warnings.join()).not.toContain("Euro-Betrag");
    expect(computeEar(db, 2026).expensesCents).toBe(52);
    expect(item()).toBeUndefined();
  });

  test("a filed period refuses the euro amount, and nothing is written", () => {
    const { db, booking, usd } = setup();
    const e = usd(5700);
    createTaxFiling(db, { kind: "uva", periodKey: "2026-03", filedOn: TODAY, note: "", euServicesIn021: false, expected: { ...uvaFigures(computeUva(db, march)) } }, TODAY);
    const t = booking(-5200);
    expect(() => assign(db, t.id, e.id, 5200)).toThrow(FilingLockError);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, paidAt: null });
    expect(getTransaction(db, t.id).status).toBe("open");
  });
});

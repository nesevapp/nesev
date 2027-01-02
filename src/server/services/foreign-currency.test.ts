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
    const e = usd(57);
    const t = booking(-52);
    assign(db, t.id, e.id, 52);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 52, netCents: 52, taxCents: 10, paidAt: "2026-03-06", euroMissing: false, originalCents: 57 });
    expect(getExpense(db, e.id)!.lines).toMatchObject([{ category: "software_abos", description: "Hosting", netCents: 52, taxRateBp: 2000, taxCents: 10 }]);
    expect(getTransaction(db, t.id).status).toBe("matched");
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, taxCents: 0, paidAt: null, euroMissing: true });
    expect(getExpense(db, e.id)!.lines).toMatchObject([{ category: "software_abos", netCents: 0 }]);
  });

  test("a payment date set by hand stays, before and after removing the match; the reports use the booking", () => {
    const { db, booking, usd } = setup();
    const e = usd(5700, { issueDate: "2025-12-30", paidAt: "2025-12-31" });
    const t = booking(-5200, "2026-01-02");
    expect(suggestions(db, t.id)[0]!.id).toBe(e.id);
    assign(db, t.id, e.id, 5200);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 5200, paidAt: "2025-12-31" });
    expect([2025, 2026].map((y) => computeEar(db, y).expensesCents)).toEqual([0, 5200]);
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, paidAt: "2025-12-31", euroMissing: true });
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

describe("VAT treatment", () => {
  const amounts = (db: Db, id: number) => {
    const { netCents, taxCents, grossCents } = getExpense(db, id)!;
    return [netCents, taxCents, grossCents];
  };

  test("a draft without lines gets no invented VAT, except where the recipient owes it", () => {
    const { db, booking, usd } = setup();
    const filled = (more: ExpenseCreateInput) => {
      const e = usd(120000, { lines: [], ...more });
      assign(db, booking(-110000).id, e.id, 110000);
      return [...amounts(db, e.id), getExpense(db, e.id)!.lines[0]!.taxRateBp];
    };
    expect(filled({ supplierCountry: "AT", vatTreatment: "domestic" })).toEqual([110000, 0, 110000, 0]);
    expect(filled({ vatTreatment: "import" })).toEqual([110000, 0, 110000, 0]);
    expect(filled({})).toEqual([110000, 22000, 110000, 2000]);
  });

  test("a draft gets its number with the amount from the bank, in the year of its date", () => {
    const { db, booking, usd } = setup();
    const e = usd(57, { lines: [] });
    expect(e.number).toBeNull();
    const t = booking(-52, "2027-01-02");
    assign(db, t.id, e.id, 52);
    expect(getExpense(db, e.id)!.number).toBe("ER-2026-0001");
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)!.number).toBe("ER-2026-0001");
  });

  test("changing it keeps the amount debited, and the match can still be removed", () => {
    const { db, booking, usd } = setup();
    const e = usd(1200, { vatTreatment: "domestic" });
    const t = booking(-1100);
    assign(db, t.id, e.id, 1100);
    const to = (vatTreatment: "domestic" | "reverse_charge" | "none") => {
      updateExpense(db, e.id, { vatTreatment });
      return amounts(db, e.id);
    };
    expect(to("reverse_charge")).toEqual([1100, 220, 1100]);
    expect(to("domestic")).toEqual([917, 183, 1100]);
    expect(to("none")).toEqual([1100, 0, 1100]);
    expect(to("reverse_charge")).toEqual([1100, 220, 1100]);
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, euroMissing: true, paidAt: null });
  });

  test("a plain euro expense keeps net and tax as before", () => {
    const { db } = setup();
    const e = createExpense(db, { supplierName: "Muster GmbH", lines: [{ ...LINE, netCents: 1000, taxCents: 200 }] });
    updateExpense(db, e.id, { vatTreatment: "reverse_charge" });
    expect(amounts(db, e.id)).toEqual([1000, 200, 1000]);
  });
});

describe("an expense that gets its currency after the match", () => {
  const plain = { originalCurrency: null, originalCents: null };

  test("takes the amount debited, like a fresh match", () => {
    const { db, booking, usd } = setup();
    const e = usd(2000, { ...plain, lines: [{ ...LINE, netCents: 2000, taxCents: 400 }] });
    const t = booking(-1820);
    assign(db, t.id, e.id, 1820);
    expect(getExpense(db, e.id)!.paidAt).toBeNull();
    const after = updateExpense(db, e.id, { originalCurrency: "USD", originalCents: 2000, lines: [LINE] });
    expect(after).toMatchObject({ grossCents: 1820, taxCents: 364, paidAt: "2026-03-06", euroMissing: false });
    unmatch(db, { transactionId: t.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, paidAt: null, euroMissing: true });
    expect(suggestions(db, t.id)[0]!.id).toBe(e.id);
  });

  test("lines that held the foreign amounts give the proportions", () => {
    const { db, booking, usd } = setup();
    const lines = [{ ...LINE, netCents: 1500, taxCents: 300 }, { ...LINE, category: "buero", netCents: 500, taxCents: 100 }];
    const e = usd(2000, { ...plain, lines });
    for (const cents of [900, 920]) assign(db, booking(-cents).id, e.id, cents);
    const after = updateExpense(db, e.id, { originalCurrency: "USD", originalCents: 2000, lines: lines.map((l) => ({ ...l, netCents: 0, taxCents: 0 })) });
    expect(after.lines.map((l) => [l.netCents, l.taxCents])).toEqual([[1365, 273], [455, 91]]);
  });

  test("several lines without known proportions: the first gets all", () => {
    const { db, booking, usd } = setup();
    const e = usd(3000, { lines: [LINE, { ...LINE, category: "buero" }] });
    assign(db, booking(-2700).id, e.id, 2700);
    expect(getExpense(db, e.id)!.lines.map((l) => l.netCents)).toEqual([2700, 0]);
  });

  test("a filed period refuses it", () => {
    const { db, booking, usd } = setup();
    const e = usd(2000, { ...plain, lines: [{ ...LINE, netCents: 2000, taxCents: 400 }] });
    assign(db, booking(-1820).id, e.id, 1820);
    const march = parsePeriod("2026-03")!;
    createTaxFiling(db, { kind: "uva", periodKey: "2026-03", filedOn: TODAY, note: "", euServicesIn021: false, expected: { ...uvaFigures(computeUva(db, march)) } }, TODAY);
    expect(() => updateExpense(db, e.id, { originalCurrency: "USD", originalCents: 2000, lines: [LINE] })).toThrow(FilingLockError);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 2000, originalCurrency: null });
  });
});

describe("several bookings for one receipt", () => {
  const find = (db: Db, transactionId: number, q?: string) => searchCandidates(db, { direction: "out", q, transactionId });

  test("a further one is found by search only, adds to the amount and takes back only its share", () => {
    const { db, booking, usd } = setup();
    const e = usd(10000);
    const [main, fee] = [booking(-9100), booking(-90, "2026-03-09")];
    assign(db, main.id, e.id, 9100);
    expect(suggestions(db, fee.id)).toEqual([]);
    expect(autoMatch(db, { mode: "aggressive" })).toEqual({ matched: 0, locked: 0 });
    expect(find(db, fee.id)).toEqual([]);
    const [found] = find(db, fee.id, "muster");
    expect(found).toMatchObject({ id: e.id, amountCents: 90, bankCents: 9100, original: { cents: 10000 }, auto: false });
    expect(found!.reasons.map((r) => r.code)).toContain("adds_amount");

    assign(db, fee.id, e.id, 90);
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 9190, taxCents: 1838, paidAt: "2026-03-09" });
    expect(computeEar(db, 2026).expensesCents).toBe(9190);
    unmatch(db, { transactionId: main.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 90, paidAt: "2026-03-09" });
    assign(db, main.id, e.id, 9100);
    unmatch(db, { transactionId: fee.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 9100, paidAt: "2026-03-06" });
    unmatch(db, { transactionId: main.id });
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, paidAt: null, euroMissing: true });
  });

  test("lines split by hand keep their proportions", () => {
    const { db, booking, usd } = setup();
    const e = usd(10000, { lines: [LINE, { ...LINE, category: "buero" }] });
    const [a, b] = [booking(-4500), booking(-4500, "2026-04-06")];
    assign(db, a.id, e.id, 4500);
    const nets = () => getExpense(db, e.id)!.lines.map((l) => l.netCents);
    expect(nets()).toEqual([4500, 0]);
    updateExpense(db, e.id, { lines: [{ ...LINE, netCents: 3000, taxCents: 600 }, { ...LINE, category: "buero", netCents: 1500, taxCents: 300 }] });
    assign(db, b.id, e.id, 4500);
    expect(nets()).toEqual([6000, 3000]);
    unmatch(db, { transactionId: b.id });
    expect(nets()).toEqual([3000, 1500]);
  });

  test("an amount typed by hand never grows", () => {
    const { db, booking, usd } = setup();
    const e = usd(10000, { paidAt: "2026-03-06", lines: [{ ...LINE, netCents: 9100, taxCents: 1820 }] });
    const t = booking(-90);
    expect(find(db, t.id, "muster")).toEqual([]);
    assign(db, t.id, e.id, 90);
    expect(getExpense(db, e.id)!.grossCents).toBe(9100);
    // nor one corrected after the match
    const c = usd(5000, { supplierName: "Andere Inc." });
    assign(db, booking(-4500).id, c.id, 4500);
    updateExpense(db, c.id, { lines: [{ ...LINE, netCents: 4600, taxCents: 920 }] });
    expect(find(db, t.id, "andere")).toEqual([]);
  });
});

describe("refund in a foreign currency", () => {
  test("no booking fits: not offered, an outgoing one is refused, the texts say to type the euros", () => {
    const { db, booking, usd } = setup();
    const e = usd(-2000);
    const t = booking(-1800);
    expect(suggestions(db, t.id)).toEqual([]);
    expect(searchCandidates(db, { direction: "out", q: "muster", transactionId: t.id })).toEqual([]);
    expect(() => assign(db, t.id, e.id, 1800)).toThrow("Gutschrift");
    expect(getExpense(db, e.id)).toMatchObject({ grossCents: 0, euroMissing: true });
    expect(computeEar(db, 2026).warnings.join()).toContain("Bei Gutschriften den Euro-Betrag in der Ausgabe eintragen");
    updateExpense(db, e.id, { lines: [{ ...LINE, netCents: -1800, taxCents: -360 }] });
    expect(() => assign(db, t.id, e.id, 1800)).toThrow("Gutschrift");
    expect(getExpense(db, e.id)!.grossCents).toBe(-1800);
  });
});

describe("what to check after a match", () => {
  test("the suggestion says so: treatment „Inland“, several lines", () => {
    const { db, booking, usd } = setup();
    const hints = (more: ExpenseCreateInput) => {
      const e = usd(1200, more);
      const t = booking(-1100);
      return searchCandidates(db, { direction: "out", transactionId: t.id }).find((s) => s.id === e.id)!.hints;
    };
    expect(hints({})).toEqual([]);
    expect(hints({ vatTreatment: "domestic" }).join()).toContain("Umsatzsteuer");
    expect(hints({ vatTreatment: "domestic", supplierUid: "ATU12345678" })).toEqual([]);
    expect(hints({ lines: [LINE, LINE, LINE] }).join()).toContain("3 Positionen");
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

  test("Austrian input VAT on a receipt in a foreign currency is questioned", () => {
    const { db, booking, usd } = setup();
    const e = usd(120000, { supplierCountry: "AT", vatTreatment: "domestic" });
    assign(db, booking(-110000).id, e.id, 110000);
    const warnings = () => computeUva(db, march).warnings.join();
    const item = () => yearChecklist(db, 2026, { today: TODAY }).items.find((i) => i.key === "foreign-vat");
    expect(warnings()).toContain(`KZ 060 (${e.number})`);
    expect(item()).toMatchObject({ state: "info", links: [{ target: { kind: "expense", id: e.id } }] });
    updateExpense(db, e.id, { supplierUid: "ATU12345678" });
    expect(warnings()).not.toContain("KZ 060");
    expect(item()).toBeUndefined();
  });

  test("an original amount entered as euros is reported, and is no known rate", () => {
    const { db, booking, usd } = setup();
    usd(2000);
    const t = booking(-1700); // 1 € = 1,18 USD
    const e = usd(500000, { supplierName: "Andere Inc.", lines: [{ ...LINE, netCents: 500000, taxCents: 100000 }] });
    expect(suggestions(db, t.id)).toHaveLength(1);
    const text = `${e.number} Andere Inc. (5.000,00 USD)`;
    const item = () => yearChecklist(db, 2026, { today: TODAY }).items.find((i) => i.key === "unconverted");
    expect(computeUva(db, march).warnings.join()).toContain(text);
    expect(computeEar(db, 2026).warnings.join()).not.toContain(text); // not paid, not in the EAR
    expect(item()).toMatchObject({ state: "todo" });
    updateExpense(db, e.id, { paidAt: "2026-03-07" });
    expect(computeEar(db, 2026).warnings.join()).toContain(text);
    // the bank really debited that much
    updateExpense(db, e.id, { paidAt: null });
    assign(db, booking(-500000).id, e.id, 500000);
    expect(computeUva(db, march).warnings.join() + computeEar(db, 2026).warnings.join()).not.toContain(text);
    expect(item()).toBeUndefined();
  });

  test("a missing euro amount is reported where the expense would count: the year of the payment", () => {
    const { db, usd } = setup();
    setTaxStatus(db, { vatBasis: "cash" });
    const e = usd(1200, { vatTreatment: "domestic", issueDate: "2025-12-29", paidAt: "2026-01-04" });
    const missing = (warnings: string[]) => warnings.join().includes(`Euro-Betrag fehlt, deshalb nicht berücksichtigt: ${e.number}`);
    expect([2025, 2026].map((y) => missing(computeEar(db, y).warnings))).toEqual([false, true]);
    expect(["2025-12", "2026-01"].map((p) => missing(computeUva(db, parsePeriod(p)!).warnings))).toEqual([false, true]);
    for (const y of [2025, 2026]) expect(yearChecklist(db, y, { today: TODAY }).items.find((i) => i.key === "euro-missing")).toBeDefined();
    // self-assessed tax belongs to the invoice's month
    updateExpense(db, e.id, { vatTreatment: "reverse_charge" });
    expect(["2025-12", "2026-01"].map((p) => missing(computeUva(db, parsePeriod(p)!).warnings))).toEqual([true, false]);
  });
});

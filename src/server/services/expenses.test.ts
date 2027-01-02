import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  calcExpenseTotals,
  deductibleTaxCents,
  defaultVatTreatment,
  expenseFullCents,
  expenseTaxCents,
  netFromGross,
  splitExpenseLine,
  type VatTreatment,
} from "../../shared/expenses";
import type { ExpenseLineInput } from "../../shared/schemas/expense";
import { createTestDb } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, expenseLines, expenses } from "../db/schema";
import {
  createDraftsFromFiles,
  createExpense,
  deleteExpense,
  getExpense,
  listExpenses,
  removeExpenseAttachment,
  setExpenseAttachment,
  setExpensePaid,
  supplierBusinessShares,
  supplierSuggestions,
  updateExpense,
} from "./expenses";
import { applyMatch } from "./bank-matching";
import { linkMail, writeMailFile } from "./mails";

const dataDir = mkdtempSync(join(tmpdir(), "nesev-expenses-test-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const line = (over: Partial<ExpenseLineInput> = {}): ExpenseLineInput => ({
  category: "software_abos",
  description: "",
  netCents: 1000,
  taxRateBp: 2000,
  taxCents: 200,
  deductibleBp: 10000,
  businessShareBp: 10000,
  ...over,
});

const pdf = (name = "beleg.pdf") => new File(["%PDF-1.4 test"], name, { type: "application/pdf" });

function statusOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof HTTPException) return err.status;
    throw err;
  }
  return undefined;
}

describe("shared helpers", () => {
  test("expenseTaxCents rounds half away from zero", () => {
    expect(expenseTaxCents(1000, 2000)).toBe(200);
    expect(expenseTaxCents(1234, 2000)).toBe(247); // 246.8
    expect(expenseTaxCents(25, 2000)).toBe(5);
    expect(expenseTaxCents(-1234, 2000)).toBe(-247);
  });

  test("netFromGross back-calculates and net + tax = gross", () => {
    expect(netFromGross(1200, 2000)).toEqual({ netCents: 1000, taxCents: 200 });
    expect(netFromGross(1999, 2000)).toEqual({ netCents: 1666, taxCents: 333 });
    expect(netFromGross(1130, 1300)).toEqual({ netCents: 1000, taxCents: 130 });
    expect(netFromGross(500, 0)).toEqual({ netCents: 500, taxCents: 0 });
    for (const gross of [1, 99, 1001, 4711, 123456]) {
      for (const rate of [2000, 1300, 1000]) {
        const { netCents, taxCents } = netFromGross(gross, rate);
        expect(netCents + taxCents).toBe(gross);
        expect(Math.abs(expenseTaxCents(netCents, rate) - taxCents)).toBeLessThanOrEqual(1);
      }
    }
  });

  test("deductibleTaxCents applies the share", () => {
    expect(deductibleTaxCents({ taxCents: 333, deductibleBp: 5000, businessShareBp: 10000 })).toBe(167);
    expect(deductibleTaxCents({ taxCents: 200, deductibleBp: 0, businessShareBp: 10000 })).toBe(0);
    // one rounding for both shares: 333 × 50 % × 50 % = 83.25
    expect(deductibleTaxCents({ taxCents: 333, deductibleBp: 5000, businessShareBp: 5000 })).toBe(83);
  });

  test("totals: self-assessed tax is not payable to the supplier", () => {
    const lines = [line(), line({ netCents: 500, taxCents: 65, taxRateBp: 1300 })];
    expect(calcExpenseTotals(lines, "domestic")).toEqual({ netCents: 1500, taxCents: 265, grossCents: 1765 });
    expect(calcExpenseTotals(lines, "reverse_charge")).toEqual({ netCents: 1500, taxCents: 265, grossCents: 1500 });
    expect(calcExpenseTotals(lines, "ig_acquisition").grossCents).toBe(1500);
  });

  test("defaultVatTreatment", () => {
    expect(defaultVatTreatment("AT", "ATU12345678")).toBe("domestic");
    expect(defaultVatTreatment("DE", "DE123456789")).toBe("reverse_charge");
    expect(defaultVatTreatment("DE", "")).toBe("domestic");
    expect(defaultVatTreatment("US")).toBe("reverse_charge");
  });
});

describe("expenses service", () => {
  test("create assigns ER numbers per issue year and caches totals", () => {
    const db = createTestDb();
    const a = createExpense(db, { supplierName: "A1", issueDate: "2026-03-01", lines: [line()] });
    const b = createExpense(db, { supplierName: "B", issueDate: "2026-03-02", lines: [] });
    const c = createExpense(db, { supplierName: "C", issueDate: "2025-12-31", lines: [line()] });
    expect(a.number).toBe("ER-2026-0001");
    expect(b.number).toBeNull();
    expect(c.number).toBe("ER-2025-0001");
    expect(a).toMatchObject({ netCents: 1000, taxCents: 200, grossCents: 1200, incomplete: false });
    expect(b.incomplete).toBe(true);
  });

  test("a draft gets its number with its first lines, in the year of its real date", () => {
    const db = createTestDb();
    const numbers = (id: number, ...updates: Parameters<typeof updateExpense>[2][]) => updates.map((u) => updateExpense(db, id, u).number);
    const draft = () => createExpense(db, {}).id; // dropped receipt: dated today
    // filling in last year's receipts takes nothing from this year's sequence, in whatever order they are done
    const [a, b] = [draft(), draft()];
    expect(numbers(b, { issueDate: "2024-03-05", lines: [line()] })).toEqual(["ER-2024-0001"]);
    expect(numbers(a, { supplierName: "A" }, { issueDate: "2024-02-01" }, { lines: [line()] })).toEqual([null, null, "ER-2024-0002"]);
    expect(createExpense(db, { issueDate: "2025-01-01", lines: [line()] }).number).toBe("ER-2025-0001");
    // from then on it stays, whatever changes
    expect(numbers(a, { issueDate: "2025-02-01" }, { lines: [line({ netCents: 5 })] }, { lines: [] }, { lines: [line()] })).toEqual(Array(4).fill("ER-2024-0002"));
  });

  test("a draft numbered on creation by an older version: a date in another year gives it a number there", () => {
    const db = createTestDb();
    const { id } = createExpense(db, { issueDate: "2027-01-02" });
    db.update(expenses).set({ number: "ER-2027-0001" }).where(eq(expenses.id, id)).run();
    expect(updateExpense(db, id, { issueDate: "2027-02-01", supplierName: "X" }).number).toBe("ER-2027-0001");
    expect(updateExpense(db, id, { issueDate: "2026-12-30", lines: [line()] }).number).toBe("ER-2026-0001");
  });

  test("update keeps totals consistent with lines and treatment", () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X", issueDate: "2026-01-10", lines: [line()] });

    const twoLines = updateExpense(db, e.id, {
      lines: [line(), line({ category: "bewirtung", netCents: 3000, taxRateBp: 1000, taxCents: 301, deductibleBp: 5000 })],
    });
    expect(twoLines.lines.map((l) => l.position)).toEqual([0, 1]);
    expect(twoLines).toMatchObject({ netCents: 4000, taxCents: 501, grossCents: 4501 });

    // Changing only the treatment recomputes the cache from the stored lines.
    const rc = updateExpense(db, e.id, { vatTreatment: "reverse_charge" });
    expect(rc).toMatchObject({ netCents: 4000, taxCents: 501, grossCents: 4000 });

    // "none" normalizes lines to 0 %.
    const none = updateExpense(db, e.id, { vatTreatment: "none" });
    expect(none).toMatchObject({ netCents: 4000, taxCents: 0, grossCents: 4000 });
    expect(none.lines.every((l) => l.taxRateBp === 0 && l.taxCents === 0)).toBe(true);

    // Updating other fields keeps lines and totals.
    const renamed = updateExpense(db, e.id, { supplierName: "Y" });
    expect(renamed).toMatchObject({ supplierName: "Y", netCents: 4000, vatTreatment: "none" });
    expect(renamed.lines).toHaveLength(2);

    const cleared = updateExpense(db, e.id, { lines: [] });
    expect(cleared).toMatchObject({ netCents: 0, taxCents: 0, grossCents: 0, incomplete: true });
  });

  test("mark paid / unpaid", () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X", lines: [line()] });
    expect(setExpensePaid(db, e.id, "2026-02-01").paidAt).toBe("2026-02-01");
    expect(setExpensePaid(db, e.id, null).paidAt).toBeNull();
    expect(statusOf(() => setExpensePaid(db, 999, null))).toBe(404);
  });

  test("list filters", () => {
    const db = createTestDb();
    const a = createExpense(db, {
      supplierName: "Hetzner Online",
      issueDate: "2026-01-05",
      lines: [line({ category: "software_abos" })],
      paidAt: "2026-01-06",
    });
    const b = createExpense(db, {
      supplierName: "Billa",
      issueDate: "2026-02-05",
      description: "Bürobedarf 100%_",
      lines: [line({ category: "buero" }), line({ category: "bewirtung" })],
    });
    const draft = createExpense(db, { issueDate: "2026-03-01" });

    const ids = (f: Parameters<typeof listExpenses>[1]) => listExpenses(db, f).map((r) => r.id);
    expect(ids({})).toEqual([draft.id, b.id, a.id]);
    expect(ids({ from: "2026-02-01", to: "2026-02-28" })).toEqual([b.id]);
    expect(ids({ category: "bewirtung" })).toEqual([b.id]);
    expect(ids({ q: "hetz" })).toEqual([a.id]);
    expect(ids({ q: "100%_" })).toEqual([b.id]);
    expect(ids({ q: "ER-2026-0002" })).toEqual([b.id]);
    expect(ids({ status: "paid" })).toEqual([a.id]);
    expect(ids({ status: "open" })).toEqual([draft.id, b.id]);
    expect(ids({ status: "incomplete" })).toEqual([draft.id]);

    const row = listExpenses(db, { q: "billa" })[0]!;
    expect(row.categories.sort()).toEqual(["bewirtung", "buero"]);
    expect(row.lineCount).toBe(2);
  });

  test("attachments: upload, replace, filter, remove, delete removes file", async () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X", issueDate: "2026-04-01", lines: [line()] });
    const first = await setExpenseAttachment(db, e.id, pdf("rechnung.pdf"), dataDir);
    expect(first.attachmentPath).toMatch(/^receipts\/2026\/ER-2026-0001-\d+\.pdf$/);
    expect(first.attachmentName).toBe("rechnung.pdf");
    const firstFile = join(dataDir, first.attachmentPath!);
    expect(existsSync(firstFile)).toBe(true);
    expect(listExpenses(db, { attachment: "with" }).map((r) => r.id)).toEqual([e.id]);
    expect(listExpenses(db, { attachment: "without" })).toEqual([]);

    await Bun.sleep(2);
    const png = new File([new Uint8Array([137, 80, 78, 71])], "foto.png", { type: "image/png" });
    const replaced = await setExpenseAttachment(db, e.id, png, dataDir);
    expect(replaced.attachmentPath).toEndWith(".png");
    expect(existsSync(firstFile)).toBe(false);

    const removed = await removeExpenseAttachment(db, e.id, dataDir);
    expect(removed.attachmentPath).toBeNull();
    expect(existsSync(join(dataDir, replaced.attachmentPath!))).toBe(false);

    const withFile = await setExpenseAttachment(db, e.id, pdf(), dataDir);
    const path = join(dataDir, withFile.attachmentPath!);
    await deleteExpense(db, e.id, dataDir);
    expect(getExpense(db, e.id)).toBeUndefined();
    expect(db.select().from(expenseLines).where(eq(expenseLines.expenseId, e.id)).all()).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("attachment validation", async () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X" });
    const txt = new File(["hi"], "notes.txt", { type: "text/plain" });
    await expect(setExpenseAttachment(db, e.id, txt, dataDir)).rejects.toThrow("Nur PDF");
    // generic MIME type falls back to the extension
    const octet = new File(["x"], "scan.JPEG", { type: "application/octet-stream" });
    expect((await setExpenseAttachment(db, e.id, octet, dataDir)).attachmentPath).toEndWith(".jpg");
  });

  test("delete cascades bank matches", async () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X", lines: [line()] });
    const acc = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
    const tx = db
      .insert(bankTransactions)
      .values({ accountId: acc.id, bookingDate: "2026-01-01", amountCents: -1200, importHash: "h1" })
      .returning()
      .get();
    db.insert(bankMatches).values({ transactionId: tx.id, expenseId: e.id, amountCents: 1200 }).run();
    await deleteExpense(db, e.id, dataDir);
    expect(db.select().from(bankMatches).all()).toEqual([]);
    expect(db.select().from(expenses).all()).toEqual([]);
  });

  test("deleting a matched expense reopens its bank transaction", async () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "X", lines: [line()] }); // 12,00 gross
    const acc = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
    const tx = db
      .insert(bankTransactions)
      .values({ accountId: acc.id, bookingDate: "2026-01-01", amountCents: -1200, importHash: "h1" })
      .returning()
      .get();
    applyMatch(db, tx.id, { allocations: [{ expenseId: e.id, amountCents: 1200 }] });
    expect(db.select().from(bankTransactions).get()!.status).toBe("matched");
    await deleteExpense(db, e.id, dataDir);
    expect(db.select().from(bankMatches).all()).toEqual([]);
    expect(db.select().from(bankTransactions).get()!.status).toBe("open");
  });

  test("deleting an expense removes the mail copy only it refers to", async () => {
    const db = createTestDb();
    const [e, other] = [createExpense(db, { supplierName: "X" }), createExpense(db, { supplierName: "Y" })];
    const meta = { messageId: "<1@example.com>", sender: "rechnung@example.com", subject: "Rechnung", sentAt: null };
    const store = async (text: string, ids: number[]) => {
      const file = await writeMailFile(db, new TextEncoder().encode(text), null, dataDir);
      linkMail(db, file, meta, ids.map((expenseId) => ({ expenseId })));
      return join(dataDir, file.storedPath);
    };
    const own = await store("eins", [e.id]);
    const shared = await store("zwei", [e.id, other.id]);
    await deleteExpense(db, e.id, dataDir);
    expect([existsSync(own), existsSync(shared)]).toEqual([false, true]);
    await deleteExpense(db, other.id, dataDir);
    expect(existsSync(shared)).toBe(false);
  });

  test("a linked mail counts as the receipt of an expense without attachment", async () => {
    const db = createTestDb();
    const [bare, mailed, both] = ["ohne", "Mail", "beides"].map((supplierName) => createExpense(db, { supplierName, issueDate: "2026-04-01", lines: [line()] }));
    await setExpenseAttachment(db, both!.id, pdf(), dataDir);
    const file = await writeMailFile(db, new TextEncoder().encode("Beleg im Text"), null, dataDir);
    const ref = { sender: "Muster <rechnung@example.com>", subject: "Beleg", sentAt: "2026-04-01T08:00:00.000Z" };
    const mailId = linkMail(db, file, { messageId: "", ...ref }, [{ expenseId: mailed!.id }, { expenseId: both!.id }]);

    const ids = (attachment?: "with" | "without") => listExpenses(db, { attachment }).map((e) => e.id).sort();
    expect(ids()).toEqual([bare!.id, mailed!.id, both!.id]);
    expect(ids("with")).toEqual([mailed!.id, both!.id]);
    expect(ids("without")).toEqual([bare!.id]);
    const flags = listExpenses(db, {}).map((e) => [e.id, e.hasMail] as const);
    expect(new Map(flags)).toEqual(new Map([[bare!.id, false], [mailed!.id, true], [both!.id, true]]));
    expect(getExpense(db, mailed!.id)!.mails).toEqual([{ id: mailId, ...ref, invoiceMissing: false }]);
    expect(getExpense(db, bare!.id)!.mails).toEqual([]);
  });

  test("concurrent receipt uploads leave exactly the stored file on disk", async () => {
    const db = createTestDb();
    const dir = mkdtempSync(join(tmpdir(), "nesev-expenses-race-"));
    const e = createExpense(db, { supplierName: "X", issueDate: "2026-04-01", lines: [line()] });
    await setExpenseAttachment(db, e.id, pdf("alt.pdf"), dir);
    await Promise.all([1, 2, 3].map((i) => setExpenseAttachment(db, e.id, pdf(`neu-${i}.pdf`), dir)));
    const row = getExpense(db, e.id)!;
    expect(readdirSync(join(dir, "receipts", "2026")).map((f) => `receipts/2026/${f}`)).toEqual([row.attachmentPath!]);
    // removed meanwhile: the new file is dropped and the upload fails with 404
    const pending = setExpenseAttachment(db, e.id, pdf("spät.pdf"), dir);
    // caught before the delete: it may fail while that is still running (unhandled rejection otherwise).
    // Not expect().rejects: Bun waits for the promise right there, before the delete.
    const refused = pending.catch((err: Error) => err);
    await deleteExpense(db, e.id, dir);
    expect(String(await refused)).toContain("Ausgabe nicht gefunden");
    expect(readdirSync(join(dir, "receipts", "2026"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("drafts from files: a failing file write leaves no empty draft behind", async () => {
    const db = createTestDb();
    const dir = mkdtempSync(join(tmpdir(), "nesev-expenses-ro-"));
    const yearDir = join(dir, "receipts", new Date().toISOString().slice(0, 4));
    mkdirSync(yearDir, { recursive: true });
    chmodSync(yearDir, 0o500);
    try {
      await expect(createDraftsFromFiles(db, [pdf("a.pdf"), pdf("b.pdf")], dir)).rejects.toThrow();
      expect(listExpenses(db)).toEqual([]);
    } finally {
      chmodSync(yearDir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("drafts from files: one incomplete expense per receipt, today's date", async () => {
    const db = createTestDb();
    const drafts = await createDraftsFromFiles(db, [pdf("a.pdf"), pdf("b-rechnung.pdf")], dataDir);
    expect(drafts).toHaveLength(2);
    expect(drafts.map((d) => d.attachmentName)).toEqual(["a.pdf", "b-rechnung.pdf"]);
    expect(drafts.every((d) => d.incomplete && d.attachmentPath && d.number === null)).toBe(true);
    // invalid files reject the whole batch before anything is created
    await expect(
      createDraftsFromFiles(db, [pdf(), new File(["x"], "x.exe", { type: "application/x-msdownload" })], dataDir),
    ).rejects.toThrow();
    expect(listExpenses(db)).toHaveLength(2);
  });

  test("supplier suggestions: distinct, latest data wins, most used first", () => {
    const db = createTestDb();
    createExpense(db, {
      supplierName: "Adobe",
      supplierCountry: "IE",
      supplierUid: "IE0000000",
      vatTreatment: "reverse_charge",
      issueDate: "2026-01-01",
      lines: [line({ category: "software_abos" })],
    });
    createExpense(db, {
      supplierName: "adobe",
      supplierCountry: "IE",
      supplierUid: "IE6364992H",
      vatTreatment: "reverse_charge",
      issueDate: "2026-02-01",
      description: "Creative Cloud",
      lines: [line({ category: "software_abos", taxRateBp: 2000 })],
    });
    createExpense(db, { supplierName: "A1 Telekom", issueDate: "2026-01-15", lines: [line({ category: "telefon_internet" })] });
    createExpense(db, { supplierName: "", issueDate: "2026-03-01" }); // drafts are ignored

    const all = supplierSuggestions(db);
    expect(all.map((s) => s.name)).toEqual(["adobe", "A1 Telekom"]);
    expect(all[0]).toMatchObject({
      uid: "IE6364992H",
      country: "IE",
      vatTreatment: "reverse_charge",
      category: "software_abos",
      taxRateBp: 2000,
      description: "Creative Cloud",
      count: 2,
      lastIssueDate: "2026-02-01",
    });
    expect(supplierSuggestions(db, "tel").map((s) => s.name)).toEqual(["A1 Telekom"]);
    // prefix matches rank before more frequently used substring matches
    expect(supplierSuggestions(db, "a1").map((s) => s.name)).toEqual(["A1 Telekom"]);
    expect(supplierSuggestions(db, "a", 1)).toHaveLength(1);
  });
});

describe("Privatanteil (businessShareBp)", () => {
  const internet = { netCents: 5000, taxCents: 1000, deductibleBp: 10000, businessShareBp: 5000 };

  test("Internet 60 € at 50 % betrieblich: Vorsteuer 5 €, Betriebsausgabe 25 €, privat 30 €", () => {
    expect(splitExpenseLine(internet, "domestic", false)).toEqual({ capitalizedCents: 0, deductibleCents: 500, costCents: 2500, privateCents: 3000 });
    expect(splitExpenseLine({ ...internet, businessShareBp: 10000 }, "domestic", false)).toEqual({ capitalizedCents: 0, deductibleCents: 1000, costCents: 5000, privateCents: 0 });
    expect(splitExpenseLine({ ...internet, businessShareBp: 0 }, "domestic", false)).toEqual({ capitalizedCents: 0, deductibleCents: 0, costCents: 0, privateCents: 6000 });
  });

  test("reverse charge: self-assessed tax deductible × share, Privatanteil includes its share of the owed tax", () => {
    // 100 € net + 20 € self-assessed, 50 %: Vorsteuer 10, cost 50, privat 60 (= 50 % of 120)
    expect(splitExpenseLine({ netCents: 10000, taxCents: 2000, deductibleBp: 10000, businessShareBp: 5000 }, "reverse_charge", false)).toEqual({
      capitalizedCents: 0,
      deductibleCents: 1000,
      costCents: 5000,
      privateCents: 6000,
    });
  });

  test("Kleinunternehmer: no Vorsteuer, business share of gross is cost", () => {
    expect(splitExpenseLine(internet, "domestic", true)).toEqual({ capitalizedCents: 0, deductibleCents: 0, costCents: 3000, privateCents: 3000 });
  });

  test('treatment "none": no VAT at all', () => {
    expect(splitExpenseLine({ ...internet, taxCents: 999 }, "none", false)).toEqual({ capitalizedCents: 0, deductibleCents: 0, costCents: 2500, privateCents: 2500 });
  });

  test("deductible share and business share combine (KFZ-like 0 % VSt.)", () => {
    expect(splitExpenseLine({ ...internet, deductibleBp: 0 }, "domestic", false)).toEqual({ capitalizedCents: 0, deductibleCents: 0, costCents: 3000, privateCents: 3000 });
    expect(splitExpenseLine({ ...internet, deductibleBp: 5000 }, "domestic", false)).toEqual({ capitalizedCents: 0, deductibleCents: 250, costCents: 2750, privateCents: 3000 });
  });

  test("rounding identity: Betriebsausgabe + Vorsteuer + Privatanteil = full amount, cost within 1 cent of s × (full − tax × d)", () => {
    const treatments: VatTreatment[] = ["domestic", "reverse_charge", "ig_acquisition", "import", "none"];
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
    for (let i = 0; i < 3000; i++) {
      const netCents = rnd(200000) - (i % 10 === 0 ? 100000 : 0);
      const rate = [2000, 1300, 1000, 0][rnd(4)]!;
      const line = { netCents, taxCents: expenseTaxCents(netCents, rate) + rnd(3) - 1, deductibleBp: [10000, 5000, 0, 3333][rnd(4)]!, businessShareBp: rnd(10001) };
      for (const t of treatments) {
        for (const ku of [false, true]) {
          const sp = splitExpenseLine(line, t, ku);
          const tax = t === "none" ? 0 : line.taxCents;
          expect(sp.costCents + sp.deductibleCents + sp.privateCents).toBe(expenseFullCents({ ...line, taxCents: tax }, t));
          const asset = splitExpenseLine({ ...line, category: "anlagen" }, t, ku);
          expect(asset.capitalizedCents + asset.deductibleCents + asset.privateCents).toBe(expenseFullCents({ ...line, taxCents: tax }, t));
          expect(asset.costCents).toBe(0);
          const d = t === "none" || ku ? 0 : line.deductibleBp / 10000;
          const exact = (line.businessShareBp / 10000) * (line.netCents + tax - tax * d);
          expect(Math.abs(sp.costCents - exact)).toBeLessThanOrEqual(1.5);
        }
      }
    }
  });

  test("the share is stored, kept on updates and defaults to 100 %", () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "Magenta", issueDate: "2026-03-01", lines: [line({ category: "telefon_internet", businessShareBp: 5000 })] });
    expect(e.lines[0]!.businessShareBp).toBe(5000);
    // treatment switch rewrites the lines from the stored ones
    expect(updateExpense(db, e.id, { vatTreatment: "none" }).lines[0]!.businessShareBp).toBe(5000);
    expect(updateExpense(db, e.id, { description: "Internet" }).lines[0]!.businessShareBp).toBe(5000);
    const { businessShareBp: _, ...withoutShare } = line();
    expect(createExpense(db, { supplierName: "X", lines: [withoutShare] }).lines[0]!.businessShareBp).toBe(10000);
  });

  test("anlagen lines may have a Privatanteil: capitalized in full, Vorsteuer × share, the rest of the VAT private", () => {
    const db = createTestDb();
    const e = createExpense(db, { supplierName: "Huber", lines: [line({ category: "anlagen", netCents: 150000, taxCents: 30000, businessShareBp: 7000 })] });
    expect(e.lines[0]!.businessShareBp).toBe(7000);
    // laptop 1.500 + 300 USt, 70 %: Vorsteuer 210, AK 1.500 (AfA basis), USt privat 90
    expect(splitExpenseLine(e.lines[0]!, "domestic", false)).toEqual({ costCents: 0, capitalizedCents: 150000, deductibleCents: 21000, privateCents: 9000 });
    // Kleinunternehmer: no Vorsteuer, AK gross, nothing private on the line (the AfA is split)
    expect(splitExpenseLine(e.lines[0]!, "domestic", true)).toEqual({ costCents: 0, capitalizedCents: 180000, deductibleCents: 0, privateCents: 0 });
    // KFZ-like 0 % VSt.: AK gross, nothing private on the line
    expect(splitExpenseLine({ ...e.lines[0]!, deductibleBp: 0 }, "domestic", false)).toEqual({ costCents: 0, capitalizedCents: 180000, deductibleCents: 0, privateCents: 0 });
  });

  test("supplier suggestions and shares per category: latest line of each category", () => {
    const db = createTestDb();
    createExpense(db, { supplierName: "Magenta", issueDate: "2026-01-01", lines: [line({ category: "telefon_internet", businessShareBp: 6000 })] });
    createExpense(db, {
      supplierName: "magenta ",
      issueDate: "2026-02-01",
      lines: [line({ category: "telefon_internet", businessShareBp: 5000 }), line({ category: "hardware_gwg", businessShareBp: 8000 })],
    });
    createExpense(db, { supplierName: "Other", issueDate: "2026-03-01", lines: [line({ category: "telefon_internet", businessShareBp: 1000 })] });
    expect(supplierBusinessShares(db, " MAGENTA")).toEqual({ telefon_internet: 5000, hardware_gwg: 8000 });
    expect(supplierBusinessShares(db, "")).toEqual({});
    expect(supplierBusinessShares(db, "Unbekannt")).toEqual({});
    expect(supplierSuggestions(db, "magenta")[0]).toMatchObject({ category: "telefon_internet", businessShareBp: 5000 });
  });
});

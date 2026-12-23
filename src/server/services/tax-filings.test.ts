import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { MatchInput } from "../../shared/bank";
import { formatCents } from "../../shared/money";
import { compareFigures, type FilingFigures, type TaxFilingKind, uvaFigures, type YearFigures, yearFigures, zmFigures } from "../../shared/tax-filings";
import { parsePeriod, type VatBasis } from "../../shared/tax-report";
import { importCommitSchema } from "../../shared/schemas/document-import";
import { createTestDb, type Db, type DbOrTx } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, clients, documentItems, documents, expenses, fixedAssets, numberSequences, taxFilings } from "../db/schema";
import { createAsset, deleteAsset, disposeAsset, updateAsset } from "./assets";
import { applyMatch, autoMatch, removeDocumentAllocations, unmatch } from "./bank-matching";
import { updateClient } from "./client-write";
import { commitImport as commitDocumentImport, stageImportFile, undoImport } from "./document-import";
import { changeStatus, createCreditNote, createDocument, finalizeDocument, finalizeWarnings, getDocument } from "./documents";
import { createExpense, deleteExpense, setExpensePaid, updateExpense } from "./expenses";
import { createRecurring, getRecurring, runDueRecurring } from "./recurring";
import { updateSettings } from "./settings-write";
import * as tax from "./tax";
import { createTaxFiling, filingEffects, FilingLockError, guardEach, guardFilings, listTaxFilings, reopenTaxFiling, taxFilingStatus } from "./tax-filings";
import { listTaxStatusPeriods } from "./tax-status";
import { createTaxStatusPeriod, deleteTaxStatusPeriod, setTaxStatus, updateTaxStatusPeriod } from "./tax-status-write";
import { patchAnswers } from "./tax-answers";
import { computeYearEnd, taxYearView } from "./tax-years";
import { seedSeller } from "./test-seller";
import { computeU1, u1View } from "./u1";

const TODAY = "2026-12-22";
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function setup(vatBasis: VatBasis = "accrual") {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis });
  const at = db.insert(clients).values({ number: 1, name: "Wien GmbH", country: "AT" }).returning().get();
  const de = db.insert(clients).values({ number: 2, name: "Berlin GmbH", country: "DE", uid: "DE123456789" }).returning().get();
  const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
  let seq = 0;
  const draft = (netCents: number, issueDate: string, clientId = at.id) =>
    createDocument(db, {
      type: "invoice",
      clientId,
      issueDate,
      items: [{ title: "Arbeit", description: "", quantity: 1000, unit: "Std.", unitPriceCents: netCents, taxRateBp: 2000, discountBp: 0 }],
    });
  const invoice = (netCents: number, issueDate: string, clientId = at.id) => finalizeDocument(db, draft(netCents, issueDate, clientId).id);
  const expense = (netCents: number, issueDate: string, paidAt: string | null = null) =>
    createExpense(db, {
      supplierName: "Lieferant",
      issueDate,
      paidAt,
      lines: [{ category: "software_abos", description: "", netCents, taxRateBp: 2000, taxCents: netCents / 5, deductibleBp: 10000 }],
    });
  const booking = (amountCents: number, bookingDate: string, purpose = "") =>
    db.insert(bankTransactions).values({ accountId: account.id, bookingDate, amountCents, purpose, importHash: `h${++seq}` }).returning().get();
  const file = (kind: "uva" | "zm" | "year", periodKey: string, over: { filedOn?: string; euServicesIn021?: boolean; expected?: FilingFigures } = {}) => {
    const euServicesIn021 = over.euServicesIn021 ?? false;
    const expected = over.expected ?? shownFigures(db, kind, periodKey, euServicesIn021);
    return createTaxFiling(db, { kind, periodKey, filedOn: over.filedOn ?? TODAY, note: "", euServicesIn021, expected: expected as unknown as Record<string, unknown> }, TODAY);
  };
  return { db, at, de, account, draft, invoice, expense, booking, file };
}

/** what the page shows for the period (the web app sends the same, built from the same reports) */
function shownFigures(db: Db, kind: TaxFilingKind, periodKey: string, euServicesIn021 = false): FilingFigures {
  const period = parsePeriod(periodKey)!;
  if (kind === "uva") return uvaFigures(tax.computeUva(db, period, { euServicesIn021 }));
  if (kind === "zm") return zmFigures(tax.computeZm(db, period));
  return yearFigures(tax.computeEar(db, period.year), computeYearEnd(db, period.year), {}, computeU1(db, period.year));
}

/** every table's content: a refused write must leave no trace */
const dump = (db: Db) =>
  JSON.stringify(
    [documents, expenses, bankMatches, bankTransactions, fixedAssets, numberSequences, taxFilings, clients].map((t) => db.select().from(t).all()),
  );

function blocked(db: Db, fn: () => unknown, text: string) {
  const before = dump(db);
  let error: unknown;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(FilingLockError);
  expect((error as FilingLockError).status).toBe(409);
  expect((error as Error).message).toContain(text);
  expect((error as Error).message).toContain("Korrigieren");
  expect(dump(db)).toBe(before);
}

describe("filing", () => {
  test("freezes the figures; only finished periods, no duplicates, no overlaps, plausible dates", () => {
    const { db, invoice, expense, file } = setup();
    invoice(100_000, "2026-02-10");
    expense(10_000, "2026-03-01");
    const f = file("uva", "2026-Q1");
    expect(f).toMatchObject({ kind: "uva", periodKey: "2026-Q1", periodLabel: "1. Quartal 2026", filedOn: TODAY, reopenedAt: null });
    const line = (kz: string) => (f.figures as { lines: { kz: string; amountCents: number; taxCents: number | null }[] }).lines.find((l) => l.kz === kz);
    expect(line("022")).toMatchObject({ amountCents: 100_000, taxCents: 20_000 });
    expect(line("060")).toMatchObject({ amountCents: 2_000 });
    expect(line("095")).toMatchObject({ amountCents: 18_000 });

    expect(() => file("uva", "2026-Q1")).toThrow("bereits als abgegeben markiert");
    expect(() => file("uva", "2026-02")).toThrow("überschneidet sich mit der abgegebenen UVA 1. Quartal 2026");
    expect(() => file("uva", "2026-Q4")).toThrow("noch nicht zu Ende");
    expect(() => file("uva", "2026")).toThrow("nur für einen Monat oder ein Quartal");
    expect(() => file("year", "2025-Q4")).toThrow("Kalenderjahr");
    expect(() => file("year", "2026")).toThrow("noch nicht zu Ende");
    expect(() => file("uva", "2026-Q2", { filedOn: "2026-12-23" })).toThrow("in der Zukunft");
    expect(() => file("uva", "2026-Q2", { filedOn: "2026-06-30" })).toThrow("nach dem Ende des Zeitraums");
    // other kinds and periods are independent
    file("zm", "2026-Q1");
    file("uva", "2026-04");
    expect(() => file("uva", "2026-Q2")).toThrow("überschneidet sich");
    expect(listTaxFilings(db, 2026).map((x) => `${x.kind} ${x.periodKey}`)).toEqual(["uva 2026-Q1", "zm 2026-Q1", "uva 2026-04"]);
    expect(listTaxFilings(db, 2025)).toEqual([]);
  });

  test("reopen → change → file again, with the difference per Kennzahl; the history stays", () => {
    const { db, invoice, expense, file } = setup();
    invoice(100_000, "2026-02-10");
    const first = file("uva", "2026-Q1", { filedOn: "2026-05-10" });
    blocked(db, () => expense(10_000, "2026-03-01"), `UVA 1. Quartal 2026 (abgegeben am 10.05.2026; KZ 060: ${formatCents(0)} → ${formatCents(2_000)})`);

    const reopened = reopenTaxFiling(db, first.id, "Beleg vergessen");
    expect(reopened.reopenedAt).not.toBeNull();
    expect(() => reopenTaxFiling(db, first.id, "nochmal")).toThrow("bereits zur Korrektur geöffnet");
    expense(10_000, "2026-03-01");
    const s = taxFilingStatus(db, "uva", "2026-Q1", TODAY);
    expect(s).toMatchObject({ state: "correcting", blocker: null, changedCount: 2 });
    expect(s.comparison.filter((r) => r.changed).map((r) => [r.key, r.reportedCents, r.currentCents])).toEqual([
      ["060", 0, 2_000],
      ["095", 20_000, 18_000],
    ]);

    expect(() => file("uva", "2026-Q1", { filedOn: "2026-05-09" })).toThrow("vor der vorherigen Abgabe");
    file("uva", "2026-Q1", { filedOn: "2026-06-01" });
    const after = taxFilingStatus(db, "uva", "2026-Q1", TODAY);
    expect(after).toMatchObject({ state: "filed", changedCount: 0 });
    expect(after.history.map((h) => [h.filedOn, h.reopenReason])).toEqual([["2026-06-01", ""], ["2026-05-10", "Beleg vergessen"]]);
    blocked(db, () => expense(5_000, "2026-03-02"), `KZ 060: ${formatCents(2_000)} → ${formatCents(3_000)}`);
  });

  test("a deviation that is already there is shown, doesn't block other work, and may be undone", () => {
    const { db, invoice, expense, file } = setup();
    invoice(100_000, "2026-02-10");
    const e = expense(10_000, "2026-03-01");
    file("uva", "2026-Q1");
    // bypasses the lock, like an update that changes a calculation
    db.update(expenses).set({ issueDate: "2026-04-01" }).where(eq(expenses.id, e.id)).run();
    expect(taxFilingStatus(db, "uva", "2026-Q1", TODAY)).toMatchObject({ state: "filed", changedCount: 2 });
    expense(7_000, "2026-05-01");
    blocked(db, () => expense(7_000, "2026-03-05"), `KZ 060: ${formatCents(0)} → ${formatCents(1_400)}`);
    updateExpense(db, e.id, { issueDate: "2026-03-31" });
    expect(taxFilingStatus(db, "uva", "2026-Q1", TODAY).changedCount).toBe(0);
  });

  test("the UVA option for EU services is part of the filing", () => {
    const { db, de, draft, invoice, file } = setup();
    file("uva", "2026-Q1");
    file("uva", "2026-Q2", { euServicesIn021: true });
    invoice(50_000, "2026-02-10", de.id); // ZM only: not in the filed UVA
    const may = draft(50_000, "2026-05-10", de.id);
    blocked(db, () => finalizeDocument(db, may.id), "KZ 000");
  });

  test("sections the filing doesn't have are ignored (figures added by a later version)", () => {
    const old: YearFigures = { version: 1, sections: { summary: [{ key: "profit", label: "Gewinn", amountCents: 1 }] } };
    const now: YearFigures = { version: 1, sections: { ...old.sections, u1: [{ key: "000", label: "KZ 000", amountCents: 5 }] } };
    expect(compareFigures("year", old, now).filter((r) => r.changed)).toEqual([]);
    expect(compareFigures("year", now, old).filter((r) => r.changed).map((r) => r.key)).toEqual(["000"]);
  });
});

describe("no active filings", () => {
  test("nothing is computed", () => {
    const { db, invoice, expense, file } = setup();
    const spies = [spyOn(tax, "computeUva"), spyOn(tax, "computeZm"), spyOn(tax, "computeEar")];
    try {
      const inv = invoice(1_000, "2026-02-10");
      changeStatus(db, inv.id, { action: "paid", paidAt: "2026-02-20" });
      expense(1_000, "2026-02-10");
      expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0, 0]);
      const f = file("uva", "2026-Q1");
      const filed = spies[0]!.mock.calls.length;
      expense(1_000, "2026-08-10");
      expect(spies[0]!.mock.calls.length).toBe(filed + 2); // before and after, once each
      reopenTaxFiling(db, f.id, "x");
      expense(1_000, "2026-02-11");
      expect(spies[0]!.mock.calls.length).toBe(filed + 2);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("expenses", () => {
  for (const basis of ["accrual", "cash"] as const) {
    test(`${basis}: create, update, paid, delete`, async () => {
      const { db, expense, file } = setup(basis);
      const dataDir = mkdtempSync(join(tmpdir(), "nesev-filings-"));
      dirs.push(dataDir);
      const inQ1 = expense(10_000, "2026-02-10", "2026-02-12");
      const open = expense(10_000, "2026-02-15");
      file("uva", "2026-Q1");

      blocked(db, () => expense(4_000, "2026-03-01", "2026-03-01"), "UVA 1. Quartal 2026");
      blocked(db, () => updateExpense(db, inQ1.id, { lines: [{ ...inQ1.lines[0]!, netCents: 20_000, taxCents: 4_000 }] }), "KZ 060");
      blocked(db, () => updateExpense(db, inQ1.id, { vatTreatment: "none" }), "KZ 060");
      // the receipt survives a refused delete
      mkdirSync(join(dataDir, "receipts"));
      writeFileSync(join(dataDir, "receipts/a.pdf"), "x");
      db.update(expenses).set({ attachmentPath: "receipts/a.pdf" }).where(eq(expenses.id, inQ1.id)).run();
      await expect(deleteExpense(db, inQ1.id, dataDir)).rejects.toBeInstanceOf(FilingLockError);
      expect(existsSync(join(dataDir, "receipts/a.pdf"))).toBe(true);

      // paying counts under Ist only
      if (basis === "cash") blocked(db, () => setExpensePaid(db, open.id, "2026-03-20"), "KZ 060");
      else setExpensePaid(db, open.id, "2026-03-20");
      setExpensePaid(db, open.id, "2026-04-20");

      // no effect on the reported figures
      updateExpense(db, inQ1.id, { notes: "geprüft", description: "Abo", supplierInvoiceNumber: "R-1" });
      expense(3_000, "2026-07-01", "2026-07-01");
      createExpense(db, { supplierName: "Entwurf", issueDate: "2026-02-20" });
    });
  }
});

describe("documents", () => {
  test("Soll: finalize, credit note, tax-free status changes", () => {
    const { db, draft, invoice, file } = setup("accrual");
    const inv = invoice(100_000, "2026-02-10");
    const late = draft(50_000, "2026-03-10");
    file("uva", "2026-Q1");
    blocked(db, () => finalizeDocument(db, late.id), `KZ 000: ${formatCents(100_000)} → ${formatCents(150_000)}`);
    expect(getDocument(db, late.id)).toMatchObject({ status: "draft", number: null });
    changeStatus(db, inv.id, { action: "sent" });
    changeStatus(db, inv.id, { action: "paid", paidAt: "2026-03-01" });
    changeStatus(db, inv.id, { action: "unpaid" });
    // a later credit note is a correction of its own period; the number sequence wasn't used up
    const cn = finalizeDocument(db, createCreditNote(db, inv.id).id);
    expect(cn.issueDate >= "2026-04-01").toBe(true);
    expect(invoice(1_000, "2026-08-01").number).toBe("RE-2026-0002");
  });

  test("Ist: only the payment counts", () => {
    const { db, draft, invoice, file } = setup("cash");
    const inv = invoice(100_000, "2026-02-10");
    file("uva", "2026-Q1");
    finalizeDocument(db, draft(50_000, "2026-03-10").id);
    blocked(db, () => changeStatus(db, inv.id, { action: "paid", paidAt: "2026-03-20" }), "KZ 000");
    changeStatus(db, inv.id, { action: "paid", paidAt: "2026-04-02" });
    file("uva", "2026-Q2");
    blocked(db, () => changeStatus(db, inv.id, { action: "unpaid" }), "UVA 2. Quartal 2026");
  });

  test("ZM: EU invoice in the filed period; the client's UID later doesn't matter (snapshot)", () => {
    const { db, de, draft, invoice, file } = setup();
    invoice(10_000, "2026-02-10", de.id);
    const second = draft(20_000, "2026-03-10", de.id);
    file("zm", "2026-Q1");
    blocked(db, () => finalizeDocument(db, second.id), "ZM 1. Quartal 2026");
    updateClient(db, de.id, { uid: "DE999999999", name: "Berlin AG" });
    expect(taxFilingStatus(db, "zm", "2026-Q1", TODAY).changedCount).toBe(0);
    // an old document without a snapshot reads the live client: that does change the ZM
    db.update(documents).set({ clientSnapshot: null }).where(eq(documents.type, "invoice")).run();
    db.update(clients).set({ uid: "DE123456789" }).where(eq(clients.id, de.id)).run();
    blocked(db, () => updateClient(db, de.id, { uid: "DE111111111" }), "ZM 1. Quartal 2026");
  });

  test("import and its undo: rolled back, files stay where they were", async () => {
    const { db, file } = setup();
    const dataDir = mkdtempSync(join(tmpdir(), "nesev-filings-"));
    dirs.push(dataDir);
    const stage = async (tag: string) => {
      const r = await stageImportFile(db, { name: `${tag}.pdf`, bytes: new TextEncoder().encode(`%PDF-1.4 ${tag}`) }, { dataDir });
      if (r.kind !== "added") throw new Error("not added");
      return r.item;
    };
    const input = (number: string, issueDate: string) =>
      importCommitSchema.parse({
        number,
        issueDate,
        dueDate: null,
        servicePeriodStart: null,
        servicePeriodEnd: null,
        taxMode: "AT_DOMESTIC",
        clientId: null,
        client: { type: "company", name: "Beispiel GmbH", contactPerson: "", street: "Hauptplatz 3", zip: "8010", city: "Graz", country: "AT", uid: "ATU13585627", email: "" },
        items: [{ title: "Webdesign", quantity: 1000, unitPriceCents: 95_000, taxRateBp: 2000 }],
      });
    const first = await stage("a");
    const imported = await commitDocumentImport(db, first.id, input("R-1", "2026-02-01"), { dataDir });
    const second = await stage("b");
    file("uva", "2026-Q1");
    const files = () => ["pdfs", "imports"].map((d) => (existsSync(join(dataDir, d)) ? readdirSync(join(dataDir, d)).sort() : []));
    const beforeFiles = files();
    const before = dump(db);
    await expect(commitDocumentImport(db, second.id, input("R-2", "2026-03-01"), { dataDir })).rejects.toBeInstanceOf(FilingLockError);
    await expect(undoImport(db, imported.documentId, { dataDir })).rejects.toBeInstanceOf(FilingLockError);
    expect(dump(db)).toBe(before);
    expect(files()).toEqual(beforeFiles);
    await commitDocumentImport(db, second.id, input("R-2", "2026-04-01"), { dataDir });
  });

  test("recurring invoices: refused finalize leaves a draft with the reason, the run goes on", () => {
    const { db, at, file } = setup();
    const r = createRecurring(db, {
      name: "Hosting", clientId: at.id, active: true, intervalUnit: "month", intervalCount: 1, startDate: "2026-03-31", endDate: "2026-03-31",
      setServicePeriod: true, autoFinalize: true, taxMode: "AT_DOMESTIC", title: "Hosting", introText: "", closingText: "", templateId: null,
      items: [{ title: "Webhosting", description: "", quantity: 1000, unit: "Mon.", unitPriceCents: 5000, taxRateBp: 2000, discountBp: 0 }],
    });
    file("uva", "2026-Q1");
    // run on a day inside the filed quarter (issue date = run day)
    const [created] = runDueRecurring(db, "2026-03-31");
    expect(created).toMatchObject({ recurringInvoiceId: r.id, finalized: false });
    expect(created!.error).toContain("UVA 1. Quartal 2026");
    expect(getDocument(db, created!.documentId)).toMatchObject({ status: "draft", number: null });
  });
});

describe("bank", () => {
  const alloc = (a: MatchInput["allocations"][number]): MatchInput => ({ allocations: [a] });

  test("Ist: match and unmatch in a filed period; under Soll neither matters", () => {
    for (const basis of ["cash", "accrual"] as const) {
      const { db, invoice, booking, file } = setup(basis);
      const a = invoice(100_000, "2026-02-10");
      const b = invoice(50_000, "2026-02-11");
      const matched = booking(120_000, "2026-03-05");
      applyMatch(db, matched.id, alloc({ documentId: a.id, amountCents: 120_000 }));
      const open = booking(60_000, "2026-03-06");
      file("uva", "2026-Q1");
      const writes = [
        () => applyMatch(db, open.id, alloc({ documentId: b.id, amountCents: 60_000 })),
        () => unmatch(db, { transactionId: matched.id }),
      ];
      if (basis === "accrual") {
        for (const w of writes) w();
        continue;
      }
      for (const w of writes) blocked(db, w, "UVA 1. Quartal 2026");
      // „Zahlung zurücksetzen“ incl. the allocations (routes/documents.ts)
      const reset = () =>
        guardFilings(db, (tx) => {
          removeDocumentAllocations(tx, a.id);
          changeStatus(tx, a.id, { action: "unpaid" });
        });
      blocked(db, reset, "UVA 1. Quartal 2026");
      const later = booking(60_000, "2026-04-06");
      applyMatch(db, later.id, alloc({ documentId: b.id, amountCents: 60_000 }));
    }
  });

  test("auto-match leaves matches of a filed period as suggestions and applies the others", () => {
    const { db, invoice, booking, file } = setup("cash");
    const docs = Array.from({ length: 5 }, (_, i) => invoice(10_000 + i * 100, "2026-02-10"));
    file("uva", "2026-Q1");
    const txs = docs.map((d, i) => booking(d.grossCents, i === 1 || i === 4 ? "2026-03-30" : "2026-04-02", `Rechnung ${d.number}`));
    expect(autoMatch(db, { mode: "safe" })).toEqual({ matched: 3, locked: 2 });
    const state = txs.map((t) => db.select().from(bankTransactions).where(eq(bankTransactions.id, t.id)).get()!.status);
    expect(state).toEqual(["matched", "open", "matched", "matched", "open"]);
    expect(docs.map((d) => getDocument(db, d.id).status)).toEqual(["paid", "final", "paid", "paid", "final"]);
    expect(taxFilingStatus(db, "uva", "2026-Q1", TODAY).changedCount).toBe(0);
    expect(autoMatch(db, { mode: "safe" })).toEqual({ matched: 0, locked: 2 });
  });
});

describe("year", () => {
  test("payments, categories and assets of a filed year; the UVA of a later year stays open", () => {
    const { db, invoice, expense, file } = setup("cash");
    const inv = invoice(100_000, "2025-12-10");
    const e = expense(10_000, "2025-06-10", "2025-06-12");
    const input = { name: "Laptop", acquisitionDate: "2025-03-01", inServiceDate: "2025-03-01", costCents: 300_000, usefulLifeYears: 3 };
    const asset = createAsset(db, input);
    file("year", "2025");
    blocked(db, () => changeStatus(db, inv.id, { action: "paid", paidAt: "2025-12-30" }), "Jahreserklärung 2025");
    changeStatus(db, inv.id, { action: "paid", paidAt: "2026-01-05" });
    // same amount, other category
    blocked(db, () => updateExpense(db, e.id, { lines: [{ ...e.lines[0]!, category: "werbung" }] }), "2025");
    const guarded = <T>(fn: (db: Parameters<Parameters<typeof guardFilings>[1]>[0]) => T) => guardFilings(db, fn);
    blocked(db, () => guarded((tx) => createAsset(tx, input)), "KZ 9130");
    blocked(db, () => guarded((tx) => updateAsset(tx, asset.id, { usefulLifeYears: 5 })), "KZ 9130");
    blocked(db, () => guarded((tx) => deleteAsset(tx, asset.id)), "KZ 9130");
    guarded((tx) => updateAsset(tx, asset.id, { notes: "Seriennummer 1" }));
    guarded((tx) => createAsset(tx, { ...input, acquisitionDate: "2026-03-01", inServiceDate: "2026-03-01" }));
  });
});

describe("tax status and settings", () => {
  test("Kleinunternehmer / Soll-Ist changes that reach into a filed period", () => {
    const { db, invoice, expense, file } = setup("accrual");
    invoice(100_000, "2026-02-10");
    expense(10_000, "2026-03-01");
    const later = createTaxStatusPeriod(db, { validFrom: "2026-07-01", smallBusiness: true, vatBasis: "accrual", note: "" }).at(-1)!;
    file("uva", "2026-Q1");
    const first = listTaxStatusPeriods(db)[0]!;
    const history = () => JSON.stringify(listTaxStatusPeriods(db));
    const before = history();
    blocked(db, () => createTaxStatusPeriod(db, { validFrom: "2026-01-01", smallBusiness: true, vatBasis: "accrual", note: "" }), "KZ 060");
    blocked(db, () => updateTaxStatusPeriod(db, first.id, { validFrom: first.validFrom, smallBusiness: false, vatBasis: "cash", note: "" }), "UVA 1. Quartal 2026");
    expect(history()).toBe(before);
    updateTaxStatusPeriod(db, first.id, { validFrom: first.validFrom, smallBusiness: false, vatBasis: "accrual", note: "Notiz" });
    deleteTaxStatusPeriod(db, later.id);
    // in force during a filed quarter: deleting it is refused like adding it
    const cash = createTaxStatusPeriod(db, { validFrom: "2026-04-01", smallBusiness: false, vatBasis: "cash", note: "" }).at(-1)!;
    invoice(50_000, "2026-05-01"); // not paid: nothing to report with Ist
    file("uva", "2026-Q2");
    blocked(db, () => deleteTaxStatusPeriod(db, cash.id), "KZ 000");
    expect(listTaxStatusPeriods(db)).toHaveLength(2);
    // the UVA interval doesn't change a filed quarter
    updateSettings(db, { vatPeriod: "monthly" });
    expect(taxFilingStatus(db, "uva", "2026-Q1", TODAY).changedCount).toBe(0);
  });
});

test("U 1: not complete while a UVA is in correction", () => {
  const { db, invoice, file } = setup("accrual");
  invoice(100_000, "2025-02-10");
  const quarters = ["2025-Q1", "2025-Q2", "2025-Q3", "2025-Q4"].map((q) => file("uva", q));
  const check = () => u1View(db, 2025, TODAY).reconciliation;
  expect(check()).toMatchObject({ complete: true, missing: [], balanceCents: 0 });
  reopenTaxFiling(db, quarters[0]!.id, "Rechnung vergessen");
  // nothing changed yet, so only the state tells
  expect(check()).toMatchObject({ complete: false, balanceCents: 0 });
  file("uva", "2025-Q1");
  expect(check()).toMatchObject({ complete: true });
});

test("nested guards: only the outermost checks, so a net change of zero passes", () => {
  const { db, expense, file } = setup();
  const e = expense(10_000, "2026-02-10");
  file("uva", "2026-Q1");
  guardFilings(db, (tx) => {
    updateExpense(tx, e.id, { issueDate: "2026-05-10" });
    updateExpense(tx, e.id, { issueDate: "2026-03-10" });
  });
  // and a failing write doesn't leave the guard switched off
  expect(() => guardFilings(db, () => { throw new Error("kaputt"); })).toThrow("kaputt");
  blocked(db, () => updateExpense(db, e.id, { issueDate: "2026-05-10" }), "KZ 060");
});

test("guardEach leaves out exactly the writes that change a filed period, in one transaction", () => {
  const { db, expense, file } = setup();
  const month = (m: number) => `2026-${String(m).padStart(2, "0")}-10`;
  const months = [4, 2, 5, 3, 1, 6, 7, 8, 9, 2];
  expense(1000, "2026-01-10");
  file("uva", "2026-Q1");
  const add = (tx: DbOrTx, m: number) =>
    void createExpense(tx, { supplierName: `M${m}`, issueDate: month(m), lines: [{ category: "software_abos", description: "", netCents: 1000, taxRateBp: 2000, taxCents: 200, deductibleBp: 10000 }] });
  const saved = () => db.select().from(expenses).all().slice(1).map((e) => Number(e.supplierName.slice(1)));
  expect(guardEach(db, months, add)).toBe(4);
  expect(saved()).toEqual([4, 5, 6, 7, 8, 9]);
  expect(guardEach(db, [1, 2, 3], add)).toBe(3);
  expect(guardEach(db, [], add)).toBe(0);
  // another error isn't swallowed, and nothing of the run stays
  expect(() => guardEach(db, [10, 11], (tx, m) => { if (m === 11) throw new Error("kaputt"); add(tx, m); })).toThrow("kaputt");
  expect(saved()).toHaveLength(6);
  // the guard is on again, and inside another guard the outermost decides
  blocked(db, () => expense(1000, "2026-02-10"), "KZ 060");
  blocked(db, () => guardFilings(db, (tx) => guardEach(tx, [2], add)), "KZ 060");
  expect(saved()).toHaveLength(6);
});

test("an expense without lines can be created in a filed period; lines can't be added there", () => {
  const { db, expense, file } = setup("cash");
  expense(1000, "2026-01-10", "2026-01-10");
  const filed = [file("uva", "2026-Q1"), file("year", "2025")];
  const e = createExpense(db, { supplierName: "Beleg", issueDate: "2026-02-10", paidAt: "2025-12-30" });
  for (const f of filed) expect(taxFilingStatus(db, f.kind, f.periodKey, TODAY).changedCount).toBe(0);
  blocked(db, () => updateExpense(db, e.id, { lines: [{ category: "software_abos", description: "", netCents: 1000, taxRateBp: 2000, taxCents: 200, deductibleBp: 10000 }] }), "Jahreserklärung 2025");
});

test("filing freezes what the page showed: 409 when the figures have changed since", () => {
  const { db, invoice, file } = setup();
  invoice(100000, "2026-02-10");
  for (const [kind, key] of [["uva", "2026-Q1"], ["year", "2025"], ["zm", "2026-Q1"]] as const) {
    const shown = shownFigures(db, kind, key);
    if (kind === "uva") invoice(5000, "2026-03-10");
    if (kind === "year") changeStatus(db, 1, { action: "paid", paidAt: "2025-12-30" });
    if (kind === "zm") db.update(documents).set({ taxMode: "EU_REVERSE_CHARGE" }).run();
    let error: unknown;
    try {
      file(kind, key, { expected: shown });
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 409, message: "Werte haben sich geändert, bitte neu prüfen." });
    expect(listTaxFilings(db, Number(key.slice(0, 4))).filter((f) => f.kind === kind)).toEqual([]);
    file(kind, key);
  }
});

test("Ist: a credit note for one rate after the part payment doesn't touch the filed quarter", () => {
  const { db, at, file, booking } = setup("cash");
  const item = (taxRateBp: number) => ({ title: "Arbeit", description: "", quantity: 1000, unit: "Std.", unitPriceCents: 100000, taxRateBp, discountBp: 0 });
  const inv = finalizeDocument(db, createDocument(db, { type: "invoice", clientId: at.id, issueDate: "2025-11-20", items: [item(2000), item(1000)] }).id);
  applyMatch(db, booking(120000, "2025-12-01").id, { allocations: [{ documentId: inv.id, amountCents: 120000 }] });
  file("uva", "2025-Q4");
  const cn = createCreditNote(db, inv.id);
  db.delete(documentItems).where(and(eq(documentItems.documentId, cn.id), eq(documentItems.taxRateBp, 2000))).run();
  db.update(documents).set({ issueDate: "2026-03-01" }).where(eq(documents.id, cn.id)).run();
  finalizeDocument(db, cn.id);
  expect(taxFilingStatus(db, "uva", "2025-Q4", TODAY).changedCount).toBe(0);
  expect(getDocument(db, inv.id).status).toBe("paid");
});

test("finalizing an EU invoice into a period with a filed UVA but no ZM warns; an empty ZM can be marked", () => {
  const { db, de, draft, file, at } = setup();
  const eu = draft(50000, "2026-02-10", de.id);
  expect(finalizeWarnings(db, eu.id).join()).not.toContain("ZM");
  file("uva", "2026-Q1");
  expect(finalizeWarnings(db, eu.id).join()).toContain("ZM 1. Quartal 2026");
  expect(finalizeWarnings(db, draft(50000, "2026-04-10", de.id).id).join()).not.toContain("ZM");
  expect(finalizeWarnings(db, draft(50000, "2026-02-10", at.id).id).join()).not.toContain("ZM");
  file("zm", "2026-Q1");
  expect(finalizeWarnings(db, eu.id).join()).not.toContain("ZM");
  blocked(db, () => finalizeDocument(db, eu.id), "ZM 1. Quartal 2026");
  // invoiced later for a service of the filed quarter: that ZM too
  const late = draft(50000, "2026-04-10", de.id);
  db.update(documents).set({ servicePeriodStart: "2026-03-01", servicePeriodEnd: "2026-03-31" }).where(eq(documents.id, late.id)).run();
  blocked(db, () => finalizeDocument(db, late.id), "ZM 1. Quartal 2026");
});

test("the ZM hint also reaches documents finalized without the dialog: recurring invoices and imports", async () => {
  const { db, de, invoice, file } = setup();
  invoice(50_000, "2026-02-10", de.id); // before the UVA is filed: nothing to warn about later
  const recurring = () =>
    createRecurring(db, {
      name: "Hosting", clientId: de.id, active: true, intervalUnit: "month", intervalCount: 1, startDate: "2026-03-01", endDate: "2026-03-01",
      setServicePeriod: true, autoFinalize: true, taxMode: "EU_REVERSE_CHARGE", title: "Hosting", introText: "", closingText: "", templateId: null,
      items: [{ title: "Webhosting", description: "", quantity: 1000, unit: "Mon.", unitPriceCents: 5000, taxRateBp: 2000, discountBp: 0 }],
    });
  const early = recurring();
  const [before] = runDueRecurring(db, "2026-04-02");
  expect(before).toMatchObject({ finalized: true });
  expect(before!.warning).toBeUndefined();
  await Bun.sleep(2);
  file("uva", "2026-Q1");
  await Bun.sleep(2);
  expect(getRecurring(db, early.id).invoices[0]!.zmWarning).toBeNull();
  const late = recurring();
  const [created] = runDueRecurring(db, "2026-04-02"); // issued in Q2, the service is March
  expect(created).toMatchObject({ finalized: true });
  expect(created!.warning).toContain("ZM 1. Quartal 2026");
  expect(getRecurring(db, late.id).invoices[0]!.zmWarning).toContain("ZM 1. Quartal 2026");

  const dataDir = mkdtempSync(join(tmpdir(), "nesev-filings-"));
  dirs.push(dataDir);
  const importInvoice = async (number: string, issueDate: string, taxMode: string) => {
    const staged = await stageImportFile(db, { name: `${number}.pdf`, bytes: new TextEncoder().encode(`%PDF-1.4 ${number}`) }, { dataDir });
    if (staged.kind !== "added") throw new Error("not added");
    const input = importCommitSchema.parse({
      number, issueDate, dueDate: null, servicePeriodStart: null, servicePeriodEnd: null, taxMode, clientId: de.id,
      client: { type: "company", name: "Berlin GmbH", contactPerson: "", street: "Weg 1", zip: "10115", city: "Berlin", country: "DE", uid: "DE123456789", email: "" },
      items: [{ title: "Webdesign", quantity: 1000, unitPriceCents: 95_000, taxRateBp: 0 }],
    });
    return commitDocumentImport(db, staged.item.id, input, { dataDir });
  };
  expect((await importInvoice("A-1", "2026-03-05", "EU_REVERSE_CHARGE")).warnings.join()).toMatch(/ZM 1\. Quartal 2026.*schon enthalten, ist nichts zu tun/);
  expect((await importInvoice("A-2", "2026-04-05", "EU_REVERSE_CHARGE")).warnings).toEqual([]);
  file("zm", "2026-Q1");
  expect(getRecurring(db, late.id).invoices[0]!.zmWarning).toBeNull();
});

describe("filing or reopening a year moves another filed year", () => {
  function twoYears() {
    const { db, at } = setup("cash");
    const income = (netCents: number, date: string) => {
      const d = createDocument(db, { type: "invoice", clientId: at.id, issueDate: date, items: [{ title: "Arbeit", description: "", quantity: 1000, unit: "Std.", unitPriceCents: netCents, taxRateBp: 2000, discountBp: 0 }] });
      finalizeDocument(db, d.id);
      changeStatus(db, d.id, { action: "paid", paidAt: date });
    };
    income(4_000_000, "2025-05-05");
    income(100_000, "2026-05-05");
    const a = createAsset(db, { name: "Schreibtisch", acquisitionDate: "2025-03-01", inServiceDate: "2025-03-01", costCents: 200_000, usefulLifeYears: 10, allowance: "gfb" });
    disposeAsset(db, a.id, { disposalKind: "sold", disposalDate: "2026-06-30", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-06-30" });
    patchAnswers(db, 2025, { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: false, claimsStudy: false, basisRate: "standard" });
    const today = "2027-06-01";
    const file = (year: string) =>
      createTaxFiling(db, { kind: "year", periodKey: year, filedOn: "2027-05-01", note: "", euServicesIn021: false, expected: taxYearView(db, Number(year)).figures as never }, today);
    return { db, file };
  }
  // 2025: 40,000 − 200 AfA = 39,800; 6,800 above the Grundfreibetrag × 13 % = 884, added back in 2026
  const lost = `Jahreserklärung 2026 (abgegeben am 01.05.2027; KZ 9234: ${formatCents(88_400)} → ${formatCents(0)})`;
  const back = `Jahreserklärung 2026 (abgegeben am 01.05.2027; KZ 9234: ${formatCents(0)} → ${formatCents(88_400)})`;

  test("named before and after; the dry run leaves no trace", () => {
    const { db, file } = twoYears();
    const first = file("2025");
    expect(first.affected).toEqual([]); // no other filing yet
    file("2026");
    patchAnswers(db, 2025, { incomeType: null }); // an open question, past the lock

    const before = dump(db);
    const seq = () => db.all("select * from sqlite_sequence");
    const sequence = JSON.stringify(seq());
    expect(filingEffects(db, { kind: "year", period: "2025" })).toEqual([{ text: lost, restored: false }]);
    expect(filingEffects(db, { kind: "year", period: "2026" })).toEqual([]);
    expect(dump(db)).toBe(before);
    expect(JSON.stringify(seq())).toBe(sequence);

    const reopened = reopenTaxFiling(db, first.id, "Beleg vergessen"); // never refused
    expect(reopened.affected).toEqual([{ text: lost, restored: false }]);
    expect(reopened.reopenedAt).not.toBeNull();

    // answered again and filed: 2026 is what was reported
    patchAnswers(db, 2025, { incomeType: "selbstaendig" });
    patchAnswers(db, 2025, { incomeType: null });
    const during = dump(db);
    expect(filingEffects(db, { kind: "year", period: "2025" })).toEqual([{ text: back, restored: true }]);
    expect(dump(db)).toBe(during);
    expect(file("2025").affected).toEqual([{ text: back, restored: true }]);
    expect(taxFilingStatus(db, "year", "2026", "2027-06-01").changedCount).toBe(0);
  });

  test("nothing to say when nothing moves", () => {
    const { db, file } = twoYears();
    const first = file("2025");
    file("2026");
    expect(filingEffects(db, { kind: "year", period: "2025" })).toEqual([]);
    expect(reopenTaxFiling(db, first.id, "x").affected).toEqual([]);
    expect(filingEffects(db, { kind: "uva", period: "2025-Q1" })).toEqual([]);
  });
});

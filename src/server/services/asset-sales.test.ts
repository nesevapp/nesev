import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { assetDisposalSchema } from "../../shared/schemas/asset";
import type { AssetDisposal } from "../../shared/schemas/asset";
import type { TaxMode } from "../../shared/tax";
import { parsePeriod } from "../../shared/tax-report";
import { calcTotals } from "../../shared/totals";
import { createTestDb, type Db } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, clients, documentItems, documents, expenseLines, expenses, fixedAssets, type NewDocument } from "../db/schema";
import { assetRegister, assetsCsv, createAsset, disposeAsset, getAssetDetail, undoDisposal } from "./assets";
import { getDashboard } from "./dashboard";
import { accountingExportSummary, genericCsv } from "./export-accounting";
import { changeStatus, convertOfferToInvoice, createDocument, finalizeDocument } from "./documents";
import { getSmallBusinessLimit } from "./small-business";
import { computeEar, computeUva, earCsv, uvaCsv, uvaValues } from "./tax";
import { uvaXmlErrors } from "./tax-xml";
import { setTaxStatus } from "./tax-status-write";
import { seedSeller } from "./test-seller";

const Q3 = parsePeriod("2025-Q3")!;
const Q4 = parsePeriod("2025-Q4")!;
const Q1 = parsePeriod("2026-Q1")!;

function setup(status: Parameters<typeof setTaxStatus>[1] = {}) {
  const db = createTestDb();
  if (Object.keys(status).length) setTaxStatus(db, status);
  const client = db.insert(clients).values({ number: 1, name: "Wien GmbH", country: "AT" }).returning().get();
  let seq = 0;
  // 900 € over 3 years, in service in H2 2024: AfA 150 (2024), 300 (2025) → book value 450 at the end of 2025
  const camera = (over: Partial<Parameters<typeof createAsset>[1]> = {}) =>
    createAsset(db, { name: "Kamera", acquisitionDate: "2024-08-01", inServiceDate: "2024-08-01", costCents: 90000, usefulLifeYears: 3, ...over });
  const doc = (lines: { net: number; rate?: number }[], over: Partial<NewDocument> = {}) => {
    const taxMode: TaxMode = over.taxMode ?? "AT_DOMESTIC";
    const items = lines.map((l, i) => ({ position: i, quantity: 1000, unitPriceCents: l.net, taxRateBp: l.rate ?? 2000 }));
    const t = calcTotals(items, taxMode);
    const row = db
      .insert(documents)
      .values({ type: "invoice", status: "final", number: `RE-${++seq}`, clientId: client.id, issueDate: "2025-11-30", taxMode, netCents: t.netCents, taxCents: t.taxCents, grossCents: t.grossCents, ...over })
      .returning()
      .get();
    db.insert(documentItems).values(items.map((i) => ({ ...i, documentId: row.id }))).run();
    return row;
  };
  const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
  const pay = (documentId: number, date: string, amountCents: number) => {
    const tx = db.insert(bankTransactions).values({ accountId: account.id, bookingDate: date, amountCents, importHash: `h${++seq}`, status: "matched" }).returning().get();
    db.insert(bankMatches).values({ transactionId: tx.id, amountCents, documentId }).run();
  };
  return { db, camera, doc, pay };
}

const sold = (over: Partial<AssetDisposal> = {}): AssetDisposal => ({
  disposalKind: "sold",
  disposalDate: "2025-11-30",
  disposalProceedsCents: 20000,
  disposalTaxRateBp: 2000,
  disposalPaidAt: "2025-11-30",
  ...over,
});
const linked = (documentId: number, over: Partial<AssetDisposal> = {}): AssetDisposal => ({
  disposalKind: "sold",
  disposalDate: "2025-11-30",
  disposalProceedsCents: 20000,
  disposalDocumentId: documentId,
  ...over,
});
const e1a = (db: Db, year = 2025) => Object.fromEntries(computeEar(db, year).e1a.map((x) => [x.kz, x.amountCents]));
const uva = (db: Db, p = Q4) => uvaValues(computeUva(db, p));

describe("asset sold without an invoice", () => {
  test("camera 900 €, sold for 200 € + 20 %: AfA 300 → 9130, book value 450 → 9210, proceeds 200 → 9060, UVA Q4 +200/+40", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera().id, sold());
    expect(e1a(db)).toEqual({ "9060": 20000, "9130": 30000, "9210": 45000 });
    const r = computeEar(db, 2025);
    expect(r).toMatchObject({ incomeCents: 20000, expensesCents: 75000, profitCents: -55000, taxProfitCents: -55000, corrections: [], warnings: [] });
    expect(r.monthly[10]!.incomeCents).toBe(20000);
    expect(r.income[1]).toMatchObject({ e1aKz: "9060", sources: [{ kind: "asset", number: "AV-0001", date: "2025-11-30", netCents: 20000, taxCents: 4000 }] });
    expect(earCsv(r)).toContain("Erlöse aus Anlagenverkäufen;9060;200,00");
    expect(uva(db)).toEqual({ "000": { amount: 20000, tax: null }, "022": { amount: 20000, tax: 4000 }, "095": { amount: 4000, tax: null } });
    expect(uva(db, Q3)).toEqual({});
    expect(uvaCsv(computeUva(db, Q4))).toContain("022;Anlagenverkauf;AV-0001;30.11.2025;Kamera;200,00;40,00");
  });

  test("scrapped: book value → 9130, no revenue", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera().id, { disposalKind: "scrapped", disposalDate: "2025-11-30" });
    expect(e1a(db)).toEqual({ "9130": 75000 });
    expect(uva(db)).toEqual({});
  });

  test("cash principle: paid next year → EAR next year; Soll-UVA at the disposal, Ist-UVA at the payment; open at year end", () => {
    for (const vatBasis of ["accrual", "cash"] as const) {
      const { db, camera } = setup({ vatBasis });
      const a = camera();
      disposeAsset(db, a.id, sold({ disposalPaidAt: "2026-01-20" }));
      expect(e1a(db)["9060"]).toBeUndefined();
      expect(computeEar(db, 2025).unpaid).toEqual([{ kind: "asset", id: a.id, number: "AV-0001", date: "2025-11-30", party: "Kamera", openCents: 24000 }]);
      expect(e1a(db, 2026)).toEqual({ "9060": 20000 });
      expect(uva(db, vatBasis === "accrual" ? Q4 : Q1)["022"]).toEqual({ amount: 20000, tax: 4000 });
      expect(uva(db, vatBasis === "accrual" ? Q1 : Q4)).toEqual({});
      // not paid yet: only the Soll-UVA knows it
      disposeAsset(db, a.id, sold({ disposalPaidAt: null }));
      expect(e1a(db, 2026)).toEqual({});
      expect(uva(db)["022"]?.tax ?? 0).toBe(vatBasis === "accrual" ? 4000 : 0);
      expect(computeEar(db, 2025).warnings).toEqual([]);
    }
  });

  test("Soll: a payment before the disposal is taxed when received (Anzahlung)", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera().id, sold({ disposalDate: "2025-10-02", disposalPaidAt: "2025-09-28" }));
    expect(uva(db, Q3)["022"]).toEqual({ amount: 20000, tax: 4000 });
    expect(uva(db, Q4)).toEqual({});
  });

  test("Kleinunternehmer (at the disposal date): 000/016 without tax, income as received; a VAT rate is refused", () => {
    const { db, camera } = setup({ smallBusiness: true });
    const a = camera();
    expect(() => disposeAsset(db, a.id, sold())).toThrow("Kleinunternehmer");
    disposeAsset(db, a.id, sold({ disposalTaxRateBp: 0 }));
    expect(uva(db)).toEqual({ "000": { amount: 20000, tax: null }, "016": { amount: 20000, tax: null } });
    expect(e1a(db)["9060"]).toBe(20000);
    // Hilfsgeschäft: not part of the limit
    expect(getSmallBusinessLimit(db, 2025, "2025-12-31").turnoverCents).toBe(0);
  });

  test("0 % under regular taxation is listed as unassigned", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera().id, sold({ disposalTaxRateBp: 0 }));
    const r = computeUva(db, Q4);
    expect(r.info.find((i) => i.key === "unassigned")!.netCents).toBe(20000);
    expect(r.resultCents).toBe(0);
  });

  test("business share above 50 %: AfA × share, proceeds and book value in full (EStR Rz 480), no warning", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera({ businessShareBp: 7000 }).id, sold());
    expect(e1a(db)).toEqual({ "9060": 20000, "9130": 21000, "9210": 45000 });
    const r = computeEar(db, 2025);
    expect(r.warnings).toEqual([]);
    expect(r.privateShares.amountCents).toBe(9000); // only the AfA
    expect(uva(db)["022"]).toEqual({ amount: 20000, tax: 4000 });
    expect(r.monthly[10]!.expensesCents).toBeGreaterThan(45000);
  });

  test("below 50 % (private property): neither proceeds nor book value in the EAR, warning; also when scrapped", () => {
    const { db, camera } = setup();
    const a = camera({ businessShareBp: 4000 });
    disposeAsset(db, a.id, sold());
    expect(e1a(db)).toEqual({ "9130": 12000 });
    const r = computeEar(db, 2025);
    expect(r.warnings).toEqual([expect.stringContaining("Privatvermögen")]);
    expect(r.privateShares.amountCents).toBe(18000 + 45000);
    expect(r.monthly.reduce((t, m) => t + m.expensesCents, 0)).toBe(12000);
    expect(uva(db)["022"]).toEqual({ amount: 20000, tax: 4000 }); // charged VAT is owed
    expect(getDashboard(db, 2025, "2025-12-31").monthly[10]!.cents).toBe(0);
    disposeAsset(db, a.id, sold({ disposalPaidAt: null }));
    expect(computeEar(db, 2025).unpaid).toEqual([]);
    disposeAsset(db, a.id, { disposalKind: "scrapped", disposalDate: "2025-11-30" });
    expect(e1a(db)).toEqual({ "9130": 12000 });
    expect(computeEar(db, 2025).warnings).toEqual([expect.stringContaining("Privatvermögen")]);
  });

  test("exactly 50 %: treated as business property, with a warning (taxpayer's choice)", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera({ businessShareBp: 5000 }).id, sold());
    expect(e1a(db)).toEqual({ "9060": 20000, "9130": 15000, "9210": 45000 });
    expect(computeEar(db, 2025).warnings).toEqual([expect.stringContaining("genau 50 %")]);
    expect(assetRegister(db, 2025).rows[0]).toMatchObject({ businessAfaCents: 60000, privateAfaCents: 15000 });
  });

  test("a disposal from before the migration counts nowhere and warns until it is completed", () => {
    const { db, camera } = setup();
    const a = camera();
    db.update(fixedAssets).set({ disposalKind: "sold", disposalDate: "2025-11-30", disposalProceedsCents: 20000 }).where(eq(fixedAssets.id, a.id)).run();
    const ear = computeEar(db, 2025);
    expect(e1a(db)).toEqual({ "9130": 30000, "9210": 45000 });
    expect(ear.warnings[0]).toContain("Zahlungsdatum/USt-Satz fehlt");
    expect(ear.incompleteSales).toEqual([{ id: a.id, number: "AV-0001", name: "Kamera", warning: ear.warnings[0]! }]);
    expect(computeUva(db, Q4).incompleteSales).toHaveLength(1);
    const fastnr = { ok: true, fastnr: "123456789" } as const;
    expect(uvaXmlErrors(computeUva(db, Q4), fastnr, "2026-01-10")).toEqual([expect.stringContaining("Anlagenverkauf AV-0001 Kamera ist unvollständig")]);
    expect(uvaXmlErrors(computeUva(db, Q3), fastnr, "2026-01-10")).toEqual([]);
    expect(computeUva(db, Q3).incompleteSales).toHaveLength(0);
    expect(uva(db)).toEqual({});
    expect(assetRegister(db, 2025).rows[0]!.disposalIncomplete).toBe(true);
    expect(accountingExportSummary(db, { from: "2025-01-01", to: "2025-12-31" }, { payments: false }).warnings.join()).toContain("nicht im Export");
    disposeAsset(db, a.id, sold());
    expect(computeEar(db, 2025).warnings).toEqual([]);
    expect(e1a(db)["9060"]).toBe(20000);
  });

  test("undo clears every field; the register names kind and proceeds", () => {
    const { db, camera } = setup();
    const a = camera();
    disposeAsset(db, a.id, sold());
    expect(assetsCsv(assetRegister(db, 2025))).toContain("30.11.2025;verkauft;200,00");
    expect(undoDisposal(db, a.id)).toMatchObject({
      disposalKind: null,
      disposalDate: null,
      disposalProceedsCents: null,
      disposalDocumentId: null,
      disposalTaxRateBp: null,
      disposalPaidAt: null,
    });
    expect(e1a(db)).toEqual({ "9130": 30000 });
  });

  test("dashboard revenue includes it at the disposal date; accountant export: row in the generic CSV, BMD warning", () => {
    const { db, camera } = setup();
    disposeAsset(db, camera().id, sold({ disposalPaidAt: null }));
    const d = getDashboard(db, 2025, "2025-12-31");
    expect(d.monthly[10]!.cents).toBe(20000);
    const range = { from: "2025-01-01", to: "2025-12-31" };
    expect(genericCsv(db, range, { payments: false })).toContain("Anlagenverkauf;AV-0001;30.11.2025;Kamera");
    expect(accountingExportSummary(db, range, { payments: false }).warnings.join()).toContain("nicht in der BMD-Datei");
  });
});

describe("asset sold with a nesev invoice", () => {
  test("only the asset's net moves from 9040 to 9060; the UVA is the invoice's, not counted twice", () => {
    const { db, camera, doc } = setup();
    const inv = doc([{ net: 20000 }, { net: 100000 }], { status: "paid", paidAt: "2025-12-10" });
    const before = computeEar(db, 2025);
    const a = camera();
    disposeAsset(db, a.id, linked(inv.id));
    expect(e1a(db)).toEqual({ "9040": 100000, "9060": 20000, "9130": 30000, "9210": 45000 });
    const r = computeEar(db, 2025);
    expect(r.incomeCents).toBe(before.incomeCents);
    expect(r.monthly[11]!.incomeCents).toBe(120000);
    expect(r.income.map((i) => i.sources.map((s) => [s.kind, s.netCents, s.taxCents]))).toEqual([[["document", 100000, 20000]], [["asset", 20000, 4000]]]);
    expect(uva(db)["022"]).toEqual({ amount: 120000, tax: 24000 });
    expect(getAssetDetail(db, a.id).disposalDocument).toMatchObject({ id: inv.id, number: inv.number });
  });

  test("an invoice for the asset alone leaves nothing in 9040; unpaid → nothing yet", () => {
    const { db, camera, doc } = setup();
    const inv = doc([{ net: 20000 }]);
    disposeAsset(db, camera().id, linked(inv.id));
    expect(e1a(db)).toEqual({ "9130": 30000, "9210": 45000 });
    db.update(documents).set({ status: "paid", paidAt: "2026-01-15" }).where(eq(documents.id, inv.id)).run();
    expect(e1a(db, 2026)).toEqual({ "9060": 20000 });
    expect(computeEar(db, 2026).income[0]!.sources).toEqual([]);
  });

  test("partial payments over two years add up to exactly the proceeds, also with several assets", () => {
    const { db, camera, doc, pay } = setup();
    const inv = doc([{ net: 10001 }, { net: 3333, rate: 1000 }, { net: 6667 }]);
    disposeAsset(db, camera().id, linked(inv.id, { disposalProceedsCents: 6667 }));
    disposeAsset(db, camera({ name: "Objektiv" }).id, linked(inv.id, { disposalProceedsCents: 6666 }));
    pay(inv.id, "2025-12-01", 7777);
    pay(inv.id, "2026-01-02", 5001);
    pay(inv.id, "2026-02-02", inv.grossCents - 7777 - 5001);
    const [y25, y26] = [e1a(db), e1a(db, 2026)];
    expect(y25["9060"]! + y26["9060"]!).toBe(6667 + 6666);
    expect(y25["9040"]! + y26["9040"]!).toBe(20001 - 6667 - 6666);
  });

  test("credit notes: Storno after payment reverses 9060 fully, a partial one pro rata", () => {
    const { db, camera, doc } = setup();
    const inv = doc([{ net: 20000 }, { net: 20000 }], { status: "paid", paidAt: "2025-12-01" });
    disposeAsset(db, camera().id, linked(inv.id));
    doc([{ net: 20000 }], { type: "credit_note", number: "GS-1", parentId: inv.id, issueDate: "2026-01-10" });
    expect(e1a(db)).toMatchObject({ "9040": 20000, "9060": 20000 });
    expect(e1a(db, 2026)).toEqual({ "9040": -10000, "9060": -10000 });
    doc([{ net: 20000 }], { type: "credit_note", number: "GS-2", parentId: inv.id, issueDate: "2026-02-10" });
    expect(e1a(db, 2026)).toEqual({ "9040": -20000, "9060": -20000 });
  });

  test("a credit note after a part payment doesn't change the earlier year's split", () => {
    const { db, camera, doc, pay } = setup();
    const inv = doc([{ net: 20000 }, { net: 50000, rate: 1000 }]);
    disposeAsset(db, camera().id, linked(inv.id));
    pay(inv.id, "2025-12-01", 33333);
    const y25 = e1a(db);
    const cn = doc([{ net: 50000, rate: 1000 }], { type: "credit_note", number: "GS-1", parentId: inv.id, issueDate: "2026-03-01" });
    expect(e1a(db)).toEqual(y25);
    pay(cn.id, "2026-03-05", 33333 - 24000);
    expect(e1a(db)).toEqual(y25);
    const y26 = e1a(db, 2026);
    expect(y25["9040"]! + y25["9060"]! + y26["9040"]! + y26["9060"]!).toBe(20000);
  });

  test("credit note before the payment: only what was paid is split", () => {
    const { db, camera, doc } = setup();
    const inv = doc([{ net: 40000 }], { status: "paid", paidAt: "2025-12-20" });
    doc([{ net: 10000 }], { type: "credit_note", number: "GS-1", parentId: inv.id, issueDate: "2025-12-05" });
    disposeAsset(db, camera().id, linked(inv.id));
    expect(e1a(db)).toMatchObject({ "9040": 15000, "9060": 15000 });
  });

  test("business share: above 50 % the whole part counts, below it leaves the income", () => {
    const { db, camera, doc } = setup();
    const inv = doc([{ net: 20000 }, { net: 100000 }], { status: "paid", paidAt: "2025-12-10" });
    const a = camera({ businessShareBp: 7000 });
    disposeAsset(db, a.id, linked(inv.id));
    expect(e1a(db)).toMatchObject({ "9040": 100000, "9060": 20000 });
    db.update(fixedAssets).set({ businessShareBp: 4999 }).where(eq(fixedAssets.id, a.id)).run();
    expect(e1a(db)).toMatchObject({ "9040": 100000 });
    expect(e1a(db)["9060"]).toBeUndefined();
    expect(computeEar(db, 2025).monthly[11]!.incomeCents).toBe(100000);
  });

  test("an invoice converted from an offer: its parent is the offer, the sale still moves to 9060", () => {
    const { db, camera } = setup();
    seedSeller(db);
    const item = { title: "Kamera", description: "", quantity: 1000, unit: "Stk.", unitPriceCents: 20000, taxRateBp: 2000, discountBp: 0 };
    const offer = finalizeDocument(db, createDocument(db, { type: "offer", clientId: 1, issueDate: "2025-11-01", items: [item] }).id);
    const draft = convertOfferToInvoice(db, offer.id);
    db.update(documents).set({ issueDate: "2025-11-30" }).where(eq(documents.id, draft.id)).run();
    const inv = finalizeDocument(db, draft.id);
    expect(inv.parentId).toBe(offer.id);
    disposeAsset(db, camera().id, linked(inv.id));
    changeStatus(db, inv.id, { action: "paid", paidAt: "2025-12-10" });
    expect(e1a(db)).toEqual({ "9060": 20000, "9130": 30000, "9210": 45000 });
  });

  test("an EU reverse-charge or third-country invoice is refused (goods abroad aren't modelled)", () => {
    const { db, camera, doc } = setup();
    const a = camera();
    for (const taxMode of ["EU_REVERSE_CHARGE", "THIRD_COUNTRY"] as const) {
      const inv = doc([{ net: 20000 }], { taxMode });
      expect(() => disposeAsset(db, a.id, linked(inv.id))).toThrow("ins Ausland");
    }
  });

  test("refuses drafts, credit notes and proceeds above the invoice's (remaining) net", () => {
    const { db, camera, doc } = setup();
    const a = camera();
    const b = camera({ name: "Objektiv" });
    const inv = doc([{ net: 30000 }]);
    expect(() => disposeAsset(db, a.id, linked(doc([{ net: 30000 }], { status: "draft", number: null }).id))).toThrow("fertiggestellte Rechnung");
    expect(() => disposeAsset(db, a.id, linked(doc([{ net: 30000 }], { type: "credit_note" }).id))).toThrow("fertiggestellte Rechnung");
    expect(() => disposeAsset(db, a.id, linked(inv.id, { disposalProceedsCents: 30001 }))).toThrow("höher als der Nettobetrag");
    disposeAsset(db, a.id, linked(inv.id));
    disposeAsset(db, a.id, linked(inv.id, { disposalProceedsCents: 21000 })); // changing it doesn't count itself
    expect(() => disposeAsset(db, b.id, linked(inv.id))).toThrow("schon für andere Anlagen");
  });

  test("Kleinunternehmer limit: only the invoice's other items count", () => {
    const { db, camera, doc } = setup({ smallBusiness: true });
    const inv = doc([{ net: 20000 }, { net: 100000 }], { taxMode: "SMALL_BUSINESS", status: "paid", paidAt: "2025-12-10" });
    disposeAsset(db, camera().id, linked(inv.id));
    expect(getSmallBusinessLimit(db, 2025, "2025-12-31")).toMatchObject({ turnoverCents: 100000, receivedCents: 100000 });
    expect(e1a(db)).toMatchObject({ "9040": 100000, "9060": 20000 });
  });
});

test("disposal schema: combinations", () => {
  const ok = (v: unknown) => assetDisposalSchema.safeParse(v).success;
  expect(ok(sold())).toBe(true);
  expect(ok(sold({ disposalPaidAt: null }))).toBe(true);
  expect(ok(linked(1))).toBe(true);
  expect(ok({ disposalKind: "scrapped", disposalDate: "2025-11-30" })).toBe(true);
  expect(ok({ disposalKind: "scrapped", disposalDate: "2025-11-30", disposalProceedsCents: 100 })).toBe(false);
  expect(ok(sold({ disposalKind: "scrapped", disposalProceedsCents: 0 }))).toBe(false);
  expect(ok(sold({ disposalProceedsCents: 0 }))).toBe(false);
  expect(ok(sold({ disposalTaxRateBp: null }))).toBe(false);
  expect(ok({ ...sold(), disposalTaxRateBp: 1900 })).toBe(false);
  expect(ok({ ...linked(1), disposalTaxRateBp: 2000 })).toBe(false);
  expect(ok({ ...linked(1), disposalPaidAt: "2025-12-01" })).toBe(false);
});

describe("Bewirtung", () => {
  const meal = (db: Db, line: Partial<typeof expenseLines.$inferInsert>) => {
    const e = db.insert(expenses).values({ number: "ER-1", supplierName: "Gasthaus", issueDate: "2025-05-10", paidAt: "2025-05-10", vatTreatment: "domestic" }).returning().get();
    db.insert(expenseLines)
      .values({ expenseId: e.id, position: 0, category: "bewirtung", netCents: 10000, taxRateBp: 1000, taxCents: 1000, deductibleBp: 10000, businessShareBp: 10000, ...line })
      .run();
  };

  test("50 %: full cost in 9200 and in the profit, half as correction 9280; Vorsteuer in full", () => {
    const { db } = setup();
    meal(db, {});
    const r = computeEar(db, 2025);
    expect(e1a(db)).toEqual({ "9200": 10000 });
    expect(r.corrections).toEqual([expect.objectContaining({ kz: "9280", amountCents: 5000 })]);
    expect(r).toMatchObject({ profitCents: -10000, taxProfitCents: -5000, warnings: [] });
    const csv = earCsv(r);
    expect(csv).toContain("9280;50,00");
    expect(csv).toContain("Steuerlicher Gewinn / Verlust;;;;-50,00");
    expect(uvaValues(computeUva(db, parsePeriod("2025-Q2")!))["060"]).toEqual({ amount: 1000, tax: null });
  });

  test("Kleinunternehmer: the VAT is part of the base; a Privatanteil isn't", () => {
    const ku = setup({ smallBusiness: true });
    meal(ku.db, {});
    expect(computeEar(ku.db, 2025).corrections[0]!.amountCents).toBe(5500);
    const { db } = setup();
    meal(db, { businessShareBp: 5000 });
    expect(e1a(db)).toEqual({ "9200": 5000 });
    expect(computeEar(db, 2025).corrections[0]!.amountCents).toBe(2500);
  });

  test("bewirtung_voll: KZ 9230, no correction", () => {
    const { db } = setup();
    meal(db, { category: "bewirtung_voll" });
    expect(e1a(db)).toEqual({ "9230": 10000 });
    expect(computeEar(db, 2025)).toMatchObject({ corrections: [], profitCents: -10000, taxProfitCents: -10000 });
  });
});

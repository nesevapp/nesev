import { describe, expect, test } from "bun:test";
import { createTestDb } from "../db/client";
import { expenseLines, expenses } from "../db/schema";
import {
  afaEntries,
  assetLinks,
  assetPrefillFromExpense,
  assetRegister,
  assetsCsv,
  createAsset,
  deleteAsset,
  disposeAsset,
  expensesWithoutAsset,
  monthlyAfa,
  undoDisposal,
  updateAsset,
} from "./assets";
import { setTaxStatus } from "./tax-status-write";

const laptop = { name: "MacBook Pro", acquisitionDate: "2026-09-10", inServiceDate: "2026-09-15", costCents: 240000, usefulLifeYears: 3 };

function setup() {
  const db = createTestDb();
  const expense = (lines: { net: number; tax: number; category?: string; deductibleBp?: number; businessShareBp?: number; description?: string }[], over: Partial<typeof expenses.$inferInsert> = {}) => {
    const row = db
      .insert(expenses)
      .values({ number: "ER-2026-0001", supplierName: "Apple", issueDate: "2026-09-10", vatTreatment: "domestic", description: "Laptop", ...over })
      .returning()
      .get();
    db.insert(expenseLines)
      .values(
        lines.map((l, i) => ({
          expenseId: row.id,
          position: i,
          category: l.category ?? "anlagen",
          description: l.description ?? "",
          netCents: l.net,
          taxRateBp: 2000,
          taxCents: l.tax,
          deductibleBp: l.deductibleBp ?? 10000,
          businessShareBp: l.businessShareBp ?? 10000,
        })),
      )
      .run();
    return row;
  };
  return { db, expense };
}

describe("assets service", () => {
  test("create numbers AV-0001, AV-0002; explicit numbers must be free", () => {
    const { db } = setup();
    expect(createAsset(db, laptop).number).toBe(1);
    expect(createAsset(db, { ...laptop, name: "Monitor" }).number).toBe(2);
    expect(() => createAsset(db, { ...laptop, number: 2 })).toThrow("AV-0002");
    const a = createAsset(db, { ...laptop, number: 10 });
    expect(a.schedule.map((r) => r.afaCents)).toEqual([40000, 80000, 80000, 40000]);
    expect(a.gwg).toBe(false);
  });

  test("date order is checked on create, update and disposal", () => {
    const { db } = setup();
    expect(() => createAsset(db, { ...laptop, inServiceDate: "2026-09-01" })).toThrow("Inbetriebnahme");
    const a = createAsset(db, laptop);
    expect(() => updateAsset(db, a.id, { acquisitionDate: "2026-10-01" })).toThrow("Inbetriebnahme");
    expect(() => disposeAsset(db, a.id, { disposalKind: "scrapped", disposalDate: "2026-09-01" })).toThrow("Ausscheiden");
    expect(updateAsset(db, a.id, { usefulLifeYears: 4 }).schedule).toHaveLength(5);
  });

  test("prefill from an expense: anlagen lines only, cost = net + non-deductible tax, minus linked assets", () => {
    const { db, expense } = setup();
    const e = expense([
      { net: 240000, tax: 48000, description: "MacBook Pro 14" },
      { net: 100000, tax: 20000, deductibleBp: 5000, description: "Monitor" },
      { net: 5000, tax: 1000, category: "buero" },
    ]);
    const p = assetPrefillFromExpense(db, e.id);
    expect(p).toMatchObject({ name: "MacBook Pro 14, Monitor", acquisitionDate: "2026-09-10", totalCostCents: 240000 + 110000, costCents: 350000 });
    createAsset(db, { ...laptop, expenseId: e.id });
    expect(assetPrefillFromExpense(db, e.id)).toMatchObject({ linkedCostCents: 240000, costCents: 110000 });
    expect(assetLinks(db)).toEqual([expect.objectContaining({ number: 1, expenseId: e.id })]);

    setTaxStatus(db, { smallBusiness: true });
    expect(assetPrefillFromExpense(db, e.id).totalCostCents).toBe(288000 + 120000);

    const other = expense([{ net: 1000, tax: 200, category: "buero" }], { number: "ER-2026-0002" });
    expect(() => assetPrefillFromExpense(db, other.id)).toThrow("Anlagegüter");
  });

  test("expensesWithoutAsset lists expenses with anlagen lines and no linked asset", () => {
    const { db, expense } = setup();
    const e = expense([{ net: 240000, tax: 48000 }]);
    expense([{ net: 1000, tax: 200, category: "buero" }], { number: "ER-2026-0002" });
    expect(expensesWithoutAsset(db, "2026-01-01", "2026-12-31")).toEqual([{ id: e.id, number: "ER-2026-0001", supplierName: "Apple", netCents: 240000 }]);
    expect(expensesWithoutAsset(db, "2025-01-01", "2025-12-31")).toEqual([]);
    createAsset(db, { ...laptop, expenseId: e.id });
    expect(expensesWithoutAsset(db, "2026-01-01", "2026-12-31")).toEqual([]);
  });

  test("register per year: AfA, accumulated and book values; disposal and earlier/later assets", () => {
    const { db } = setup();
    const a = createAsset(db, laptop);
    createAsset(db, { ...laptop, name: "Kamera", inServiceDate: "2027-02-01", acquisitionDate: "2027-02-01", costCents: 120000 });
    const r26 = assetRegister(db, 2026, "2026-10-14");
    expect(r26.rows.map((r) => [r.name, r.startCents, r.afaCents, r.endCents])).toEqual([["MacBook Pro", 240000, 40000, 200000]]);
    expect(r26.hiddenCount).toBe(1);
    expect(r26.years).toEqual([2026]);

    disposeAsset(db, a.id, { disposalKind: "sold", disposalDate: "2027-04-30", disposalProceedsCents: 150000, disposalTaxRateBp: 2000 });
    const r27 = assetRegister(db, 2027, "2026-10-14");
    const mac = r27.rows.find((r) => r.name === "MacBook Pro")!;
    expect(mac).toMatchObject({ startCents: 200000, afaCents: 40000, disposalCents: 160000, endCents: 0, accumulatedCents: 240000, disposedThisYear: true });
    expect(r27.totals).toMatchObject({ afaCents: 40000 + 40000, disposalCents: 160000, proceedsCents: 150000 });
    expect(assetsCsv(r27)).toContain("AV-0001;MacBook Pro");
    expect(assetRegister(db, 2028, "2026-10-14").rows.map((r) => r.name)).toEqual(["Kamera"]);

    const entries = afaEntries(db, 2027);
    const months = monthlyAfa(entries);
    expect(months.reduce((s, x) => s + x, 0)).toBe(40000 + 40000 + 160000);
    expect(months[3]! - months[0]!).toBe(160000); // write-off in April

    // half-years: 2026 the H2 laptop's half-year AfA all in H2; 2027 the laptop's half AfA (sold in April) plus the
    // write-off in H1 (April), the camera (put in service in Feb.) as H1 Zugang with its full AfA split evenly
    expect(r26.halves).toEqual([{ additionsCents: 0, afaCents: 0 }, { additionsCents: 240000, afaCents: 40000 }]);
    expect(r27.halves).toEqual([
      { additionsCents: 120000, afaCents: 40000 + 20000 + 160000 },
      { additionsCents: 0, afaCents: 20000 },
    ]);
    const halvesTotal = r27.halves.reduce((s, h) => s + h.afaCents, 0);
    expect(halvesTotal).toBe(r27.totals.afaCents + r27.totals.disposalCents);

    undoDisposal(db, a.id);
    expect(assetRegister(db, 2027, "2026-10-14").totals.disposalCents).toBe(0);
    deleteAsset(db, a.id);
    expect(assetRegister(db, 2026, "2026-10-14").rows).toEqual([]);
  });
});

describe("Privatanteil (businessShareBp)", () => {
  // laptop 1.500 € net + 300 USt, 70 % betrieblich, 3 years, in service in the first half-year
  const shared = { name: "Laptop", acquisitionDate: "2026-03-01", inServiceDate: "2026-03-01", costCents: 150000, usefulLifeYears: 3, businessShareBp: 7000 };

  test("AfA on the full cost, Betriebsausgabe × share: 500 €/year → 350 € betrieblich, 150 € privat", () => {
    const { db } = setup();
    const a = createAsset(db, shared);
    expect(a.annualAfaCents).toBe(50000);
    expect(a.annualBusinessAfaCents).toBe(35000);
    expect(a.schedule.map((r) => [r.year, r.afaCents, r.businessCents, r.privateCents, r.endCents])).toEqual([
      [2026, 50000, 35000, 15000, 100000],
      [2027, 50000, 35000, 15000, 50000],
      [2028, 50000, 35000, 15000, 0],
    ]);
    const [e] = afaEntries(db, 2026);
    expect(e).toMatchObject({ afaCents: 50000, businessAfaCents: 35000, businessDisposalCents: 0, businessShareBp: 7000 });
    expect(monthlyAfa(afaEntries(db, 2026)).reduce((s, c) => s + c, 0)).toBe(35000);
    const r = assetRegister(db, 2026, "2026-06-01");
    expect(r.rows[0]).toMatchObject({ afaCents: 50000, businessAfaCents: 35000, privateAfaCents: 15000 });
    expect(r.totals).toMatchObject({ afaCents: 50000, businessAfaCents: 35000, privateAfaCents: 15000 });
    expect(assetsCsv(r)).toContain(";70;350,00;150,00;");
    // default: 100 % betrieblich
    expect(createAsset(db, { ...shared, name: "Monitor" }).businessShareBp).toBe(7000);
    expect(createAsset(db, { ...laptop }).businessShareBp).toBe(10000);
  });

  test("half-year rule: second half-year → half AfA in the first year, the share rounds per year", () => {
    const { db } = setup();
    const a = createAsset(db, { ...shared, inServiceDate: "2026-09-01", costCents: 100001 });
    expect(a.schedule.map((r) => [r.year, r.afaCents, r.businessCents, r.privateCents])).toEqual([
      [2026, 16667, 11667, 5000],
      [2027, 33334, 23334, 10000],
      [2028, 33334, 23334, 10000],
      [2029, 16666, 11666, 5000],
    ]);
    // the H2 months take the business AfA
    const months = monthlyAfa(afaEntries(db, 2026));
    expect(months.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(months.reduce((s, c) => s + c, 0)).toBe(11667);
  });

  test("disposal: AfA × share, the remaining book value in full (business use above 50 %)", () => {
    const { db } = setup();
    const a = createAsset(db, shared);
    disposeAsset(db, a.id, { disposalKind: "sold", disposalDate: "2027-08-01", disposalProceedsCents: 40000, disposalTaxRateBp: 2000 });
    const [e] = afaEntries(db, 2027);
    expect(e).toMatchObject({ afaCents: 50000, disposalCents: 50000, businessAfaCents: 35000, businessDisposalCents: 50000 });
    const months = monthlyAfa(afaEntries(db, 2027));
    expect(months[7]! - months[6]!).toBe(50000); // August: the write-off
    expect(months.reduce((s, c) => s + c, 0)).toBe(85000);
    expect(assetRegister(db, 2027, "2027-12-01").rows[0]).toMatchObject({ businessAfaCents: 85000, privateAfaCents: 15000 });
  });

  test("prefill carries the line's share, the cost stays net + non-deductible VAT (share ignored)", () => {
    const { db, expense } = setup();
    const e = expense([{ net: 150000, tax: 30000, businessShareBp: 7000 }]);
    expect(assetPrefillFromExpense(db, e.id)).toMatchObject({ costCents: 150000, totalCostCents: 150000, businessShareBp: 7000 });
    // partly deductible VAT: tax × (1 − d) is cost; different shares → cost-weighted
    const f = expense(
      [
        { net: 100000, tax: 20000, deductibleBp: 5000, businessShareBp: 6000 },
        { net: 100000, tax: 20000, businessShareBp: 10000 },
      ],
      { number: "ER-2026-0002" },
    );
    const p = assetPrefillFromExpense(db, f.id);
    expect(p.totalCostCents).toBe(110000 + 100000);
    expect(p.businessShareBp).toBe(Math.round((6000 * 110000 + 10000 * 100000) / 210000));
    // Kleinunternehmer: gross
    setTaxStatus(db, { smallBusiness: true });
    expect(assetPrefillFromExpense(db, e.id)).toMatchObject({ costCents: 180000, businessShareBp: 7000 });
  });
});

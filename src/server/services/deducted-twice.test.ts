import { describe, expect, test } from "bun:test";
import { deductedTwice } from "../../shared/expenses";
import type { AssetCreate } from "../../shared/schemas/asset";
import type { ExpenseLineInput } from "../../shared/schemas/expense";
import { createTestDb } from "../db/client";
import { clients } from "../db/schema";
import { assetPrefillFromExpense, createAsset, deleteAsset } from "./assets";
import { changeStatus, createDocument, finalizeDocument } from "./documents";
import { computeE1, e1XmlErrors } from "./e1";
import { computeE1a } from "./e1a";
import { createExpense, updateExpense } from "./expenses";
import { computeEar } from "./tax";
import { patchAnswers } from "./tax-answers";
import { setTaxStatus } from "./tax-status-write";
import { seedSeller } from "./test-seller";
import { yearChecklist } from "./year-checklist";

// An expense is deducted at once and its asset through the AfA as well (deductedTwice in shared/expenses.ts).

const TODAY = "2028-06-01";
type Line = { category: string; netCents: number; deductibleBp?: number };

function setup(smallBusiness = false) {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis: "cash", smallBusiness });
  const client = db.insert(clients).values({ number: 1, name: "Wien GmbH", country: "AT" }).returning().get();
  const d = createDocument(db, { type: "invoice", clientId: client.id, issueDate: "2026-01-10", items: [{ title: "Arbeit", description: "", quantity: 1000, unit: "Std.", unitPriceCents: 1_000_000, taxRateBp: smallBusiness ? 0 : 2000, discountBp: 0 }] });
  finalizeDocument(db, d.id);
  changeStatus(db, d.id, { action: "paid", paidAt: "2026-01-10" });
  const lines = (list: Line[]): ExpenseLineInput[] => list.map((l) => ({ description: "", taxRateBp: 2000, taxCents: l.netCents / 5, deductibleBp: 10000, businessShareBp: 10000, ...l }) as ExpenseLineInput);
  const expense = (list: Line[]) => createExpense(db, { supplierName: "Computer GmbH", issueDate: "2026-02-01", paidAt: "2026-02-01", lines: lines(list) });
  const asset = (expenseId: number, costCents: number, over: Partial<AssetCreate> = {}) =>
    createAsset(db, { name: "Laptop", expenseId, acquisitionDate: "2026-02-01", inServiceDate: "2026-02-01", costCents, usefulLifeYears: 4, ...over });
  const change = (id: number, list: Line[]) => updateExpense(db, id, { lines: lines(list) });
  const twice = (year = 2026) => computeEar(db, year).deductedTwice;
  return { db, expense, asset, change, twice };
}

test("anlagen → GWG with an asset: EAR, E 1a, E 1 file and checklist say so, in every year that is wrong", () => {
  const t = setup();
  const e = t.expense([{ category: "anlagen", netCents: 80_000 }]);
  const a = t.asset(e.id, 80_000);
  // 10,000 − 800 / 4
  expect(computeEar(t.db, 2026)).toMatchObject({ profitCents: 980_000, deductedTwice: [] });
  t.change(e.id, [{ category: "hardware_gwg", netCents: 80_000 }]); // not refused
  const ear = computeEar(t.db, 2026);
  expect(ear.profitCents).toBe(900_000); // 10,000 − 200 − 800: the 800 count twice in the end
  expect(ear.deductedTwice).toMatchObject([{ id: e.id, number: e.number!, assets: [{ id: a.id, number: "AV-0001", name: "Laptop" }] }]);
  const text = ear.deductedTwice[0]!.warning;
  expect(text).toBe(
    `${e.number}: Die Kosten zählen doppelt: sofort als Ausgabe und noch einmal über die Abschreibung von AV-0001 Laptop. Stell die Kategorie der Ausgabe wieder auf „Anlagegüter (> 1.000 €, AfA)“, oder lösche die Anlage im Anlagenverzeichnis.`,
  );
  expect(ear.warnings).toContain(text);

  for (const year of [2025, 2026]) patchAnswers(t.db, year, { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: false });
  const e1aErrors = (year: number) => {
    const r = computeE1a(t.db, year, TODAY);
    return r.supported ? r.errors.filter((x) => x.text === text).map((x) => x.kind) : null;
  };
  expect(e1aErrors(2026)).toEqual(["open"]);
  expect(t.twice(2027)).toHaveLength(1); // only the AfA there
  expect(t.twice(2030)).toHaveLength(0); // written off by then
  expect(t.twice(2025)).toHaveLength(0);
  const e1 = computeE1(t.db, 2026, TODAY);
  if (!e1.supported) throw new Error(e1.reason);
  expect(e1XmlErrors(e1, { ok: true, fastnr: "123456789" }, TODAY).join()).toContain(text);
  expect(e1.recordWarnings).not.toContain(text); // an error already
  const item = yearChecklist(t.db, 2026, { today: TODAY }).items.find((i) => i.key === `deducted-twice-${e.id}`);
  expect(item).toMatchObject({ state: "todo", detail: text, links: [{ target: { kind: "expense", id: e.id } }, { target: { kind: "asset", id: a.id } }] });

  // both ways out
  t.change(e.id, [{ category: "anlagen", netCents: 80_000 }]);
  expect(t.twice()).toEqual([]);
  t.change(e.id, [{ category: "hardware_gwg", netCents: 80_000 }]);
  deleteAsset(t.db, a.id);
  expect(computeEar(t.db, 2026)).toMatchObject({ profitCents: 920_000, deductedTwice: [] });
  expect(e1aErrors(2026)).toEqual([]);
});

describe("part of an expense", () => {
  test("one of two capitalized lines is moved: its cost is still in the asset", () => {
    const t = setup();
    const e = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "anlagen", netCents: 110_000 }]);
    t.asset(e.id, 260_000);
    expect(t.twice()).toEqual([]);
    t.change(e.id, [{ category: "anlagen", netCents: 150_000 }, { category: "hardware_gwg", netCents: 110_000 }]);
    expect(t.twice()[0]!.warning).toContain("Ein Teil der Kosten zählt vermutlich doppelt");
    const e1a = computeE1a(t.db, 2026, TODAY); // a guess: warned, not blocked
    expect(e1a.supported && e1a.errors.some((x) => x.text.includes("doppelt"))).toBe(false);
    expect(computeEar(t.db, 2026).warnings.join()).toContain("vermutlich doppelt");
  });

  test("two assets: the one of the moved line is left", () => {
    const t = setup();
    const e = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "hardware_gwg", netCents: 80_000 }]);
    t.asset(e.id, 150_000);
    expect(t.twice()).toEqual([]);
    t.asset(e.id, 80_000, { name: "Monitor" });
    expect(t.twice()).toHaveLength(1);
  });

  test("two of three lines are moved; the new category changes what is deductible", () => {
    const t = setup();
    const e = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "hardware_gwg", netCents: 60_000 }, { category: "hardware_gwg", netCents: 70_000 }, { category: "buero", netCents: 2_000 }]);
    for (const c of [150_000, 60_000, 70_000]) t.asset(e.id, c);
    expect(t.twice()).toHaveLength(1);
    const f = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "kfz", netCents: 60_000, deductibleBp: 0 }]);
    t.asset(f.id, 210_000);
    expect(t.twice()).toHaveLength(2);
  });

  test("a private asset on the same receipt doesn't hide it", () => {
    const t = setup();
    const e = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "hardware_gwg", netCents: 60_000 }]);
    t.asset(e.id, 150_000, { businessShareBp: 0 });
    t.asset(e.id, 60_000);
    expect(t.twice()).toHaveLength(1);
  });

  test("no false alarm: other costs on the receipt, incidental costs, a credit taken off, VAT that isn't deductible", () => {
    for (const [smallBusiness, deductibleBp, unit] of [[false, 10000, 150_000], [false, 0, 180_000], [true, 10000, 180_000]] as const) {
      const t = setup(smallBusiness);
      const e = t.expense([{ category: "anlagen", netCents: 150_000, deductibleBp }, { category: "buero", netCents: 5_000 }]);
      expect(assetPrefillFromExpense(t.db, e.id).costCents).toBe(unit);
      const a = t.asset(e.id, unit);
      expect(t.twice()).toEqual([]);
      deleteAsset(t.db, a.id);
      t.asset(e.id, unit + 12_300); // delivery on another receipt
      expect(t.twice()).toEqual([]);
      const u = setup(smallBusiness);
      const f = u.expense([{ category: "anlagen", netCents: 150_000, deductibleBp }, { category: "buero", netCents: 5_000 }]);
      u.asset(f.id, unit - 20_000);
      expect(u.twice()).toEqual([]);
    }
  });

  test("Kleinunternehmer: compared gross", () => {
    const t = setup(true);
    const e = t.expense([{ category: "anlagen", netCents: 150_000 }, { category: "hardware_gwg", netCents: 50_000 }]);
    t.asset(e.id, 240_000); // 1,800 + 600
    expect(t.twice()).toHaveLength(1);
  });
});

test("nothing deducted at once: no lines yet, or fully private", () => {
  const line = { netCents: 80_000, taxCents: 16_000, deductibleBp: 10000, category: "hardware_gwg" };
  const asset = [{ costCents: 80_000, businessShareBp: 10000 }];
  expect(deductedTwice([], "domestic", false, asset)).toBeNull();
  expect(deductedTwice([{ ...line, businessShareBp: 0 }], "domestic", false, asset)).toBeNull();
  expect(deductedTwice([{ ...line, businessShareBp: 6000 }], "domestic", false, asset)).toBe("all");
  expect(deductedTwice([{ ...line, businessShareBp: 10000 }], "domestic", false, [])).toBeNull();
  expect(deductedTwice([{ ...line, businessShareBp: 10000 }], "domestic", false, [{ costCents: 80_000, businessShareBp: 0 }])).toBeNull(); // no AfA
});

test("Kleinunternehmer near the Erwerbsschwelle: a hint from 8,800 on, not for services or Austrian purchases", () => {
  for (const smallBusiness of [true, false]) {
    const t = setup(smallBusiness);
    const buy = (netCents: number, supplierCountry: string, vatTreatment: string) =>
      createExpense(t.db, { supplierName: "Lieferant", supplierCountry, vatTreatment, issueDate: "2026-03-01", lines: [{ category: "wareneinkauf", description: "", netCents, taxRateBp: 0, taxCents: 0, deductibleBp: 10000 }] } as never);
    const item = () => yearChecklist(t.db, 2026, { today: TODAY }).items.find((i) => i.key === "acquisition-threshold");
    buy(500_000, "DE", "none");
    buy(379_999, "FR", "ig_acquisition");
    buy(2_000_000, "AT", "domestic");
    buy(2_000_000, "CH", "import");
    buy(2_000_000, "IE", "reverse_charge");
    expect(item()).toBeUndefined(); // 8,799.99
    buy(1, "DE", "none");
    if (smallBusiness) expect(item()).toMatchObject({ state: "info", title: expect.stringMatching(/8\.800,00/), links: { length: 3 } });
    else expect(item()).toBeUndefined();
  }
});

test("Basispauschalierung: the AfA doesn't count, so the E 1a isn't blocked", () => {
  const t = setup();
  const e = t.expense([{ category: "anlagen", netCents: 150_000 }]);
  t.asset(e.id, 150_000);
  t.change(e.id, [{ category: "hardware_gwg", netCents: 150_000 }]);
  const blocked = () => {
    const r = computeE1a(t.db, 2026, TODAY);
    if (!r.supported) throw new Error(r.reason);
    return r.errors.some((x) => x.text.includes("zählen doppelt"));
  };
  expect(blocked()).toBe(true);
  patchAnswers(t.db, 2026, { profitMethod: "basis" });
  expect(blocked()).toBe(false);
  expect(t.twice()).toHaveLength(1);
});

test("Erwerbsschwelle exceeded last year: any purchase of this year gets the hint", () => {
  const t = setup(true);
  const buy = (netCents: number, issueDate: string) =>
    createExpense(t.db, { supplierName: "Lieferant", supplierCountry: "DE", vatTreatment: "none", issueDate, lines: [{ category: "wareneinkauf", description: "", netCents, taxRateBp: 0, taxCents: 0, deductibleBp: 10000 }] } as never);
  const item = () => yearChecklist(t.db, 2026, { today: TODAY }).items.find((i) => i.key === "acquisition-threshold");
  buy(1_500_000, "2025-05-01");
  expect(item()).toBeUndefined();
  buy(10_000, "2026-03-01");
  expect(item()).toMatchObject({ title: expect.stringContaining("im Vorjahr"), links: { length: 1 } });
});

import { describe, expect, test } from "bun:test";
import type { YearEndReport } from "../../shared/year-end";
import type { AssetCreate } from "../../shared/schemas/asset";
import type { TaxYearPatch } from "../../shared/schemas/tax-year";
import { yearFigures } from "../../shared/tax-filings";
import { createTestDb } from "../db/client";
import { clients, taxYears } from "../db/schema";
import { assetRegister, assetsCsv, createAsset, disposeAsset, undoDisposal, updateAsset } from "./assets";
import { changeStatus, createDocument, finalizeDocument } from "./documents";
import { createExpense } from "./expenses";
import { computeEar, inputVatOfYear } from "./tax";
import { createTaxFiling, FilingLockError, guardFilings, reopenTaxFiling, taxFilingStatus } from "./tax-filings";
import { setTaxStatus } from "./tax-status-write";
import { computeYearEnd, registerAllowances, taxYearView } from "./tax-years";
import { getAnswers, patchAnswers } from "./tax-answers";
import { seedSeller } from "./test-seller";
import { computeU1 } from "./u1";

function setup(smallBusiness = false) {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis: "cash", smallBusiness });
  const client = db.insert(clients).values({ number: 1, name: "Wien GmbH", country: "AT" }).returning().get();
  const income = (netCents: number, date: string) => {
    const d = createDocument(db, { type: "invoice", clientId: client.id, issueDate: date, items: [{ title: "Arbeit", description: "", quantity: 1000, unit: "Std.", unitPriceCents: netCents, taxRateBp: smallBusiness ? 0 : 2000, discountBp: 0 }] });
    finalizeDocument(db, d.id);
    changeStatus(db, d.id, { action: "paid", paidAt: date });
  };
  const cost = (category: string, netCents: number, date: string, vat = true) =>
    createExpense(db, { supplierName: "Lieferant", issueDate: date, paidAt: date, vatTreatment: vat ? "domestic" : "none", lines: [{ category, description: "", netCents, taxRateBp: vat ? 2000 : 0, taxCents: vat ? netCents / 5 : 0, deductibleBp: 10000 }] } as never);
  const asset = (over: Partial<AssetCreate> = {}) => createAsset(db, { name: "Schreibtisch", acquisitionDate: "2025-03-01", inServiceDate: "2025-03-01", costCents: 200_000, usefulLifeYears: 10, ...over });
  const answer = (year: number, patch: TaxYearPatch) => guardFilings(db, (tx) => patchAnswers(tx, year, patch));
  const report = (year: number) => {
    const r = computeYearEnd(db, year);
    if (!r.supported) throw new Error(r.reason);
    return r;
  };
  return { db, income, cost, asset, answer, report };
}
const kz = (r: YearEndReport) => Object.fromEntries([...r.result.income, ...r.result.expenses, ...r.result.corrections, ...r.result.allowances].map((x) => [x.kz, x.amountCents]));
const BASE: TaxYearPatch = { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: false, basisRate: "standard" };

describe("year end through the database", () => {
  test("freelance and employed 2026: invoices, SVS, Bewirtung, new desk with GFB", () => {
    const t = setup();
    t.income(5_000_000, "2025-05-05");
    t.income(6_000_000, "2026-05-05");
    t.cost("svs", 1_000_000, "2026-06-01", false);
    t.cost("bewirtung", 10_000, "2026-06-01");
    t.asset({ acquisitionDate: "2026-02-01", inServiceDate: "2026-02-01", allowance: "gfb" });
    t.answer(2026, { ...BASE, otherJobWorkplace: true, otherJobIncomeCents: 750_000, employers: 1 });
    // the first record is from May 2025: is that all the turnover of 2025?
    expect(t.report(2026)).toMatchObject({ questions: [{ field: "previousTurnoverCents", scope: "compare" }], previousTurnover: { cents: 5_000_000, partialFrom: "2025-05-05" } });
    t.answer(2026, { previousTurnoverCents: 5_000_000 });
    const r = t.report(2026);
    // 60,000 − 10,000 − 100 − 200 AfA − 1,200 = 48,500; + 50 = 48,550; 4,950 + min(15,550 × 13 % = 2,021.50; 2,000)
    expect(kz(r)).toEqual({ "9040": 6_000_000, "9130": 20_000, "9200": 10_000, "9217": 120_000, "9225": 1_000_000, "9280": 5_000, "9221": 495_000, "9227": 200_000 });
    expect(r.result.taxProfitCents).toBe(4_160_000);
    expect(r.questions).toEqual([]);
    // 15 % × 60,000 = 9,000: 60,000 − 10,000 − 1,200 − 9,000 = 39,800 − 4,950
    expect(r.comparison.map((c) => [c.key, c.eligible, c.taxProfitCents])).toEqual([["actual", true, 4_160_000], ["basis_standard", true, 3_485_000], ["small_service", true, 3_285_000]]);
    expect(taxYearView(t.db, 2026).ear.profitCents).toBe(computeEar(t.db, 2026).profitCents);
  });

  test("Kleinunternehmer: limit uses the net turnover also without the exemption", () => {
    const t = setup();
    t.income(5_500_000, "2025-05-05"); // 66,000 gross
    t.income(6_050_001, "2026-05-05");
    t.answer(2025, BASE);
    t.answer(2026, BASE);
    const small = (year: number) => t.report(year).comparison.find((c) => c.method === "kleinunternehmer")!;
    expect(small(2025).eligible).toBeNull(); // nothing known about 2024
    expect(small(2026)).toMatchObject({ eligible: false });
    const k = setup(true);
    k.income(1_000_000, "2026-01-05");
    k.cost("software_abos", 100_000, "2026-02-01");
    k.answer(2026, { ...BASE, worksAtHome: false });
    expect(kz(k.report(2026))).toEqual({ "9040": 1_000_000, "9230": 120_000, "9221": 132_000 });
    expect(taxYearView(k.db, 2026).inputVat).toBeNull();
  });

  test("GFB taxed again on a sale within four years: only the part that was used", () => {
    const t = setup();
    t.income(4_000_000, "2025-05-05");
    const a = t.asset({ allowance: "gfb" });
    t.answer(2025, { ...BASE, worksAtHome: false });
    // 2025: 40,000 − 200 AfA = 39,800 → 6,800 × 13 % = 884 of the 2,000
    expect(kz(t.report(2025))["9227"]).toBe(88_400);
    expect(registerAllowances(t.db, [a]).get(a.id)).toEqual({ cents: 88_400, preliminary: false });
    disposeAsset(t.db, a.id, { disposalKind: "sold", disposalDate: "2026-06-30", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-06-30" });
    expect(kz(t.report(2026))["9234"]).toBe(88_400);
    // had 2025 been a flat-rate year, nothing was claimed
    t.answer(2025, { profitMethod: "basis" });
    expect(kz(t.report(2026))["9234"]).toBeUndefined();
  });

  test("GFB of a supported year nesev doesn't know: asked, not 0", () => {
    const t = setup();
    t.income(4_000_000, "2026-05-05");
    const a = t.asset({ acquisitionDate: "2025-06-01", inServiceDate: "2025-06-01", allowance: "gfb" });
    disposeAsset(t.db, a.id, { disposalKind: "sold", disposalDate: "2026-06-30", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-06-30" });
    const asked = () => t.report(2026).questions.some((q) => q.field === "recaptureGfbCents");
    expect(asked()).toBe(true);
    expect(registerAllowances(t.db, [a]).has(a.id)).toBe(false);
    // the answers alone don't help, nor does revenue with open questions
    t.answer(2025, { ...BASE, worksAtHome: false });
    expect(asked()).toBe(true);
    t.income(4_000_000, "2025-05-05");
    expect(asked()).toBe(false);
    expect(kz(t.report(2026))["9234"]).toBe(88_400); // 40,000 − 200 AfA = 39,800 → 6,800 × 13 %
    t.answer(2025, { branchCode: null });
    expect(asked()).toBe(true);
    // the register shows what it is today, but says that it isn't settled
    expect(registerAllowances(t.db, [a]).get(a.id)).toEqual({ cents: 88_400, preliminary: true });
    t.answer(2026, { recaptureGfbCents: 50_000 });
    expect(kz(t.report(2026))["9234"]).toBe(50_000);
  });

  test("a filed year: its frozen allowance counts, also when the live figures moved since", () => {
    const t = setup();
    t.income(4_000_000, "2025-05-05");
    const a = t.asset({ allowance: "gfb" });
    t.answer(2025, { ...BASE, worksAtHome: false });
    disposeAsset(t.db, a.id, { disposalKind: "sold", disposalDate: "2026-06-30", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-06-30" });
    const f = createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: taxYearView(t.db, 2025).figures as never }, "2026-12-22");
    patchAnswers(t.db, 2025, { incomeType: null, transitPassCents: 100_000 }); // past the lock, like an update of nesev
    expect(kz(t.report(2026))["9234"]).toBe(88_400);
    reopenTaxFiling(t.db, f.id, "x");
    expect(t.report(2026).questions.some((q) => q.field === "recaptureGfbCents")).toBe(true);
  });

  test("undoing a disposal forgets the answer about its cause", () => {
    const t = setup();
    const a = t.asset({ allowance: "ifb" });
    const b = t.asset({ allowance: "ifb" });
    const scrap = { disposalKind: "scrapped", disposalDate: "2026-01-31" } as const;
    disposeAsset(t.db, a.id, scrap);
    t.answer(2026, { forceMajeureAssetIds: [a.id, b.id], ordinaryDisposalAssetIds: [a.id] });
    undoDisposal(t.db, a.id);
    expect(getAnswers(t.db, 2026)).toEqual({ version: 1, forceMajeureAssetIds: [b.id] } as never);
    disposeAsset(t.db, a.id, scrap);
    expect(t.report(2026).questions.map((q) => q.field)).toContain("forceMajeureAssetIds");
  });

  test("changing how or when an asset went asks about the cause again; saving it unchanged doesn't", () => {
    const t = setup();
    const a = t.asset({ allowance: "ifb" });
    const scrap = { disposalKind: "scrapped", disposalDate: "2026-01-31" } as const;
    const sale = { disposalKind: "sold", disposalDate: "2026-01-31", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-01-31" } as const;
    const force = () => {
      disposeAsset(t.db, a.id, scrap);
      t.answer(2026, { forceMajeureAssetIds: [a.id] });
      expect(kz(t.report(2026))["9337"]).toBeUndefined();
    };
    force();
    disposeAsset(t.db, a.id, scrap);
    expect(getAnswers(t.db, 2026).forceMajeureAssetIds).toEqual([a.id]);
    disposeAsset(t.db, a.id, sale);
    expect(getAnswers(t.db, 2026).forceMajeureAssetIds).toBeUndefined();
    expect(kz(t.report(2026))["9337"]).toBe(20_000); // 10 % of 2,000: sold, so taxed again
    force();
    disposeAsset(t.db, a.id, { ...scrap, disposalDate: "2026-02-01" });
    expect(getAnswers(t.db, 2026).forceMajeureAssetIds).toBeUndefined();
    // refused as a whole: the answer stays when the disposal can't be saved
    force();
    expect(() => disposeAsset(t.db, a.id, { ...sale, disposalDocumentId: 999, disposalTaxRateBp: undefined })).toThrow("fertiggestellte Rechnung");
    expect(getAnswers(t.db, 2026).forceMajeureAssetIds).toEqual([a.id]);
    createTaxFiling(t.db, { kind: "year", periodKey: "2026", filedOn: "2027-03-01", note: "", euServicesIn021: false, expected: taxYearView(t.db, 2026).figures as never }, "2027-03-01");
    expect(() => guardFilings(t.db, (tx) => disposeAsset(tx, a.id, sale))).toThrow(FilingLockError);
    expect(getAnswers(t.db, 2026).forceMajeureAssetIds).toEqual([a.id]);
  });

  test("IFB of 2024 (no amounts for that year): rate by date; GFB of 2024 is asked for", () => {
    const t = setup();
    const x = { acquisitionDate: "2024-05-01", inServiceDate: "2024-05-01" };
    for (const allowance of ["ifb", "gfb"] as const) {
      const a = t.asset({ ...x, allowance });
      disposeAsset(t.db, a.id, { disposalKind: "scrapped", disposalDate: "2026-01-31" });
    }
    const r = t.report(2026);
    expect(kz(r)["9337"]).toBe(20_000);
    expect(r.questions.map((q) => q.field)).toEqual(expect.arrayContaining(["forceMajeureAssetIds", "recaptureGfbCents"]));
  });

  test("assets refuse an allowance they can't have, also when another field changes", () => {
    const t = setup();
    expect(() => t.asset({ usefulLifeYears: 3, allowance: "ifb" })).toThrow("mindestens 4 Jahre");
    const a = t.asset({ allowance: "ifb" });
    expect(() => updateAsset(t.db, a.id, { isUsed: true })).toThrow("Gebraucht");
    expect(updateAsset(t.db, a.id, { isUsed: true, allowance: "none" })).toMatchObject({ isUsed: true, allowance: "none" });
    expect(updateAsset(t.db, a.id, { notes: "x" })).toMatchObject({ isUsed: true, allowance: "none" });
  });

  test("register CSV shows the allowance", () => {
    const t = setup();
    t.asset({ allowance: "ifb" });
    const reg = assetRegister(t.db, 2025);
    const csv = (today: string) => assetsCsv(reg, registerAllowances(t.db, reg.rows, today)).split("\r\n");
    const lines = csv("2026-06-01");
    expect(lines[0]).toContain("Freibetrag");
    expect(lines[1]).toContain("Investitionsfreibetrag (vorläufig);200,00"); // questions open
    t.answer(2025, { ...BASE, worksAtHome: false });
    expect(csv("2026-01-01")[1]).toContain("Investitionsfreibetrag;200,00");
    expect(csv("2025-12-31")[1]).toContain("Investitionsfreibetrag (vorläufig);200,00"); // the year is still running
    expect(new Set(lines.filter(Boolean).map((l) => l.split(";").length)).size).toBe(1);
  });

  test("Vorsteuer: assets and goods stay deductible besides the flat rate, foreign turnover and asset sales don't count", () => {
    const t = setup();
    t.income(1_000_000, "2026-02-01");
    t.cost("software_abos", 50_000, "2026-02-01");
    t.cost("wareneinkauf", 10_000, "2026-02-01");
    t.cost("fremdleistungen", 100_000, "2026-02-01");
    const a = t.asset();
    disposeAsset(t.db, a.id, { disposalKind: "sold", disposalDate: "2026-06-30", disposalProceedsCents: 100_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-06-30" });
    expect(inputVatOfYear(t.db, 2026, 0.5)).toEqual({ turnoverCents: 1_000_000, actualCents: 32_000, separateCents: 12_000 });
    expect(taxYearView(t.db, 2026).inputVat).toMatchObject({ flatCents: 18_000, separateCents: 2_000, actualCents: 32_000 });
    // half of the subcontractors directly in the services sold: 50 % of 200 VAT on top (§ 14 Abs 1 Z 1 lit c UStG)
    t.answer(2026, { directSubcontractorCents: 50_000 });
    expect(taxYearView(t.db, 2026).inputVat).toMatchObject({ separateCents: 12_000 });
  });
});

describe("answers and the lock", () => {
  test("stored as a patch; other years and dates outside the year refused", () => {
    const t = setup();
    t.answer(2026, { worksAtHome: true, employers: 1 });
    t.answer(2026, { worksAtHome: null });
    expect(getAnswers(t.db, 2026)).toEqual({ version: 1, employers: 1 } as never);
    expect(() => t.answer(2027, { employers: 1 })).toThrow("2027");
    expect(() => t.answer(2026, { businessFrom: "2025-01-01" })).toThrow("2026");
    expect(() => t.answer(2026, { businessFrom: "2026-05-01", businessTo: "2026-04-01" })).toThrow("vor dem Beginn");
    expect(t.db.select().from(taxYears).all()).toHaveLength(1);
  });

  test("a filed year: amounts are locked, the rest isn't; figures of the lock equal the page's", () => {
    const t = setup();
    t.income(4_000_000, "2025-05-05");
    const a = t.asset({ allowance: "ifb" });
    t.answer(2025, BASE);
    const { figures } = taxYearView(t.db, 2025);
    expect(figures.sections.yearResult!.at(-1)).toMatchObject({ key: "final", amountCents: t.report(2025).result.taxProfitCents });
    createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: figures as never }, "2026-12-22");
    expect(() => t.answer(2025, { worksAtHome: false })).toThrow(FilingLockError);
    expect(() => t.answer(2025, { worksAtHome: false })).toThrow("KZ 9217");
    expect(() => guardFilings(t.db, (tx) => updateAsset(tx, a.id, { allowance: "none" }))).toThrow("KZ 9276");
    expect(() => t.answer(2025, { employers: 1 })).toThrow("Arbeitgeber (E 1): nicht beantwortet → 1");
    t.answer(2025, { hasRentalIncome: false });
    t.answer(2026, BASE); // another year
    expect(getAnswers(t.db, 2025)).toMatchObject({ worksAtHome: true, hasRentalIncome: false });
    expect(taxFilingStatus(t.db, "year", "2025", "2026-12-22")).toMatchObject({ state: "filed", changedCount: 0 });
  });

  test("a filed year: the answers on the form are locked too, with readable values", () => {
    const t = setup();
    t.income(4_000_000, "2025-05-05");
    t.answer(2025, BASE);
    const file = () => createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: taxYearView(t.db, 2025).figures as never }, "2026-12-22");
    const { figures } = taxYearView(t.db, 2025);
    t.answer(2025, { incomeType: "gewerbe" });
    expect(() => createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: figures as never }, "2026-12-22")).toThrow("Werte haben sich geändert");
    t.answer(2025, { incomeType: "selbstaendig" });
    const f = file();
    expect(() => t.answer(2025, { incomeType: "gewerbe" })).toThrow("Art der Tätigkeit: Freiberuflich (§ 22) → Gewerblich (§ 23)");
    expect(() => t.answer(2025, { branchCode: "622" })).toThrow("Branchenkennzahl: 621 Programmierungstätigkeiten → 622");
    expect(() => t.answer(2025, { wholeYear: false, businessFrom: "2025-01-15" })).toThrow("Wirtschaftsjahr: 01.01.2025 – 31.12.2025 → 15.01.2025 – 31.12.2025");
    expect(() => t.answer(2025, { mixedBusiness: true })).toThrow("Mischbetrieb: Nein → Ja");
    expect(() => t.answer(2025, { noticeIncomeCents: 100_000 })).toThrow("§ 109a (KZ 9050)");
    expect(() => t.answer(2025, { profitMethod: "basis" })).toThrow(FilingLockError);
    t.answer(2025, { profitMethod: "actual", waiveBasicAllowance: false, leftBasisYear: 2015 }); // same as reported
    expect(taxFilingStatus(t.db, "year", "2025", "2026-12-22").changedCount).toBe(0);
    reopenTaxFiling(t.db, f.id, "falsche Einordnung");
    t.answer(2025, { incomeType: "gewerbe" });
    const s = taxFilingStatus(t.db, "year", "2025", "2026-12-22");
    expect(s.comparison.filter((r) => r.changed)).toMatchObject([
      { section: "e1", key: "320", reportedCents: 3_385_000, currentCents: 0 },
      { section: "e1", key: "330", reportedCents: 0, currentCents: 3_385_000 },
      { section: "answers", label: "Art der Tätigkeit", text: { reported: "Freiberuflich (§ 22)", current: "Gewerblich (§ 23)" } },
    ]);
  });

  test("a year filed before these sections existed: not shown as changed, not locked by the answers", () => {
    const t = setup();
    t.income(4_000_000, "2025-05-05");
    const { figures } = taxYearView(t.db, 2025);
    const f = createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: figures as never }, "2026-12-22");
    const old = Object.fromEntries(Object.entries(figures.sections).filter(([k]) => !k.startsWith("year") && k !== "e1"));
    t.db.$client.run("update tax_filings set figures = ? where id = ?", [JSON.stringify({ version: 1, sections: old }), f.id]);
    t.answer(2025, BASE);
    expect(taxFilingStatus(t.db, "year", "2025", "2026-12-22").changedCount).toBe(0);
  });

  test("a year without amounts keeps the EAR figures only", () => {
    const t = setup();
    t.income(100, "2024-05-05");
    const view = taxYearView(t.db, 2024);
    expect(view.report.supported).toBe(false);
    expect(view.figures).toEqual(yearFigures(computeEar(t.db, 2024), view.report, {}, computeU1(t.db, 2024)));
    expect(Object.keys(view.figures.sections)).toEqual(["summary", "e1a", "corrections", "categories", "u1"]);
  });
});

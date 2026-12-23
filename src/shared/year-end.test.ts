import { describe, expect, test } from "bun:test";
import { branchCodeProblem, BRANCH_CODES } from "./branches";
import { ALLOWANCE_CONDITIONS, allowanceProblems, ifbRate, isRecaptured, retentionEnd } from "./allowances";
import type { TaxYearAnswers } from "./schemas/tax-year";
import { mergeAnswers, taxYearDataSchema, taxYearPatchSchema } from "./schemas/tax-year";
import { isServiceBranch } from "./service-branches";
import { taxParams } from "./tax-params";
import { compareInputVat, computeYearEnd, profitAllowance, workplaceAllowance, type YearEndAsset, type YearEndContext, type YearEndEar, type YearEndReport } from "./year-end";

const P25 = taxParams(2025)!;
const P26 = taxParams(2026)!;
const EUR = 100;

/** income and expenses by Kennzahl, in euros */
function ear(year: number, kz: Record<string, number>, categories: Record<string, number> = {}, corrections: Record<string, number> = {}): YearEndEar {
  const rows = (r: Record<string, number>) => Object.entries(r).map(([k, v]) => ({ kz: k, label: k, amountCents: Math.round(v * EUR) }));
  return {
    year,
    e1a: rows(kz),
    corrections: rows(corrections).map((c) => ({ ...c, note: "" })),
    groups: [{ categories: Object.entries(categories).map(([key, v]) => ({ key, amountCents: Math.round(v * EUR) })) }],
  };
}
const NO_PLACE: TaxYearAnswers = { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: false, basisRate: "standard" };
const CTX: YearEndContext = { previousTurnoverCents: 5_000_000, smallBusinessTurnover: { currentCents: 5_000_000, previousCents: 5_000_000 }, earlierMethods: [], dataFrom: "2020-01-01" };
const asset = (over: Partial<YearEndAsset> = {}): YearEndAsset => ({
  id: 1, number: "AV-0001", name: "Tisch", acquisitionDate: "2026-03-01", costCents: 2_000_00, usefulLifeYears: 10, isUsed: false, businessShareBp: 10000,
  allowance: "none", disposalDate: null, disposalKind: null, ...over,
});
function run(e: YearEndEar, answers: TaxYearAnswers = NO_PLACE, assets: YearEndAsset[] = [], over: { ctx?: Partial<YearEndContext>; claimed?: [number, number | null][] } = {}): YearEndReport {
  const r = computeYearEnd({ ear: e, answers, assets, claimedEarlier: new Map(over.claimed ?? []), context: { ...CTX, ...over.ctx } });
  if (!r.supported) throw new Error(r.reason);
  return r;
}
const kz = (r: YearEndReport) => Object.fromEntries([...r.result.income, ...r.result.expenses, ...r.result.corrections, ...r.result.allowances].map((x) => [x.kz, x.amountCents / EUR]));
const method = (r: YearEndReport, key: string) => r.comparison.find((c) => c.key === key)!;

describe("parameters", () => {
  test("a year without amounts is unsupported, never another year's", () => {
    for (const year of [2024, 2027]) {
      expect(taxParams(year)).toBeNull();
      const r = computeYearEnd({ ear: ear(year, { "9040": 1 }), answers: {}, assets: [], claimedEarlier: new Map(), context: null });
      expect(r).toMatchObject({ supported: false, year });
    }
  });
  test("service branches: 621 programming, 661 only from 2026, retail not", () => {
    expect([isServiceBranch("621", 2025), isServiceBranch("661", 2025), isServiceBranch("661", 2026), isServiceBranch("471", 2026)]).toEqual([true, false, true, false]);
  });
});

describe("Arbeitsplatzpauschale", () => {
  const home: TaxYearAnswers = { worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no" };
  const place = (p: typeof P25, a: TaxYearAnswers, months = 12) => {
    const { result: r, questions } = workplaceAllowance(p, { ...home, ...a }, months);
    return [r.kind, r.amountCents / EUR, questions.map((q) => q.field).join()];
  };
  test("limit of the other income: exactly the limit is still the big one, one cent more is not", () => {
    expect(place(P25, { otherJobWorkplace: true, otherJobIncomeCents: 13_308_00 })).toEqual(["big", 1200, ""]);
    expect(place(P25, { otherJobWorkplace: true, otherJobIncomeCents: 13_308_01 })).toEqual(["small", 300, ""]);
    expect(place(P26, { otherJobWorkplace: true, otherJobIncomeCents: 13_539_00 })).toEqual(["big", 1200, ""]);
    expect(place(P26, { otherJobWorkplace: true, otherJobIncomeCents: 13_539_01 })).toEqual(["small", 300, ""]);
  });
  test("other work without a workplace elsewhere doesn't matter", () => {
    expect(place(P26, { otherJobWorkplace: false, otherJobIncomeCents: 50_000_00 })).toEqual(["big", 1200, ""]);
  });
  test("excluded: no home, Arbeitszimmer, another room", () => {
    expect(place(P26, { worksAtHome: false })).toEqual(["none", 0, ""]);
    expect(place(P26, { claimsStudy: true })).toEqual(["none", 0, ""]);
    expect(place(P26, { otherBusinessRoom: "all" })).toEqual(["none", 0, ""]);
  });
  test("Arbeitszimmer: the return can't be finished with nesev (KZ 9275)", () => {
    const go = (a: TaxYearAnswers) => run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, ...home, claimsStudy: true, ...a });
    expect(go({})).toMatchObject({ complete: false, blockers: [expect.stringContaining("9275")] });
    expect(go({ worksAtHome: false })).toMatchObject({ complete: true, blockers: [] });
    // the flat rate covers it: nothing to enter
    const flat = go({ profitMethod: "basis" });
    expect(flat).toMatchObject({ complete: true, blockers: [] });
    expect(flat.warnings.join()).toContain("Arbeitszimmer");
  });
  test("months: 100 / 25 each, no more than the business ran; the income limit isn't prorated", () => {
    expect(place(P26, { otherJobWorkplace: false }, 5)).toEqual(["big", 500, ""]);
    expect(place(P26, { otherJobWorkplace: true, otherJobIncomeCents: 14_000_00 }, 5)).toEqual(["small", 125, ""]);
    expect(place(P26, { otherJobWorkplace: true, otherJobIncomeCents: 13_000_00 }, 5)).toEqual(["big", 500, ""]);
    expect(place(P26, { otherBusinessRoom: "part", workplaceMonths: 7, otherJobWorkplace: false })).toEqual(["big", 700, ""]);
    expect(place(P26, { otherBusinessRoom: "part", workplaceMonths: 7, otherJobWorkplace: false }, 3)).toEqual(["big", 300, ""]);
    expect(place(P26, { otherBusinessRoom: "part", workplaceMonths: 0 })).toEqual(["none", 0, ""]);
  });
  test("asks one question after the other and stays cautious", () => {
    expect(workplaceAllowance(P26, {}, 12).questions.map((q) => q.field)).toEqual(["worksAtHome"]);
    expect(place(P26, { claimsStudy: undefined })).toEqual(["none", 0, "claimsStudy"]);
    expect(place(P26, { otherBusinessRoom: undefined })).toEqual(["none", 0, "otherBusinessRoom"]);
    expect(place(P26, { otherBusinessRoom: "part" })).toEqual(["none", 0, "workplaceMonths"]);
    expect(place(P26, {})).toEqual(["small", 300, "otherJobWorkplace"]);
    expect(place(P26, { otherJobWorkplace: true })).toEqual(["small", 300, "otherJobIncomeCents"]);
  });
  test("ergonomic furniture only next to the small one, at most 300", () => {
    const small = { ...NO_PLACE, ...home, otherJobWorkplace: true, otherJobIncomeCents: 20_000_00 };
    const r = run(ear(2026, { "9040": 20_000 }), { ...small, furnitureCents: 450_00 });
    expect(kz(r)).toMatchObject({ "9215": 300, "9216": 300 });
    expect(r.warnings.join()).toMatch(/150,00.*Überhang/);
    expect(kz(run(ear(2026, { "9040": 20_000 }), { ...small, otherJobIncomeCents: 1, furnitureCents: 200_00 }))).not.toHaveProperty("9216");
    // flat rate: 9215 yes, 9216 no (EStR Rz 4127)
    const flat = run(ear(2026, { "9040": 20_000 }), { ...small, furnitureCents: 200_00, profitMethod: "basis" });
    expect(kz(flat)).toMatchObject({ "9215": 300 });
    expect(kz(flat)).not.toHaveProperty("9216");
  });
  test("booked rent next to it warns", () => {
    const a = { ...NO_PLACE, ...home, otherJobWorkplace: false };
    expect(run(ear(2026, { "9040": 100, "9180": 50 }, { miete: 50 }), a).warnings.join()).toMatch(/„Miete, Pacht & Leasing“ sind \D*50,00/);
    expect(run(ear(2026, { "9040": 100, "9180": 50, "9230": 20 }, { miete: 50, betriebskosten: 20 }), a).warnings.join()).toMatch(/„Miete, Pacht & Leasing“ und „Betriebskosten & Energie“ sind \D*70,00/);
  });
});

describe("Gewinnfreibetrag", () => {
  const at = (eur: number) => {
    const { basicCents, investmentRoomCents } = profitAllowance(P26, Math.round(eur * EUR));
    return [basicCents / EUR, investmentRoomCents / EUR];
  };
  test("tiers", () => {
    expect(at(-1)).toEqual([0, 0]);
    expect(at(0)).toEqual([0, 0]);
    expect(at(10_000)).toEqual([1500, 0]);
    expect(at(33_000)).toEqual([4950, 0]);
    expect(at(33_001)).toEqual([4950, 0.13]);
    expect(at(178_000)).toEqual([4950, 18_850]);
    expect(at(353_000)).toEqual([4950, 31_100]);
    expect(at(583_000)).toEqual([4950, 41_450]); // 46,400 in all
    expect(at(1_000_000)).toEqual([4950, 41_450]);
  });
  test("rounded down to the cent, the investment part over all tiers together", () => {
    expect(at(31_133.33)).toEqual([4669.99, 0]); // 4,669.9995
    expect(at(7282.5)).toEqual([1092.37, 0]); // 1,092.375
    expect(at(33_000.05)).toEqual([4950, 0]); // 0.0065
    expect(at(33_000.12)).toEqual([4950, 0.01]); // 0.0156
    expect(at(178_000.1)).toEqual([4950, 18_850]); // 0.007
    // 145,000 × 13 % + 175,000 × 7 % + 0.23 × 4.5 % (0.01035)
    expect(at(353_000.23)).toEqual([4950, 31_100.01]);
    // never above the unrounded percentage, never a whole cent below it
    for (let cents = 1; cents < 3_300_000; cents += 997) {
      const over = profitAllowance(P26, cents).basicCents * 100 - cents * 15;
      if (over > 0 || over <= -100) throw new Error(`${cents}: ${over}`);
    }
  });
  test("EStR Rz 3705 example 3: 50,000 → 4,950 (then 4,500) + 13 % of the rest", () => {
    // tiers of 2025/26: 33,000 × 15 % + 17,000 × 13 % = 4,950 + 2,210
    expect(at(50_000)).toEqual([4950, 2210]);
  });
  test("limited by the cost of the chosen assets, earliest acquisition first", () => {
    const assets = [
      asset({ id: 2, number: "AV-0002", acquisitionDate: "2026-06-01", costCents: 1_500_00, allowance: "gfb" }),
      asset({ id: 1, acquisitionDate: "2026-02-01", costCents: 1_000_00, allowance: "gfb" }),
    ];
    const r = run(ear(2026, { "9040": 50_000 }), NO_PLACE, assets);
    expect(kz(r)).toEqual({ "9040": 50_000, "9221": 4950, "9227": 2210 });
    expect(r.result.assetAllowances.map((x) => [x.number, x.amountCents / EUR])).toEqual([["AV-0001", 1000], ["AV-0002", 1210]]);
    expect(r.result.taxProfitCents).toBe(42_840_00);
    // enough room: the cost is the limit (80,000: 47,000 × 13 % = 6,110)
    expect(kz(run(ear(2026, { "9040": 80_000 }), NO_PLACE, assets))["9227"]).toBe(2500);
  });
  test("no effect up to 33,000, none on a loss; waiver", () => {
    const g = [asset({ allowance: "gfb" })];
    const r = run(ear(2026, { "9040": 33_000 }), NO_PLACE, g);
    expect(kz(r)).toEqual({ "9040": 33_000, "9221": 4950 });
    expect(r.warnings.join()).toContain("wirkt nicht");
    const loss = run(ear(2026, { "9040": 1000, "9230": 3000 }), NO_PLACE, g);
    expect(loss.result.allowances).toEqual([]);
    expect(loss.result.taxProfitCents).toBe(-2000_00);
    const waived = run(ear(2026, { "9040": 50_000 }), { ...NO_PLACE, waiveBasicAllowance: true }, g);
    expect(kz(waived)).toEqual({ "9040": 50_000, "9227": 2000 });
    expect(waived.basicAllowanceWaived).toBe(true);
  });
  test("base after the IFB and the corrections, asset sales included", () => {
    // 20,000 + 1,000 sale − 11,000 = 10,000; + 100 correction − 400 IFB = 9,700 → 15 % = 1,455 → 8,245
    const r = run(ear(2026, { "9040": 20_000, "9060": 1000, "9230": 11_000 }, {}, { "9280": 100 }), NO_PLACE, [asset({ allowance: "ifb" })]);
    expect(kz(r)).toEqual({ "9040": 20_000, "9060": 1000, "9230": 11_000, "9280": 100, "9344": -400, "9221": 1455 });
    expect([r.result.profitCents, r.result.correctedProfitCents, r.result.taxProfitCents]).toEqual([10_000_00, 9_700_00, 8_245_00]);
  });
});

describe("Investitionsfreibetrag", () => {
  test("rate by acquisition date", () => {
    const at = (d: string, eco = false) => ifbRate(d, eco) && `${ifbRate(d, eco)!.kz}:${ifbRate(d, eco)!.rateBp}`;
    expect([at("2022-12-31"), at("2023-01-01"), at("2025-10-31"), at("2025-11-01"), at("2026-12-31"), at("2027-01-01")]).toEqual([null, "9276:1000", "9276:1000", "9344:2000", "9344:2000", "9276:1000"]);
    expect([at("2025-10-31", true), at("2025-11-01", true)]).toEqual(["9277:1500", "9345:2200"]);
  });
  test("KZ per rate in 2025; allowed in a loss year", () => {
    const r = run(ear(2025, { "9040": 100 }), NO_PLACE, [
      asset({ id: 1, acquisitionDate: "2025-10-31", allowance: "ifb" }),
      asset({ id: 2, acquisitionDate: "2025-11-01", allowance: "ifb" }),
      asset({ id: 3, acquisitionDate: "2025-01-02", allowance: "ifb_eco" }),
      asset({ id: 4, acquisitionDate: "2025-12-31", allowance: "ifb_eco" }),
    ]);
    expect(kz(r)).toEqual({ "9040": 100, "9276": -200, "9277": -300, "9344": -400, "9345": -440 });
    expect(r.result.taxProfitCents).toBe(-1240_00);
  });
  test("cap of one million, highest rate first; 1/12 per month", () => {
    const big = [asset({ id: 1, acquisitionDate: "2026-01-02", costCents: 900_000_00, allowance: "ifb" }), asset({ id: 2, acquisitionDate: "2026-05-02", costCents: 200_000_00, allowance: "ifb_eco" })];
    expect(kz(run(ear(2026, {}), NO_PLACE, big))).toMatchObject({ "9345": -44_000, "9344": -160_000 });
    const short = run(ear(2026, {}), { ...NO_PLACE, wholeYear: false, businessTo: "2026-06-15" }, big);
    expect(kz(short)).toMatchObject({ "9345": -44_000, "9344": -60_000 });
    expect(short.warnings.join()).toContain("Höchstbetrag");
  });
  test("conditions: four years, new, business property", () => {
    expect(allowanceProblems(asset({ usefulLifeYears: 4 }), "ifb")).toEqual([]);
    expect(allowanceProblems(asset({ usefulLifeYears: 3 }), "gfb")).toHaveLength(1);
    expect(allowanceProblems(asset({ isUsed: true }), "ifb")).toHaveLength(1);
    expect(allowanceProblems(asset({ businessShareBp: 5000 }), "gfb")).toEqual([]);
    expect(allowanceProblems(asset({ businessShareBp: 4999 }), "gfb")).toHaveLength(1);
    // stored anyway (e.g. old data): ignored with a warning; 60 % business use counts with the full cost
    expect(run(ear(2026, { "9040": 1 }), NO_PLACE, [asset({ usefulLifeYears: 3, allowance: "ifb" })]).result.corrections).toEqual([]);
    expect(kz(run(ear(2026, {}), NO_PLACE, [asset({ businessShareBp: 6000, allowance: "ifb" })]))["9344"]).toBe(-400);
  });
  test("cars count up to 40,000: said in the conditions, warned about above it", () => {
    const warn = (costCents: number, allowance: "ifb_eco" | "gfb" = "ifb_eco") => run(ear(2026, { "9040": 1 }), NO_PLACE, [asset({ costCents, allowance })]).warnings.join().includes("40.000,00");
    expect([warn(40_000_00), warn(40_000_01), warn(50_000_00, "gfb")]).toEqual([false, true, false]);
    for (const k of ["ifb", "ifb_eco"] as const) expect(ALLOWANCE_CONDITIONS[k].join()).toContain("40.000");
  });
  test("suggests what an asset could bring", () => {
    const r = run(ear(2026, { "9040": 80_000 }), NO_PLACE, [asset(), asset({ id: 2, usefulLifeYears: 3 })]);
    expect(r.suggestions).toMatchObject([{ assetId: 1, ifbCents: 400_00, gfbCents: 2000_00 }]);
    expect(run(ear(2026, { "9040": 30_000 }), NO_PLACE, [asset()]).suggestions).toMatchObject([{ ifbCents: 400_00, gfbCents: 0 }]);
  });
});

describe("taxed again within four years", () => {
  test("the period ends four years later, that day included (Rz 3827)", () => {
    expect(retentionEnd("2022-08-12")).toBe("2026-08-12");
    expect(retentionEnd("2024-02-29")).toBe("2028-02-29");
    const gone = (disposalDate: string | null) => isRecaptured({ acquisitionDate: "2022-08-12", disposalDate });
    expect([gone("2026-08-12"), gone("2026-08-13"), gone(null)]).toEqual([true, false, false]);
  });
  const sold = asset({ acquisitionDate: "2025-05-01", allowance: "ifb", disposalDate: "2026-04-01", disposalKind: "sold" });
  test("IFB 9337 raises the base of the GFB, 9234 comes after it", () => {
    const r = run(ear(2026, { "9040": 10_000 }), NO_PLACE, [sold, { ...sold, id: 2, allowance: "gfb" }], { claimed: [[1, 200_00], [2, 500_00]] });
    // 10,000 + 200 = 10,200; − 1,530; + 500
    expect(kz(r)).toEqual({ "9040": 10_000, "9337": 200, "9221": 1530, "9234": 500 });
    expect(r.result.taxProfitCents).toBe(9_170_00);
    expect(r.complete).toBe(true);
  });
  test("scrapped: asks for the cause, force majeure isn't taxed", () => {
    const x = { ...sold, disposalKind: "scrapped" as const };
    const go = (a: TaxYearAnswers) => run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, ...a }, [x], { claimed: [[1, 200_00]] });
    expect(go({})).toMatchObject({ complete: false, questions: expect.arrayContaining([expect.objectContaining({ field: "forceMajeureAssetIds" })]) });
    expect(kz(go({}))["9337"]).toBe(200);
    expect(go({ ordinaryDisposalAssetIds: [1] }).complete).toBe(true);
    expect(kz(go({ forceMajeureAssetIds: [1] }))["9337"]).toBeUndefined();
    expect(go({ forceMajeureAssetIds: [1] }).complete).toBe(true);
  });
  test("an unknown amount is asked for, an entered one wins", () => {
    const g = { ...sold, allowance: "gfb" as const };
    const r = run(ear(2026, { "9040": 1000 }), NO_PLACE, [g], { claimed: [[1, null]] });
    expect(r.questions.map((q) => q.field)).toContain("recaptureGfbCents");
    expect(kz(run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, recaptureGfbCents: 300_00 }, [g], { claimed: [[1, null]] }))["9234"]).toBe(300);
  });
  test("one amount known, one not: the question and the answer are about the total of both", () => {
    const older = { ...sold, id: 2, number: "AV-0002", name: "Server", acquisitionDate: "2024-05-01" };
    const go = (a: TaxYearAnswers = {}) => run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, ...a }, [sold, older], { claimed: [[1, 3000_00], [2, null]] });
    const asked = go().questions.filter((q) => q.field === "recaptureIfbCents");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.text).toMatch(/AV-0001 Tisch, AV-0002 Server insgesamt .* Für AV-0002 Server kann nesev .*enthalten: AV-0001 \D*3\.000,00/);
    expect(kz(go())["9337"]).toBe(3000);
    expect(kz(go({ recaptureIfbCents: 5000_00 }))["9337"]).toBe(5000);
    expect(go({ recaptureIfbCents: 5000_00 }).warnings).toEqual([]);
    // only the unknown part entered: less than what nesev already knows
    expect(go({ recaptureIfbCents: 2000_00 }).warnings.join()).toMatch(/Eingetragen sind \D*2\.000,00.*AV-0001 Tisch sind es laut nesev \D*3\.000,00/);
  });
  test("an entered amount only counts while something is taxed again; a stale one is shown", () => {
    const stale = run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, recaptureIfbCents: 300_00, recaptureGfbCents: 100_00 });
    expect(kz(stale)).toEqual({ "9040": 1000, "9221": 150 });
    expect(stale.warnings.filter((w) => w.includes("ohne Wirkung"))).toHaveLength(2);
    const exempt = run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, recaptureIfbCents: 300_00, forceMajeureAssetIds: [1] }, [sold], { claimed: [[1, 200_00]] });
    expect(kz(exempt)["9337"]).toBeUndefined();
    expect(exempt.warnings.join()).toContain("ohne Wirkung");
    // the other kind doesn't make it count
    expect(kz(run(ear(2026, { "9040": 1000 }), { ...NO_PLACE, recaptureGfbCents: 300_00 }, [sold], { claimed: [[1, 200_00]] }))).not.toHaveProperty("9234");
  });
  test("bought and sold in the same year: neither claimed nor taxed again", () => {
    const r = run(ear(2026, { "9040": 1000 }), NO_PLACE, [asset({ allowance: "ifb", disposalDate: "2026-09-01", disposalKind: "sold" })]);
    expect(kz(r)).toEqual({ "9040": 1000, "9221": 150 });
  });
});

describe("flat rates", () => {
  const books = ear(2026, { "9040": 60_000, "9060": 1000, "9100": 500, "9110": 4000, "9130": 2000, "9160": 800, "9210": 300, "9225": 9000, "9230": 3000 }, { fremdleistungen: 4000, reise: 800 }, { "9280": 50 });
  const a: TaxYearAnswers = { ...NO_PLACE, profitMethod: "basis", directSubcontractorCents: 3_000_00, reimbursedTravelCents: 800_00, transitPassCents: 1_000_00 };
  test("Basispauschalierung 15 %: only the listed costs besides 9259", () => {
    const r = run(books, a, [asset({ allowance: "ifb" })]);
    // base 60,000 − 800 = 59,200 → 8,880; profit 61,000 − 500 − 3,000 − 800 − 500 − 9,000 − 8,880 = 38,320; GFB only 4,950
    expect(kz(r)).toEqual({ "9040": 60_000, "9060": 1000, "9100": 500, "9110": 3000, "9160": 800, "9165": 500, "9225": 9000, "9259": 8880, "9221": 4950 });
    expect([r.result.profitCents, r.result.taxProfitCents]).toEqual([38_320_00, 33_370_00]);
    expect(r.result.corrections).toEqual([]);
    expect(r.warnings.join()).toContain("stehen Investitionsfreibetrag und investitionsbedingter Gewinnfreibetrag nicht zu");
  });
  test("an IFB is taxed again next to a flat rate too", () => {
    const gone = asset({ acquisitionDate: "2025-05-01", allowance: "ifb", disposalDate: "2026-04-01", disposalKind: "sold" });
    const r = run(ear(2026, { "9040": 10_000 }), { ...NO_PLACE, profitMethod: "basis" }, [gone], { claimed: [[1, 200_00]] });
    // 10,000 − 1,500 + 200 = 8,700; 15 % = 1,305
    expect(kz(r)).toEqual({ "9040": 10_000, "9259": 1500, "9337": 200, "9221": 1305 });
    expect(r.result.taxProfitCents).toBe(7_395_00);
    // 20 % flat: 10,000 − 2,000 + 200 = 8,200 − 1,230
    expect(method(r, "small_service")).toMatchObject({ corrections: [{ kz: null, amountCents: 200_00 }], taxProfitCents: 6_970_00 });
  });
  test("reimbursed travel: not in the base of the Kleinunternehmerpauschalierung, but a cost", () => {
    const r = run(ear(2026, { "9040": 10_800, "9160": 800 }, { reise: 800 }), { ...NO_PLACE, reimbursedTravelCents: 800_00 });
    // base 10,800 − 800 = 10,000 → 2,000; 10,800 − 800 − 2,000 = 8,000
    expect(method(r, "small_service").profitCents).toBe(8_000_00);
  });
  test("6 %, 13.5 % in 2025, and the caps", () => {
    const flat = (year: number, turnover: number, basisRate: "standard" | "reduced") => kz(run(ear(year, { "9040": turnover }), { ...NO_PLACE, profitMethod: "basis", basisRate }))["9259"];
    expect([flat(2026, 10_000, "reduced"), flat(2025, 10_000, "standard")]).toEqual([600, 1350]);
    expect([flat(2025, 320_000, "standard"), flat(2025, 320_010, "standard"), flat(2025, 400_000, "reduced")]).toEqual([43_200, 43_200, 19_200]);
    expect([flat(2026, 420_010, "standard"), flat(2026, 500_000, "reduced")]).toEqual([63_000, 25_200]);
  });
  test("unanswered rate and subcontractors: asked, the cautious variant counts", () => {
    const r = run(books, { ...a, basisRate: undefined, directSubcontractorCents: undefined });
    expect(r.result.key).toBe("basis_reduced");
    expect(r.comparison.filter((c) => c.method === "basis").map((c) => c.eligible)).toEqual([null, null]); // only one of the rates applies
    expect(r.questions.filter((q) => q.scope === "e1a").map((q) => q.field)).toEqual(["directSubcontractorCents", "basisRate"]);
    expect(kz(r)).not.toHaveProperty("9110");
    // with actual costs the same questions only concern the comparison
    const actual = run(books, { ...NO_PLACE, basisRate: undefined });
    expect(actual.complete).toBe(true);
    expect(actual.comparison.map((c) => c.key)).toEqual(["actual", "basis_standard", "basis_reduced", "small_service"]);
  });
  test("eligibility: previous turnover to the cent, unknown, started this year", () => {
    const elig = (previousTurnoverCents: number | null, over: TaxYearAnswers = {}) => method(run(ear(2026, { "9040": 1 }), { ...NO_PLACE, ...over }, [], { ctx: { previousTurnoverCents } }), "basis_standard").eligible;
    expect([elig(420_000_00), elig(420_000_01), elig(null)]).toEqual([true, false, null]);
    expect(elig(null, { wholeYear: false, businessFrom: "2026-03-10" })).toBe(true);
    expect(elig(null, { previousTurnoverCents: 420_000_01 })).toBe(false);
    // 2025: 320,000 (§ 124b Z 474 EStG)
    const in2025 = (previousTurnoverCents: number) => method(run(ear(2025, { "9040": 1 }), NO_PLACE, [], { ctx: { previousTurnoverCents } }), "basis_standard").eligible;
    expect([in2025(320_000_00), in2025(320_000_01)]).toEqual([true, false]);
  });
  test("previous turnover from nesev: said so, and to be confirmed when nesev's data starts within that year", () => {
    const at = (dataFrom: string, over: TaxYearAnswers = {}, ctx: Partial<YearEndContext> = {}) => {
      const r = run(ear(2026, { "9040": 1 }), { ...NO_PLACE, ...over }, [], { ctx: { dataFrom, ...ctx } });
      return { b: method(r, "basis_standard"), s: method(r, "small_service"), ask: r.questions.filter((q) => q.field === "previousTurnoverCents"), p: r.previousTurnover };
    };
    const full = at("2024-12-31");
    expect(full).toMatchObject({ b: { eligible: true }, s: { eligible: true }, ask: [], p: { cents: 5_000_000, partialFrom: null } });
    expect(full.b.reasons.join()).toContain("laut nesev, falls vollständig");
    expect(at("2025-01-01").ask).toEqual([]);
    const part = at("2025-05-05");
    expect(part).toMatchObject({ b: { eligible: null }, s: { eligible: null }, ask: [{ scope: "compare" }], p: { partialFrom: "2025-05-05" } });
    expect(part.ask[0]!.text).toContain("05.05.2025");
    const confirmed = at("2025-05-05", { previousTurnoverCents: 5_000_000 });
    expect(confirmed).toMatchObject({ b: { eligible: true }, ask: [] });
    expect(confirmed.b.reasons.join()).not.toContain("laut nesev");
    // a part that is already too much stays a no
    expect(at("2025-05-05", {}, { previousTurnoverCents: 420_000_01 }).b.eligible).toBe(false);
  });
  test("tax advice: business cost with actual costs, Sonderausgabe next to a flat rate", () => {
    const e = ear(2026, { "9040": 10_000, "9230": 900 }, { beratung: 900 });
    expect(run(e).taxAdvice).toEqual({ bookedCents: 900_00, amountCents: null, specialExpense: false });
    const flat = run(e, { ...NO_PLACE, profitMethod: "basis" });
    expect(flat.taxAdvice).toMatchObject({ specialExpense: true });
    expect(flat.questions.filter((q) => q.field !== "employers")).toMatchObject([{ field: "taxAdviceCents", scope: "e1" }]);
    expect(run(e, { ...NO_PLACE, profitMethod: "basis", taxAdviceCents: 700_00 })).toMatchObject({ taxAdvice: { amountCents: 700_00 }, questions: [{ field: "employers" }] });
    expect(run(e, { ...NO_PLACE, profitMethod: "basis", taxAdviceCents: 1000_00 }).taxAdvice).toMatchObject({ amountCents: 900_00 });
    expect(run(ear(2026, { "9040": 1 })).taxAdvice).toBeNull();
  });
  test("lock-in: five years after leaving the Basispauschalierung, three for Kleinunternehmer", () => {
    const at = (year: number, basis: number, small: number) => {
      const r = run(ear(year, { "9040": 1 }), NO_PLACE, [], { ctx: { earlierMethods: [{ year: basis, method: "basis" }, { year: small, method: "kleinunternehmer" }] } });
      return [method(r, "basis_standard").eligible, method(r, "small_service").eligible];
    };
    expect(at(2026, 2020, 2022)).toEqual([true, true]);
    expect(at(2026, 2021, 2023)).toEqual([false, false]);
    expect(at(2026, 2025, 2025)).toEqual([true, true]); // still in use last year
    expect(run(ear(2026, { "9040": 1 }), NO_PLACE, [], { ctx: { earlierMethods: [{ year: 2025, method: "basis" }] } }).warnings.join()).toContain("erst ab 2031");
  });
  test("lock-in from the answered year, without anything about it in nesev", () => {
    const at = (a: TaxYearAnswers) => {
      const r = run(ear(2026, { "9040": 1 }), { ...NO_PLACE, ...a });
      return [method(r, "basis_standard").eligible, method(r, "small_service").eligible];
    };
    // last used 2020 → again from 2026; 2021 → 2027
    expect(at({ leftBasisYear: 2020 })).toEqual([true, true]);
    expect(at({ leftBasisYear: 2021 })).toEqual([false, true]);
    // three years: last used 2022 → again from 2026; 2023 → 2027
    expect(at({ leftSmallYear: 2022 })).toEqual([true, true]);
    expect(at({ leftSmallYear: 2023 })).toEqual([true, false]);
  });
  test("Kleinunternehmerpauschalierung: 20 % for services, 45 % else, caps, only for comparison", () => {
    const small = (branchCode: string, turnover: number) => {
      const r = run(ear(2026, { "9040": turnover, "9225": 1000, "9230": 9 }), { ...NO_PLACE, branchCode });
      return r.comparison.at(-1)!;
    };
    expect(small("621", 40_000)).toMatchObject({ key: "small_service", form: "E1a-K", profitCents: 31_000_00, taxProfitCents: 26_350_00 });
    expect(small("471", 40_000)).toMatchObject({ key: "small_standard", profitCents: 21_000_00, taxProfitCents: 17_850_00 });
    expect(small("621", 60_000).profitCents).toBe(48_000_00); // cap 11,000
    expect(small("471", 60_000).profitCents).toBe(34_250_00); // cap 24,750
    const chosen = run(ear(2026, { "9040": 40_000 }), { ...NO_PLACE, profitMethod: "kleinunternehmer" });
    expect(chosen.result.income.every((x) => x.kz === null)).toBe(true);
    expect(chosen.warnings.join()).toContain("E 1a-K");
  });
  test("Kleinunternehmer limits to the cent", () => {
    const e = (currentCents: number, previousCents: number) => method(run(ear(2026, { "9040": 1 }), NO_PLACE, [], { ctx: { smallBusinessTurnover: { currentCents, previousCents } } }), "small_service").eligible;
    expect([e(60_500_00, 55_000_00), e(60_500_01, 0), e(0, 55_000_01)]).toEqual([true, false, false]);
    // the entered turnover of the previous year replaces nesev's
    const entered = (previousTurnoverCents: number, previousCents: number) =>
      method(run(ear(2026, { "9040": 1 }), { ...NO_PLACE, previousTurnoverCents }, [], { ctx: { smallBusinessTurnover: { currentCents: 0, previousCents } } }), "small_service").eligible;
    expect([entered(55_000_01, 10_000_00), entered(55_000_00, 60_000_00)]).toEqual([false, true]);
  });
});

test("Vorsteuerpauschale: 1.8 %, capped per year", () => {
  const at = (p: typeof P25, eur: number) => compareInputVat(p, { turnoverCents: eur * EUR, actualCents: 0, separateCents: 0 }).flatCents / EUR;
  expect([at(P26, 50_000), at(P25, 50_000), at(P25, 400_000), at(P26, 420_001), at(P26, -5)]).toEqual([900, 900, 5760, 7560, 0]);
});

describe("freelance all year, employed for part of it", () => {
  const books = ear(2026, { "9040": 70_000, "9130": 1000, "9225": 12_000, "9230": 5000 });
  const base: TaxYearAnswers = { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, basisRate: "standard", employers: 1, worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: true };
  test("less than 13,539 from the job: the full 1,200, not two twelfths of anything", () => {
    const r = run(books, { ...base, otherJobIncomeCents: 7_500_00 });
    // 70,000 − 18,000 − 1,200 = 50,800 → − 4,950 = 45,850
    expect(kz(r)).toMatchObject({ "9217": 1200, "9221": 4950 });
    expect(r.result.taxProfitCents).toBe(45_850_00);
    expect(r.questions).toEqual([]);
  });
  test("more than that: 300 for the whole year", () => {
    expect(kz(run(books, { ...base, otherJobIncomeCents: 14_000_00 }))).toMatchObject({ "9215": 300 });
  });
  test("employer's office may be used for the freelance work for the last two months: ten months", () => {
    expect(kz(run(books, { ...base, otherBusinessRoom: "part", workplaceMonths: 10, otherJobIncomeCents: 7_500_00 }))).toMatchObject({ "9217": 1000 });
  });
});

describe("Branchenkennzahl", () => {
  test("ÖNACE 2025 only, old codes refused with the ones of their group", () => {
    expect(BRANCH_CODES).toHaveLength(287);
    expect(branchCodeProblem("621")).toBeNull();
    expect(branchCodeProblem("011")).toBeNull();
    const p = branchCodeProblem("620")!;
    for (const c of ["621 Programmierungstätigkeiten", "622 ", "629 ", "ÖNACE 2008"]) expect(p).toContain(c);
    expect(branchCodeProblem("451")).not.toContain("In dieser Gruppe");
    expect(branchCodeProblem("62")).toContain("drei Ziffern");
    expect(BRANCH_CODES.filter((c) => isServiceBranch(c, 2026))).toHaveLength(53); // all codes of the regulation are in the list
    const refused = taxYearPatchSchema.safeParse({ branchCode: "620" });
    expect(refused.error?.issues[0]?.message).toContain("621");
  });
  test("a stored invalid code is readable, asked for again and doesn't pick a rate", () => {
    const a = taxYearDataSchema.parse({ ...NO_PLACE, branchCode: "620" });
    const r = run(ear(2026, { "9040": 1000 }), a);
    expect(r.questions.filter((q) => q.scope !== "e1")).toMatchObject([{ field: "branchCode", scope: "e1a", text: expect.stringContaining("620") }]);
    expect(r.comparison.filter((c) => c.method === "kleinunternehmer")).toHaveLength(2);
  });
});

describe("answers", () => {
  test("nothing answered: usable result, open questions, not complete", () => {
    const r = run(ear(2026, { "9040": 10_000 }), {});
    expect(r).toMatchObject({ complete: false, method: "actual", methodIsDefault: true });
    expect(r.questions.map((q) => `${q.scope}:${q.field}`)).toEqual(["e1a:incomeType", "e1a:branchCode", "e1a:wholeYear", "e1:employers", "e1a:worksAtHome", "compare:basisRate"]);
    expect(r.result.taxProfitCents).toBe(8_500_00);
  });
  test("patch: null clears, omitted stays, unknown keys refused; stored unknown keys survive", () => {
    expect(mergeAnswers({ worksAtHome: true, employers: 1 }, { worksAtHome: null, wholeYear: true })).toEqual({ employers: 1, wholeYear: true } as never);
    expect(taxYearPatchSchema.safeParse({ nope: 1 }).success).toBe(false);
    expect(taxYearPatchSchema.safeParse({ branchCode: "62" }).success).toBe(false);
    expect(taxYearDataSchema.parse({ version: 1, later: 5, employers: 0 })).toEqual({ version: 1, later: 5, employers: 0 });
  });
});

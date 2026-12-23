import { describe, expect, test } from "bun:test";
import { calcTotals } from "../../shared/totals";
import type { VatTreatment } from "../../shared/expenses";
import { formatCents } from "../../shared/money";
import { type FilingFigures, uvaFigures, type YearFigures } from "../../shared/tax-filings";
import { parsePeriod, type VatBasis } from "../../shared/tax-report";
import { createTestDb } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, clients, documentItems, documents, type NewDocument, taxFilings, taxStatusPeriods } from "../db/schema";
import { createAsset, disposeAsset } from "./assets";
import { createExpense } from "./expenses";
import { updateSettings } from "./settings-write";
import { computeUva, uvaValues } from "./tax";
import { createTaxFiling, guardFilings, reopenTaxFiling, taxFilingStatus } from "./tax-filings";
import { setTaxStatus } from "./tax-status-write";
import { uvaXml } from "./tax-xml";
import { taxYearView } from "./tax-years";
import { patchAnswers } from "./tax-answers";
import { validateAnnual } from "./test-annual-xsd";
import { computeU1, u1Csv, u1View, u1Xml, u1XmlErrors, uvaPeriodKeys } from "./u1";
import { yearChecklist } from "./year-checklist";

const TODAY = "2026-12-22";
const FASTNR = { ok: true, fastnr: "123456789" } as const;
const META = { fastnr: "123456789", now: new Date(2026, 1, 3, 9, 5, 7) };

function setup(vatBasis: VatBasis = "accrual", smallBusiness = false) {
  const db = createTestDb();
  updateSettings(db, { taxNumber: "12 345/6789", uid: "ATU12345678", vatPeriod: "quarterly" });
  setTaxStatus(db, { vatBasis, smallBusiness });
  const client = (number: number, name: string, country: string, uid = "") => db.insert(clients).values({ number, name, country, uid }).returning().get();
  const at = client(1, "AT GmbH", "AT");
  const de = client(2, "DE GmbH", "DE", "DE123456789");
  const ch = client(3, "CH AG", "CH");
  let seq = 0;
  /** finalized document; net amounts per rate in cents */
  const doc = (issueDate: string, lines: [net: number, rate?: number][], over: Partial<NewDocument> = {}) => {
    const taxMode = over.taxMode ?? "AT_DOMESTIC";
    const items = lines.map(([net, rate], i) => ({ position: i, quantity: 1000, unitPriceCents: net, taxRateBp: rate ?? 2000 }));
    const t = calcTotals(items, taxMode);
    const row = db
      .insert(documents)
      .values({
        type: "invoice", number: `RE-${++seq}`, clientId: at.id, issueDate, taxMode,
        netCents: t.netCents, taxCents: t.taxCents, grossCents: t.grossCents,
        ...over,
        status: over.paidAt ? "paid" : "final",
      })
      .returning()
      .get();
    db.insert(documentItems).values(items.map((i) => ({ ...i, documentId: row.id }))).run();
    return row;
  };
  const credit = (issueDate: string, lines: [number, number?][], parentId: number | null, over: Partial<NewDocument> = {}) =>
    doc(issueDate, lines, { type: "credit_note", parentId, ...over });
  const expense = (issueDate: string, vatTreatment: VatTreatment, category: string, net: number, rate = 2000, over: object = {}) =>
    createExpense(db, {
      supplierName: "Lieferant",
      supplierCountry: vatTreatment === "reverse_charge" ? "US" : "AT",
      issueDate,
      paidAt: issueDate,
      vatTreatment,
      lines: [{ category, description: "", netCents: net, taxRateBp: rate, taxCents: Math.round((net * rate) / 10_000), deductibleBp: 10_000, ...over }],
    });
  const fileUva = (periodKey: string, euServicesIn021 = false, today = TODAY) =>
    createTaxFiling(
      db,
      {
        kind: "uva", periodKey, filedOn: today, note: "", euServicesIn021,
        expected: uvaFigures(computeUva(db, parsePeriod(periodKey)!, { euServicesIn021 })) as unknown as Record<string, unknown>,
      },
      today,
    );
  const kz = (year: number) => Object.fromEntries(Object.entries(uvaValues({ ...computeU1(db, year) } as never)).map(([k, v]) => [k, v.tax == null ? v.amount : [v.amount, v.tax]]));
  return { db, at, de, ch, doc, credit, expense, fileUva, kz };
}

/** A year of a freelancer (hand-calculated, whole euros). */
function referenceYear(basis: VatBasis) {
  const t = setup(basis);
  t.doc("2025-02-10", [[500_000]], { paidAt: "2025-03-05" });
  t.doc("2025-03-20", [[300_000]], { paidAt: "2025-04-15", clientId: t.de.id, taxMode: "EU_REVERSE_CHARGE" });
  const c = t.doc("2025-05-15", [[200_000]], { paidAt: "2025-06-01" });
  t.doc("2025-09-01", [[100_000]], { paidAt: "2025-09-10", clientId: t.ch.id, taxMode: "THIRD_COUNTRY" });
  t.doc("2025-12-10", [[400_000]], { paidAt: "2026-01-15" });
  t.credit("2025-07-20", [[50_000]], c.id);
  t.expense("2025-02-05", "reverse_charge", "software_abos", 10_000);
  t.expense("2025-04-10", "domestic", "anlagen", 180_000);
  t.expense("2025-06-05", "domestic", "reise", 10_000, 1000);
  t.expense("2025-08-12", "domestic", "hardware_gwg", 40_000);
  t.expense("2025-10-20", "domestic", "bewirtung", 10_000, 1000);
  t.expense("2025-02-28", "none", "svs", 200_000, 0);
  t.expense("2025-11-03", "domestic", "telefon_internet", 5_000, 2000, { businessShareBp: 5000 });
  const old = createAsset(t.db, { name: "Kamera", acquisitionDate: "2024-08-01", inServiceDate: "2024-08-01", costCents: 90_000, usefulLifeYears: 3 } as never);
  disposeAsset(t.db, old.id, { disposalDate: "2025-11-30", disposalKind: "sold", disposalProceedsCents: 20_000, disposalTaxRateBp: 2000, disposalPaidAt: "2025-11-30", disposalDocumentId: null } as never);
  return t;
}

describe("reference year", () => {
  test("Soll: 000 = 10.700, KZ 095 = 1.675", () => {
    const t = referenceYear("accrual");
    // 5.000 + 2.000 − 500 + 4.000 + camera 200; input VAT 360 + 10 + 80 + 10 + 5
    expect(t.kz(2025)).toEqual({ "000": 1_070_000, "022": [1_070_000, 214_000], "057": 2_000, "060": 46_500, "066": 2_000, "095": 167_500 });
    const r = u1View(t.db, 2025, TODAY);
    expect(r).toMatchObject({ required: true, reason: "", dueDate: "2026-06-30", warnings: [] });
    expect(r.info.map((i) => [i.key, i.netCents])).toEqual([["eu_services", 300_000], ["third_country", 100_000], ["unassigned", 0]]);
    // nothing filed: every quarter is missing, the balance is the whole year and preliminary
    expect(r.reconciliation).toMatchObject({ reportedCents: 0, liveCents: 167_500, balanceCents: 167_500, complete: false, missing: ["1. Quartal 2025", "2. Quartal 2025", "3. Quartal 2025", "4. Quartal 2025"] });
  });

  test("Ist: 000 = 6.700, KZ 095 = 875; the December invoice belongs to 2026", () => {
    const t = referenceYear("cash");
    expect(t.kz(2025)).toEqual({ "000": 670_000, "022": [670_000, 134_000], "057": 2_000, "060": 46_500, "066": 2_000, "095": 87_500 });
    expect(t.kz(2026)).toEqual({ "000": 400_000, "022": [400_000, 80_000], "095": 80_000 });
  });

  test("XML: exact blocks in schema order, valid for 2025", async () => {
    const t = referenceYear("accrual");
    const r = computeU1(t.db, 2025);
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([]);
    const xml = u1Xml(r, META);
    expect(xml).toMatchSnapshot();
    expect(xml).toMatch(/^[\x00-\x7f]*$/);
    expect(xml).not.toMatch(/KZ095|KZ021|KAMMERUMLAGE/);
    expect((await validateAnnual(2025, xml)) ?? "ok").toBe("ok");
  });

  test("filed quarters: nothing left to pay, no differences", () => {
    const t = referenceYear("accrual");
    for (const q of [1, 2, 3, 4]) t.fileUva(`2025-Q${q}`);
    const c = u1View(t.db, 2025, TODAY).reconciliation;
    expect(c.periods.map((p) => [p.state, p.reportedCents])).toEqual([["filed", 100_000], ["filed", 3_000], ["filed", -18_000], ["filed", 82_500]]);
    expect(c).toMatchObject({ reportedCents: 167_500, balanceCents: 0, complete: true, missing: [] });
    // Q3 had only the credit note: the UVA says 0 in 000/022 and −100 in 090, the year simply subtracts it
    expect(c.differences.map((d) => [d.kz, d.annualCents, d.reportedCents, d.reasons.length])).toEqual([["000", 1_070_000, 1_120_000, 1], ["022", 1_070_000, 1_120_000, 1], ["090", 0, -10_000, 1]]);
    expect(c.differences[0]!.reasons[0]).toMatchObject({ amountCents: -50_000, text: expect.stringContaining("KZ 090/067") });
  });
});

describe("year vs. quarters", () => {
  test("rounding: the tax comes from the year's base", () => {
    const t = setup();
    // 0,03 € per quarter: 20 % = 0,006 → 0,01 each, 0,04 in four UVAs; the year: 0,12 × 20 % = 0,024 → 0,02
    for (const d of ["2025-01-10", "2025-04-10", "2025-07-10", "2025-10-10"]) t.doc(d, [[3]]);
    for (const q of [1, 2, 3, 4]) t.fileUva(`2025-Q${q}`);
    const r = u1View(t.db, 2025, TODAY);
    expect(t.kz(2025)).toEqual({ "000": 12, "022": [12, 2], "095": 2 });
    expect(r.warnings).toEqual([]);
    expect(r.reconciliation).toMatchObject({ reportedCents: 4, balanceCents: -2 });
    expect(r.reconciliation.differences).toMatchObject([{ kz: "095", reasons: [{ amountCents: -2, text: expect.stringContaining("Rundung") }] }]);
  });

  test("many documents don't trigger the „Belege weisen mehr USt aus“ warning by rounding alone", () => {
    const t = setup();
    for (let i = 0; i < 24; i++) t.doc(`2025-${String((i % 12) + 1).padStart(2, "0")}-05`, [[1_003]]); // 2,006 → 2,01 each: +0,4 ct
    expect(computeU1(t.db, 2025).warnings).toEqual([]); // 0,1 € apart, 24 documents
  });

  test("supplier credit in one quarter: KZ 067 there, plain KZ 060 in the year", () => {
    const t = setup();
    t.expense("2025-02-01", "domestic", "hardware_gwg", 100_000);
    t.expense("2025-05-01", "domestic", "hardware_gwg", -30_000);
    t.fileUva("2025-Q1");
    t.fileUva("2025-Q2");
    expect(t.kz(2025)).toEqual({ "060": 14_000, "095": -14_000 });
    const c = u1View(t.db, 2025, TODAY).reconciliation;
    expect(c.balanceCents).toBe(0);
    expect(c.differences.map((d) => [d.kz, d.differenceCents])).toEqual([["060", -6_000], ["067", -6_000]]);
    // the UVA of that quarter: +60 in 067, i.e. 60 to pay
    expect(uvaValues(computeUva(t.db, parsePeriod("2025-Q2")!))).toEqual({ "067": { amount: 6_000, tax: null }, "095": { amount: 6_000, tax: null } });
  });

  test("a rate that is negative over the year stays signed, the file is valid", async () => {
    const t = setup();
    t.doc("2025-02-01", [[100_000]]);
    const c = t.credit("2025-03-01", [[10_000, 1000]], null);
    const r = computeU1(t.db, 2025);
    expect(t.kz(2025)).toEqual({ "000": 90_000, "022": [100_000, 20_000], "029": [-10_000, -1_000], "095": 19_000 });
    expect(r.warnings).toEqual([expect.stringContaining(`Gutschrift ohne Rechnung in nesev (${c.number})`)]);
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([]);
    const xml = u1Xml(r, META);
    expect(xml).toContain('<KZ029 type="kz">-100.00</KZ029>');
    expect((await validateAnnual(2025, xml)) ?? "ok").toBe("ok");
  });

  test("whole year negative: KZ 000 can't be, so it is corrected in KZ 090", async () => {
    const t = setup();
    t.credit("2025-03-01", [[10_000]], null);
    const r = computeU1(t.db, 2025);
    expect(t.kz(2025)).toEqual({ "090": -2_000, "095": -2_000 });
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([]);
    const xml = u1Xml(r, META);
    expect(xml).toContain('<KZ000 type="kz">0.00</KZ000>');
    expect((await validateAnnual(2025, xml)) ?? "ok").toBe("ok");
  });

  test("credits for last year's acquisitions and reverse-charge services: KZ 090/067, because 071 ≤ 070 and 066 ≤ 057 are checked", async () => {
    const t = setup();
    t.expense("2025-03-01", "ig_acquisition", "hardware_gwg", -10_000);
    t.expense("2025-03-01", "reverse_charge", "software_abos", -20_000, 2000, { businessShareBp: 7000 });
    const r = computeU1(t.db, 2025);
    // 090: −20 −40 (less tax owed); 067: +20 +28 (less Vorsteuer); −60 + 48 = −12
    expect(t.kz(2025)).toEqual({ "067": 4_800, "090": -6_000, "095": -1_200 });
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([]);
    expect((await validateAnnual(2025, u1Xml(r, META))) ?? "ok").toBe("ok");
  });

  test("credit note for last year's turnover: tax in KZ 090 only (U 1a note 35), same result", () => {
    const t = setup();
    const last = t.doc("2024-11-10", [[100_000]]);
    t.doc("2025-02-10", [[300_000]]);
    t.credit("2025-02-20", [[40_000]], last.id);
    t.fileUva("2025-Q1");
    expect(t.kz(2025)).toEqual({ "000": 300_000, "022": [300_000, 60_000], "090": -8_000, "095": 52_000 });
    const c = u1View(t.db, 2025, TODAY).reconciliation;
    expect(c.balanceCents).toBe(0);
    expect(c.differences.map((d) => [d.kz, d.differenceCents])).toEqual([["000", 40_000], ["022", 40_000], ["090", -8_000]]);
    expect(computeU1(t.db, 2025).lines.find((l) => l.kz === "090")!.sources).toHaveLength(1);
  });

  test("Ist: an invoice of last year paid this year is this year's turnover, and so is its credit note", () => {
    const t = setup("cash");
    const paidNow = t.doc("2024-11-10", [[100_000]], { paidAt: "2025-01-10" });
    const paidThen = t.doc("2024-10-10", [[100_000]], { paidAt: "2024-12-10" });
    t.credit("2025-02-20", [[40_000]], paidNow.id);
    t.credit("2025-02-20", [[10_000]], paidThen.id);
    expect(t.kz(2025)).toEqual({ "000": 60_000, "022": [60_000, 12_000], "090": -2_000, "095": 10_000 });
  });

  test("change Ist → Soll and Kleinunternehmer → regular within a year: the sum of the periods", () => {
    const t = setup("cash", true);
    t.db.insert(taxStatusPeriods).values({ validFrom: "2025-07-01", smallBusiness: false, vatBasis: "accrual", note: "" }).run();
    t.doc("2025-02-10", [[200_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2025-02-20" });
    t.doc("2025-06-10", [[100_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2025-08-01" }); // Ist: at payment
    t.doc("2025-09-10", [[500_000]]); // Soll, unpaid
    t.expense("2025-03-01", "domestic", "hardware_gwg", 50_000); // no Vorsteuer
    t.expense("2025-03-02", "reverse_charge", "software_abos", 10_000); // owed, not deductible
    t.expense("2025-08-01", "domestic", "hardware_gwg", 50_000);
    expect(t.kz(2025)).toEqual({ "000": 800_000, "016": 300_000, "022": [500_000, 100_000], "057": 2_000, "060": 10_000, "095": 92_000 });
    const r = u1View(t.db, 2025, TODAY);
    expect(r).toMatchObject({ required: true, smallBusiness: false });
    expect(r.warnings).toEqual([expect.stringContaining("Wechsel zur Sollbesteuerung am 01.07.2025: Die Besteuerungsart darf nur zum Beginn eines Jahres"), expect.stringContaining("KZ 063")]);
    expect(r.reconciliation.liveCents).toBe(92_000);
    expect(r.reconciliation.periods.map((p) => p.state)).toEqual(["open", "not_needed", "open", "open"]);
    // BMF rule of 2025: KZ 016 and 060 exclude each other; not in the 2026 rules
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([expect.stringContaining("KZ 016 (Kleinunternehmer) und KZ 060")]);
    expect(u1XmlErrors({ ...r, year: 2026 }, FASTNR, "2027-02-01")).toEqual([]);
  });
});

describe("Kleinunternehmer all year", () => {
  test("no U1 without tax to pay; with reverse charge one is needed", async () => {
    const t = setup("cash", true);
    t.doc("2025-02-10", [[3_000_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2025-02-20" });
    const none = u1View(t.db, 2025, TODAY);
    expect(none.required).toBe(false);
    expect(none.reason).toContain("§ 21 Abs. 6");
    expect(none.reconciliation).toMatchObject({ complete: true, missing: [], balanceCents: 0 });
    expect(taxYearView(t.db, 2025).figures.sections.u1).toEqual([]);

    t.expense("2025-05-01", "reverse_charge", "software_abos", 10_000);
    const r = u1View(t.db, 2025, TODAY);
    expect(r.required).toBe(true);
    expect(r.reason).toContain("KZ 057");
    expect(t.kz(2025)).toEqual({ "000": 3_000_000, "016": 3_000_000, "057": 2_000, "095": 2_000 });
    expect(r.reconciliation.missing).toEqual(["2. Quartal 2025"]);
    expect(u1XmlErrors(r, FASTNR, TODAY)).toEqual([]);
    expect((await validateAnnual(2025, u1Xml(r, META))) ?? "ok").toBe("ok");
  });

  test("turnover over the limit (tolerance year): needed", () => {
    const t = setup("cash", true);
    t.doc("2025-02-10", [[5_800_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2025-02-20" });
    expect(computeU1(t.db, 2025)).toMatchObject({ required: true, reason: expect.stringContaining("55.000,00") });
  });
});

describe("Kleinunternehmer before 2025", () => {
  test("no claim about the limit of 55.000, which is only valid from 2025", () => {
    const t = setup("cash", true);
    t.doc("2024-02-10", [[3_800_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2024-02-20" }); // over the 35.000 of 2024
    const r = computeU1(t.db, 2024);
    expect(r.required).toBe(true);
    expect(r.reason).toContain("Für 2024 galt eine andere Kleinunternehmergrenze");
    expect(r.reason).toContain("38.000,00");
    expect(r.reason).not.toContain("55.000");
  });
});

describe("comparison with the filed UVAs", () => {
  test("gap, change since the filing and correction are told apart", () => {
    const t = setup();
    t.doc("2025-02-10", [[500_000]]);
    t.doc("2025-05-10", [[200_000]]);
    t.doc("2025-11-10", [[100_000]]);
    const q1 = t.fileUva("2025-Q1");
    t.fileUva("2025-Q3");
    t.fileUva("2025-Q4");
    reopenTaxFiling(t.db, q1.id, "Rechnung vergessen");
    t.expense("2025-03-10", "domestic", "hardware_gwg", 50_000);
    const c = u1View(t.db, 2025, TODAY).reconciliation;
    expect(c.periods).toMatchObject([
      { state: "correcting", reportedCents: 100_000, liveCents: 90_000 },
      { state: "open", reportedCents: null, liveCents: 40_000 },
      { state: "filed", reportedCents: 0 },
      { state: "filed", reportedCents: 20_000 },
    ]);
    expect(c).toMatchObject({ annualCents: 150_000, reportedCents: 120_000, balanceCents: 30_000, complete: false, missing: ["2. Quartal 2025"] });
    expect(c.differences.find((d) => d.kz === "095")!.reasons).toEqual([
      { text: "Kein Eintrag „abgegeben“: 2. Quartal 2025", amountCents: 40_000 },
      { text: "Seit der Abgabe geändert: 1. Quartal 2025", amountCents: -10_000 },
    ]);
    // filed again: the new figures count
    t.fileUva("2025-Q1");
    expect(u1View(t.db, 2025, TODAY).reconciliation).toMatchObject({ reportedCents: 110_000, balanceCents: 40_000 });
  });

  test("UVA with EU services in 000/021: the year has them in neither", () => {
    const t = setup();
    t.doc("2025-02-10", [[500_000]]);
    t.doc("2025-02-11", [[300_000]], { clientId: t.de.id, taxMode: "EU_REVERSE_CHARGE" });
    t.fileUva("2025-Q1", true);
    const c = u1View(t.db, 2025, TODAY).reconciliation;
    expect(c.balanceCents).toBe(0);
    expect(c.differences.map((d) => [d.kz, d.differenceCents, d.reasons[0]!.text.slice(0, 13)])).toEqual([["000", -300_000, "EU-Leistungen"], ["021", -300_000, "EU-Leistungen"]]);
  });

  test("periods: monthly and quarterly, mixed years, a running year, a quarter filed again as months", () => {
    expect(uvaPeriodKeys(2025, "monthly", new Set())).toHaveLength(12);
    expect(uvaPeriodKeys(2025, "monthly", new Set(["2025-Q2"]))).toEqual(["2025-01", "2025-02", "2025-03", "2025-Q2", "2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"]);
    expect(uvaPeriodKeys(2025, "quarterly", new Set(["2025-02"]))).toEqual(["2025-01", "2025-02", "2025-03", "2025-Q2", "2025-Q3", "2025-Q4"]);
    const t = setup();
    expect(u1View(t.db, 2026, TODAY).reconciliation).toMatchObject({ complete: false, periods: [{ state: "open" }, { state: "open" }, { state: "open" }, { state: "running" }] });
    const q = t.fileUva("2025-Q1");
    reopenTaxFiling(t.db, q.id, "monatlich");
    t.fileUva("2025-01");
    expect(u1View(t.db, 2025, TODAY).reconciliation.periods.slice(0, 4).map((p) => [p.key, p.state])).toEqual([["2025-01", "filed"], ["2025-02", "open"], ["2025-03", "open"], ["2025-Q2", "open"]]);
  });
});

describe("XML errors", () => {
  test("Steuernummer, unfinished and unsupported years, unassigned turnover only warns", () => {
    const t = setup();
    t.doc("2026-02-10", [[100_000], [5_000, 0]]);
    const r = computeU1(t.db, 2026);
    expect(r.warnings.join()).toContain("keiner Kennzahl zugeordnet");
    expect(u1XmlErrors(r, FASTNR, "2027-01-02")).toEqual([]);
    expect(u1XmlErrors(r, FASTNR, "2026-12-31")).toEqual([expect.stringContaining("noch nicht abgeschlossen")]);
    expect(u1XmlErrors(r, { ok: false, error: "Keine Steuernummer" }, "2027-01-02")).toEqual(["Keine Steuernummer"]);
    expect(u1XmlErrors(r, { ok: true, fastnr: "012345678" }, "2027-01-02")).toEqual([expect.stringContaining("Finanzamtsnummer")]);
    for (const year of [2024, 2027]) expect(u1XmlErrors(computeU1(t.db, year), FASTNR, "2028-01-02")).toEqual([expect.stringContaining("nur für 2025 und 2026")]);
  });

  test("the BMF sums are checked on their own", () => {
    const t = setup();
    t.doc("2025-02-10", [[100_000]]);
    const base = computeU1(t.db, 2025);
    const withKz = (values: Record<string, number>) => ({ ...base, lines: base.lines.map((l) => (l.kz in values ? { ...l, amountCents: values[l.kz]! } : l)) });
    const errors = (values: Record<string, number>) => u1XmlErrors(withKz(values), FASTNR, TODAY).join("\n");
    expect(errors({})).toBe("");
    expect(errors({ "000": -1, "022": -1 })).toContain("KZ 000 ist negativ");
    expect(errors({ "016": 200_000 })).toContain("größer als KZ 000");
    expect(errors({ "022": 1 })).toContain("≠ KZ 000");
    expect(errors({ "065": 1 })).toContain("ohne innergemeinschaftliche Erwerbe");
    expect(errors({ "070": 5, "071": 6 })).toContain("KZ 071 ist größer");
    expect(errors({ "070": 5 })).toContain("≠ KZ 070");
    expect(errors({ "066": 1 })).toContain("ohne Steuerschuld");
    expect(errors({ "057": 1, "066": 2 })).toContain("größer als die Steuerschuld");
    for (const vst of [1, 2]) expect(errors({ "057": vst - 1, "066": vst })).toContain("Vergleiche beide Anteile");
  });
});

describe("change between Soll and Ist (§ 17 Abs 4 UStG)", () => {
  const uva = (t: ReturnType<typeof setup>, key: string) => computeUva(t.db, parsePeriod(key)!).warnings.join("\n");

  test("Ist → Soll: open invoices are named in the first UVA and the U 1, and again where they are taxed late", () => {
    const t = setup("cash");
    setTaxStatus(t.db, { vatBasis: "accrual" }, "2026-01-01");
    t.doc("2025-11-10", [[100_000]], { paidAt: "2025-12-01" }); // paid before
    const inTime = t.doc("2025-11-20", [[100_000]], { paidAt: "2026-02-01" });
    const late = t.doc("2025-12-10", [[200_000]], { paidAt: "2026-05-05" });
    const never = t.doc("2025-12-11", [[300_000]]);
    t.credit("2026-01-10", [[100_000]], never.id);
    t.doc("2025-12-12", [[500_000]], { taxMode: "EU_REVERSE_CHARGE", clientId: t.de.id });
    t.doc("2026-01-15", [[400_000]]); // Soll

    expect(uva(t, "2025-Q4")).toBe("");
    const q1 = uva(t, "2026-Q1");
    expect(q1).toContain("Wechsel von Ist- auf Sollbesteuerung am 01.01.2026");
    expect(q1).toContain(`${late.number} (${formatCents(240_000)}), ${never.number} (${formatCents(240_000)}), offen inkl. USt`);
    expect(q1).not.toContain(`${inTime.number} (`); // paid in the first period: right either way
    expect(q1).not.toContain("nur zum Beginn eines Jahres");
    expect(uva(t, "2026-Q2")).toContain(`erst mit der Zahlung enthalten: ${late.number} (${formatCents(240_000)})`);
    expect(uva(t, "2026-Q3")).toBe("");
    // over the year only the invoice that is still unpaid is missing
    const year = computeU1(t.db, 2026).warnings;
    expect(year).toEqual([expect.stringContaining(`: ${never.number} (${formatCents(240_000)}), offen`)]);
    expect(computeU1(t.db, 2025).warnings).toEqual([]);
  });

  test("a sale without an invoice, and more invoices than are listed", () => {
    const t = setup("cash");
    setTaxStatus(t.db, { vatBasis: "accrual" }, "2026-01-01");
    const a = createAsset(t.db, { name: "Kamera", acquisitionDate: "2024-08-01", inServiceDate: "2024-08-01", costCents: 90_000, usefulLifeYears: 3 } as never);
    disposeAsset(t.db, a.id, { disposalDate: "2025-11-30", disposalKind: "sold", disposalProceedsCents: 20_000, disposalTaxRateBp: 2000, disposalPaidAt: "2026-04-30", disposalDocumentId: null } as never);
    for (let i = 0; i < 6; i++) t.doc("2025-12-10", [[10_000]]);
    expect(uva(t, "2026-Q1")).toContain("und 2 weitere, offen");
    expect(uva(t, "2026-Q2")).toContain(`Anlagenverkauf AV-0001 (${formatCents(24_000)})`);
  });

  test("Soll → Ist: nothing is missing or counted twice; a change during the year is pointed out", () => {
    const t = setup("accrual");
    setTaxStatus(t.db, { vatBasis: "cash" }, "2026-01-01");
    t.doc("2025-12-10", [[200_000]], { paidAt: "2026-05-05" });
    expect(t.kz(2025)["095"]).toBe(40_000);
    expect(t.kz(2026)).toEqual({});
    for (const key of ["2025-Q4", "2026-Q1", "2026-Q2"]) expect(uva(t, key)).toBe("");

    const m = setup("accrual");
    setTaxStatus(m.db, { vatBasis: "cash" }, "2026-04-01");
    expect(uva(m, "2026-Q1")).toBe("");
    for (const text of [uva(m, "2026-Q2"), computeU1(m.db, 2026).warnings.join()]) expect(text).toContain("Wechsel zur Istbesteuerung am 01.04.2026: Die Besteuerungsart darf nur zum Beginn eines Jahres");
  });
});

describe("U 1 and checklist agree about the UVA periods", () => {
  const states = (t: ReturnType<typeof setup>, today = TODAY) => {
    const items = yearChecklist(t.db, 2025, { today }).items.filter((i) => i.key.startsWith("uva"));
    return {
      u1: u1View(t.db, 2025, today).reconciliation.periods.map((p) => p.state),
      list: Object.fromEntries(items.map((i) => [i.key, [i.state, ...i.links.map((l) => l.label.slice(0, 1))]])),
    };
  };

  test("Kleinunternehmer who owes tax for a service from abroad", () => {
    const t = setup("cash", true);
    t.doc("2025-02-10", [[1_000_000, 0]], { taxMode: "SMALL_BUSINESS", paidAt: "2025-02-20" });
    expect(states(t)).toEqual({ u1: ["not_needed", "not_needed", "not_needed", "not_needed"], list: {} });
    t.expense("2025-05-01", "reverse_charge", "software_abos", 50_000);
    expect(states(t)).toEqual({ u1: ["not_needed", "open", "not_needed", "not_needed"], list: { uva: ["todo", "2"] } });
    expect(computeUva(t.db, parsePeriod("2025-Q2")!)).toMatchObject({ smallBusiness: true, required: true });
    t.fileUva("2025-Q2");
    expect(states(t).list).toEqual({ uva: ["ok"] });
  });

  test("Kleinunternehmer since April: older VAT invoices paid now, also if the result is 0", () => {
    const t = setup("cash");
    setTaxStatus(t.db, { smallBusiness: true }, "2025-04-01");
    t.doc("2025-03-10", [[100_000]], { paidAt: "2025-05-05" });
    // Q3: 100 owed for a service from abroad, 100 Vorsteuer of an invoice from March
    t.expense("2025-08-01", "reverse_charge", "software_abos", 50_000);
    t.expense("2025-03-01", "domestic", "hardware_gwg", 50_000, 2000);
    t.db.$client.exec("update expenses set paid_at = '2025-08-10' where issue_date = '2025-03-01'");
    expect(computeUva(t.db, parsePeriod("2025-Q3")!)).toMatchObject({ resultCents: 0, required: true });
    expect(states(t)).toEqual({ u1: ["open", "open", "open", "not_needed"], list: { uva: ["todo", "2", "3"], "uva-empty": ["info", "1"] } });
  });

  test("an empty quarter is a hint, not „all filed“; outside the business it isn't needed", () => {
    const t = setup();
    t.doc("2025-08-10", [[500_000]]);
    for (const q of [3, 4]) t.fileUva(`2025-Q${q}`);
    expect(states(t)).toEqual({ u1: ["open", "open", "filed", "filed"], list: { "uva-empty": ["info", "1", "2"] } });
    patchAnswers(t.db, 2025, { wholeYear: false, businessFrom: "2025-05-15" });
    expect(states(t)).toEqual({ u1: ["not_needed", "open", "filed", "filed"], list: { "uva-empty": ["info", "2"] } });
    patchAnswers(t.db, 2025, { businessFrom: "2025-07-01" });
    expect(states(t)).toEqual({ u1: ["not_needed", "not_needed", "filed", "filed"], list: { uva: ["ok"] } });
    // but tax from before the start is still reported
    t.expense("2025-06-20", "domestic", "hardware_gwg", 50_000);
    expect(states(t)).toEqual({ u1: ["not_needed", "open", "filed", "filed"], list: { uva: ["todo", "2"] } });
  });

  test("a UVA in correction stays open", () => {
    const t = setup();
    t.doc("2025-02-10", [[500_000]]);
    const filed = [1, 2, 3, 4].map((q) => t.fileUva(`2025-Q${q}`));
    expect(states(t).list).toEqual({ uva: ["ok"] });
    reopenTaxFiling(t.db, filed[1]!.id, "x");
    expect(states(t)).toEqual({ u1: ["filed", "correcting", "filed", "filed"], list: { uva: ["todo", "2"] } });
  });
});

test("a payment after the year never changes that year's Kennzahlen (credit note of an earlier year)", () => {
  const t = setup("cash");
  const account = t.db.insert(bankAccounts).values({ name: "Giro" }).returning().get().id;
  const inv = t.doc("2024-03-01", [[100_000]]);
  const pay = (bookingDate: string, amountCents: number) =>
    guardFilings(t.db, (tx) => {
      const b = tx.insert(bankTransactions).values({ accountId: account, bookingDate, amountCents, importHash: bookingDate }).returning().get();
      tx.insert(bankMatches).values({ transactionId: b.id, documentId: inv.id, amountCents }).run();
    });
  pay("2024-04-01", 60_000);
  t.credit("2025-02-01", [[75_000]], inv.id); // 900 of 1.200: 600 weren't paid yet, 300 are due back
  t.doc("2025-03-01", [[500_000]], { paidAt: "2025-03-05" });
  const before = { "000": 500_000, "022": [500_000, 100_000], "090": -5_000, "095": 95_000 };
  expect(t.kz(2025)).toEqual(before);
  createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: TODAY, note: "", euServicesIn021: false, expected: taxYearView(t.db, 2025).figures as unknown as Record<string, unknown> }, TODAY);
  // the client ignores the credit note and pays the rest in 2026
  expect(() => pay("2026-01-05", 60_000)).not.toThrow();
  expect(t.kz(2025)).toEqual(before);
  expect(t.kz(2026)).toEqual({}); // the payment and what is due back for it
});

test("differences: a Kennzahl whose reasons cancel out isn't listed", () => {
  const t = setup();
  const last = t.doc("2024-11-10", [[100_000]]);
  t.credit("2025-02-20", [[40_000]], last.id); // alone in Q1: KZ 090 in the UVA as well as in the U 1
  t.doc("2025-05-10", [[300_000]]);
  for (const q of [1, 2, 3, 4]) t.fileUva(`2025-Q${q}`);
  expect(u1View(t.db, 2025, TODAY).reconciliation).toMatchObject({ complete: true, balanceCents: 0, differences: [] });
});

test("an incomplete asset sale blocks the file in the year it counts in", () => {
  const t = setup("cash");
  const a = createAsset(t.db, { name: "Kamera", acquisitionDate: "2023-08-01", inServiceDate: "2023-08-01", costCents: 90_000, usefulLifeYears: 3 } as never);
  disposeAsset(t.db, a.id, { disposalDate: "2025-11-30", disposalKind: "sold", disposalProceedsCents: 20_000, disposalTaxRateBp: 2000, disposalPaidAt: "2025-11-30", disposalDocumentId: null } as never);
  const errors = (year: number) => u1XmlErrors(computeU1(t.db, year), FASTNR, "2027-01-02");
  expect(errors(2025)).toEqual([]);
  t.db.$client.exec("update fixed_assets set disposal_tax_rate_bp = null, disposal_paid_at = null");
  expect(errors(2025)).toEqual([expect.stringContaining("Anlagenverkauf AV-0001 Kamera ist unvollständig")]);
  expect(errors(2026)).toEqual([]);
  // paid in the next year (Ist): that U 1 is affected
  t.db.$client.exec("update fixed_assets set disposal_paid_at = '2026-01-10'");
  expect([errors(2025).length, errors(2026).length]).toEqual([0, 1]);
});

describe("filing the year", () => {
  test("freezes the U1 and locks it; a filing from before the U1 existed is left alone", () => {
    const t = referenceYear("accrual");
    const expected = taxYearView(t.db, 2025).figures;
    expect(expected.sections.u1!.map((e) => [e.key, e.amountCents])).toEqual([["000", 1_070_000], ["022", 1_070_000], ["057", 2_000], ["060", 46_500], ["066", 2_000], ["095", 167_500]]);
    const file = (figures: FilingFigures) =>
      createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: TODAY, note: "", euServicesIn021: false, expected: figures as unknown as Record<string, unknown> }, TODAY);
    const f = file(expected);
    // Soll: an unpaid invoice changes nothing in the EAR, but the U1
    const add = () => guardFilings(t.db, (tx) => void tx.insert(documents).values({ type: "invoice", status: "final", number: "RE-X", clientId: t.at.id, issueDate: "2025-12-20", taxMode: "AT_DOMESTIC", netCents: 1000, taxCents: 200, grossCents: 1200 }).returning().all().map((d) => tx.insert(documentItems).values({ documentId: d.id, position: 0, quantity: 1000, unitPriceCents: 1000, taxRateBp: 2000 }).run()));
    expect(add).toThrow("Jahreserklärung 2025");

    const { u1: _u1, ...old } = expected.sections;
    t.db.update(taxFilings).set({ figures: { ...expected, sections: old } as YearFigures as unknown as Record<string, unknown> }).run();
    expect(taxFilingStatus(t.db, "year", "2025", TODAY)).toMatchObject({ state: "filed", changedCount: 0 });
    expect(add).not.toThrow();
    expect(f.id).toBeGreaterThan(0);
  });
});

test("CSV: Kennzahlen, comparison, documents", () => {
  const t = referenceYear("accrual");
  t.fileUva("2025-Q1");
  const csv = u1Csv(u1View(t.db, 2025, TODAY));
  for (const line of ["022;20 % Normalsteuersatz;10700,00;2140,00", "095;Zahllast (+) / Gutschrift (−);1675,00;", "1. Quartal 2025;abgegeben (22.12.2026);1000,00;1000,00", "2. Quartal 2025;nicht abgegeben;;30,00", "Restschuld;U 1 abzüglich gemeldeter UVAs (vorläufig);675,00;"]) {
    expect(csv).toContain(line);
  }
});

/** KZ 095 as FinanzOnline computes it: the form's own signs and rates, from nothing but the file. */
function payableOf(xml: string): number {
  const v = (kz: string) => Math.round(Number(xml.match(new RegExp(`<KZ${kz} [^>]*>([^<]*)<`))?.[1] ?? 0) * 100);
  const tax = (kz: string, percent: number) => Math.sign(v(kz)) * Math.round((Math.abs(v(kz)) * percent) / 100);
  const owed = tax("022", 20) + tax("029", 10) + tax("006", 13) + tax("037", 19) + v("056") + v("057") + tax("072", 20) + tax("073", 10) + tax("008", 13) + tax("088", 19);
  return owed - v("060") - v("061") - v("065") - v("066") + v("067") + v("090");
}

test("random years: valid against both schemas, no BMF error, every difference explained, year = sum of the periods", async () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const files: Record<number, string[]> = { 2025: [], 2026: [] };
  let differences = 0;
  let corrected = 0;
  for (let run = 0; run < 120; run++) {
    const year = run % 2 ? 2026 : 2025;
    const t = setup(rnd(2) ? "cash" : "accrual", rnd(5) === 0);
    const day = (y = year) => `${y}-${String(rnd(12) + 1).padStart(2, "0")}-${String(rnd(28) + 1).padStart(2, "0")}`;
    const small = computeU1(t.db, year).smallBusiness;
    for (let i = rnd(9); i > 0; i--) {
      const mode = small ? "SMALL_BUSINESS" : (["AT_DOMESTIC", "AT_DOMESTIC", "AT_DOMESTIC", "EU_REVERSE_CHARGE", "THIRD_COUNTRY"] as const)[rnd(5)]!;
      const rate = () => (mode === "AT_DOMESTIC" ? [2000, 1000, 1300, 2000][rnd(4)]! : 0);
      const issued = day(rnd(4) ? year : year - 1);
      const lines: [number, number][] = [[rnd(900_000) + 1, rate()], [rnd(90_000) + 1, rate()]];
      const inv = t.doc(issued, lines, { taxMode: mode, clientId: mode === "EU_REVERSE_CHARGE" ? t.de.id : t.at.id, paidAt: rnd(3) ? (issued > day() ? issued : `${year}-12-15`) : null });
      if (rnd(3) === 0) t.credit(`${year}-12-${10 + rnd(20)}`, rnd(2) ? lines : [[rnd(lines[0]![0]) + 1, lines[0]![1]]], rnd(4) ? inv.id : null, { taxMode: mode, clientId: inv.clientId });
    }
    for (let i = rnd(9); i > 0; i--) {
      const kind = (["domestic", "domestic", "reverse_charge", "ig_acquisition", "import"] as const)[rnd(5)]!;
      t.expense(day(), kind, "hardware_gwg", (rnd(80_000) + 1) * (rnd(6) ? 1 : -1), [2000, 1000, kind === "ig_acquisition" ? 0 : 1300][rnd(3)]!);
    }
    for (const q of [1, 2, 3, 4]) {
      const uva = computeUva(t.db, parsePeriod(`${year}-Q${q}`)!);
      corrected += uva.lines.find((l) => l.kz === "067")!.amountCents ? 1 : 0;
      expect({ run, q, payable: payableOf(uvaXml(uva, META)) }).toEqual({ run, q, payable: uva.resultCents });
      expect(uva.vatCents - uva.inputVatCents).toBe(uva.resultCents);
    }
    for (const q of [1, 2, 3, 4]) if (rnd(3)) t.fileUva(`${year}-Q${q}`, rnd(4) === 0, "2027-02-01");
    const r = u1View(t.db, year, "2027-02-01");
    const c = r.reconciliation;
    expect(Math.abs(c.liveCents - r.resultCents)).toBeLessThanOrEqual(20); // rounding only
    for (const d of c.differences) {
      expect(d.reasons.reduce((s, x) => s + x.amountCents, 0)).toBe(d.differenceCents);
      for (const x of d.reasons) if (x.text.startsWith("Rundung")) expect({ run, kz: d.kz, small: Math.abs(x.amountCents) <= 20 }).toEqual({ run, kz: d.kz, small: true });
      differences++;
    }
    const errors = u1XmlErrors(r, FASTNR, "2027-02-01");
    expect({ run, errors }).toEqual({ run, errors: [] });
    const xml = u1Xml(r, META);
    expect({ run, payable: payableOf(xml) }).toEqual({ run, payable: r.resultCents });
    files[year]!.push(xml);
  }
  expect(differences).toBeGreaterThan(100);
  expect(corrected).toBeGreaterThan(20);
  for (const year of [2025, 2026]) expect((await validateAnnual(year, files[year]!)) ?? "ok").toBe("ok");
}, 60_000);

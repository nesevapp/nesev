import { describe, expect, test } from "bun:test";
import { bmfE1aResult, E1_GATES, E1A_XML_BLOCKS, type E1Report } from "../../shared/e1";
import { E1A_LABELS } from "../../shared/e1a";
import type { TaxYearPatch } from "../../shared/schemas/tax-year";
import { createTestDb } from "../db/client";
import { clients, fixedAssets } from "../db/schema";
import { createAsset, disposeAsset } from "./assets";
import { changeStatus, createDocument, finalizeDocument } from "./documents";
import { computeE1, e1FileWarnings, e1Xml, e1XmlErrors } from "./e1";
import { createExpense } from "./expenses";
import { updateSettings } from "./settings-write";
import { createTaxFiling, taxFilingStatus } from "./tax-filings";
import { setTaxStatus } from "./tax-status-write";
import { taxYearView } from "./tax-years";
import { patchAnswers } from "./tax-answers";
import { validateAnnual } from "./test-annual-xsd";
import { seedSeller } from "./test-seller";
import { yearChecklist } from "./year-checklist";

const TODAY = "2027-06-01";
const FASTNR = { ok: true, fastnr: "123456789" } as const;
const META = { fastnr: "123456789", now: new Date(2027, 5, 1, 9, 5, 7) };
const BASE: TaxYearPatch = { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: false, basisRate: "standard", previousTurnoverCents: 0 };
/** the simple case confirmed: „Nein“ to every question */
const SIMPLE: TaxYearPatch = Object.fromEntries(E1_GATES.map((g) => [g.field, false]));

function setup(smallBusiness = false) {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis: "cash", smallBusiness });
  const client = db.insert(clients).values({ number: 1, name: "AT GmbH", country: "AT", uid: "ATU87654321" }).returning().get().id;
  const income = (netCents: number, date: string, paidAt: string | null = date) => {
    const d = createDocument(db, { type: "invoice", clientId: client, issueDate: date, items: [{ title: "Leistung", description: "", quantity: 1000, unit: "Std.", unitPriceCents: netCents, taxRateBp: smallBusiness ? 0 : 2000, discountBp: 0 }] });
    finalizeDocument(db, d.id);
    if (paidAt) changeStatus(db, d.id, { action: "paid", paidAt });
  };
  const cost = (category: string, netCents: number, date: string, taxRateBp = 2000) =>
    createExpense(db, {
      supplierName: "Lieferant",
      issueDate: date,
      paidAt: date,
      lines: [{ category, description: "", netCents, taxRateBp, taxCents: Math.round((netCents * taxRateBp) / 10_000), deductibleBp: 10000 }],
    });
  const answer = (year: number, patch: TaxYearPatch) => patchAnswers(db, year, patch);
  const e1 = (year = 2025): E1Report => {
    const r = computeE1(db, year, TODAY);
    if (!r.supported) throw new Error(r.reason);
    return r;
  };
  const errors = (year = 2025) => e1XmlErrors(e1(year), FASTNR, TODAY);
  const xml = (year = 2025) => {
    expect(errors(year)).toEqual([]);
    return e1Xml(e1(year), META);
  };
  const warnings = (year = 2025) => e1FileWarnings(computeE1(db, year, TODAY));
  return { db, income, cost, answer, e1, errors, xml, warnings };
}

const valid = async (year: number, xml: string | string[]) => expect((await validateAnnual(year, xml)) ?? "ok").toBe("ok");
/** value of the only element with this tag; null = not there */
const el = (xml: string, tag: string): unknown => {
  const all = [...xml.matchAll(new RegExp(`<${tag}(?: type="\\w+")?>([^<]*)</${tag}>`, "g"))];
  expect(all.length).toBeLessThanOrEqual(1);
  return all[0]?.[1] ?? null;
};

describe("E 1 file", () => {
  test("2025, only the business (§ 22): the whole file", async () => {
    const t = setup();
    t.income(1_000_000, "2025-03-05");
    t.cost("software_abos", 100_000, "2025-04-01");
    t.cost("reise", 50_000, "2025-05-01");
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    // 10,000 − 1,500 = 8,500; − 15 % (1,275)
    expect(t.e1()).toMatchObject({ profit: { kz: "320", amountCents: 722_500 }, employers: 0, errors: [], warnings: [], dueDate: "2026-06-30" });
    const xml = t.xml();
    expect(xml).toMatchInlineSnapshot(`
      "<?xml version="1.0" encoding="iso-8859-1"?>
      <ERKLAERUNGS_UEBERMITTLUNG>
      	<INFO_DATEN>
      		<ART_IDENTIFIKATIONSBEGRIFF>FASTNR</ART_IDENTIFIKATIONSBEGRIFF>
      		<IDENTIFIKATIONSBEGRIFF>123456789</IDENTIFIKATIONSBEGRIFF>
      		<PAKET_NR>1</PAKET_NR>
      		<DATUM_ERSTELLUNG type="datum">2027-06-01</DATUM_ERSTELLUNG>
      		<UHRZEIT_ERSTELLUNG type="uhrzeit">09:05:07</UHRZEIT_ERSTELLUNG>
      		<ANZAHL_ERKLAERUNGEN>1</ANZAHL_ERKLAERUNGEN>
      	</INFO_DATEN>
      	<JAHRESERKLAERUNG art="JAHR_ERKL">
      		<ERKLAERUNG art="E1">
      			<SATZNR>1</SATZNR>
      			<ALLGEMEINE_DATEN>
      				<ANBRINGEN>E1</ANBRINGEN>
      				<ZR>2025</ZR>
      				<FASTNR>123456789</FASTNR>
      				<KUNDENINFO>nesev E1 2025</KUNDENINFO>
      			</ALLGEMEINE_DATEN>
      			<BETRIEBLICHE_EINKUNFTSARTEN>
      				<EINKUENFTE_SELBST_ARBEIT>
      					<EINZELUNTERNEHMER>
      						<ALLGEMEIN>
      							<ADR_BETR>Musterstraße 1</ADR_BETR>
      							<PLZ_BETR>1010</PLZ_BETR>
      							<ORT_BETR>Wien</ORT_BETR>
      							<STAAT_BETR>A</STAAT_BETR>
      							<BRKZ>621</BRKZ>
      							<GWA43>J</GWA43>
      							<WJ_A type="datum">2025-01-01</WJ_A>
      							<WJ_E type="datum">2025-12-31</WJ_E>
      							<GWAUSTN>J</GWAUSTN>
      						</ALLGEMEIN>
      						<ERTRAEGE_EINNAHMEN>
      							<KZ9040 type="kz">10000.00</KZ9040>
      							<KZ9050 type="kz">0.00</KZ9050>
      						</ERTRAEGE_EINNAHMEN>
      						<AUFWENDUNGEN_AUSGABEN>
      							<KZ9160 type="kz">500.00</KZ9160>
      							<KZ9230 type="kz">1000.00</KZ9230>
      						</AUFWENDUNGEN_AUSGABEN>
      						<GEWINN_VERLUST>
      							<KZ9221 type="kz">1275.00</KZ9221>
      						</GEWINN_VERLUST>
      					</EINZELUNTERNEHMER>
      					<EINKUNFTSVERTEILUNG>
      						<KZ320 type="kz">7225.00</KZ320>
      					</EINKUNFTSVERTEILUNG>
      				</EINKUENFTE_SELBST_ARBEIT>
      			</BETRIEBLICHE_EINKUNFTSARTEN>
      			<AUSSERBETRIEBLICHE_EINKUNFTSARTEN>
      				<EINKUENFTE_NICHTSELBST_ARBEIT>
      					<LOHNSTEUERPFLICHTIGE>
      						<ANZBEZ>0</ANZBEZ>
      					</LOHNSTEUERPFLICHTIGE>
      				</EINKUENFTE_NICHTSELBST_ARBEIT>
      			</AUSSERBETRIEBLICHE_EINKUNFTSARTEN>
      		</ERKLAERUNG>
      	</JAHRESERKLAERUNG>
      </ERKLAERUNGS_UEBERMITTLUNG>
      "
    `);
    await valid(2025, xml);
  });

  test("2026, business and one employer; § 23 goes into KZ 330", async () => {
    const t = setup();
    t.income(2_000_000, "2026-03-05");
    t.cost("software_abos", 200_000, "2026-04-01");
    t.answer(2026, { ...BASE, ...SIMPLE, incomeType: "gewerbe", employers: 1 });
    // 18,000 − 15 %
    const r = t.e1(2026);
    expect(r.profit).toMatchObject({ kz: "330", amountCents: 1_530_000 });
    const xml = t.xml(2026);
    expect([el(xml, "KZ330"), el(xml, "KZ320"), el(xml, "ANZBEZ"), el(xml, "ZR")]).toEqual(["15300.00", null, "1", "2026"]);
    expect(xml).toContain("<EINKUENFTE_GEWERBEBETRIEB>");
    expect(xml).not.toContain("SELBST_ARBEIT>\n\t\t\t\t\t<EINZELUNTERNEHMER>");
    await valid(2026, xml);
  });

  test("loss: with a minus, no Gewinnfreibetrag; nothing at all: 0 is sent", async () => {
    const t = setup();
    t.income(100_000, "2025-03-05");
    t.cost("software_abos", 350_000, "2025-04-01");
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 1 });
    const loss = t.xml();
    expect([el(loss, "KZ320"), el(loss, "KZ9230"), el(loss, "KZ9221")]).toEqual(["-2500.00", "3500.00", null]);
    const empty = setup();
    empty.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    const zero = empty.xml();
    expect([el(zero, "KZ320"), el(zero, "KZ9040"), el(zero, "KZ9050"), el(zero, "KZ9230")]).toEqual(["0.00", "0.00", "0.00", null]);
    await valid(2025, [loss, zero]);
  });

  test("Basispauschalierung: GWA171, KZ 9259, § 109a income; Steuerberatung is only a hint", async () => {
    const t = setup();
    t.income(1_050_000, "2025-03-05");
    t.cost("beratung", 60_000, "2025-04-01");
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0, profitMethod: "basis", noticeIncomeCents: 50_000, taxAdviceCents: 60_000 });
    // 13.5 % of 10,500 = 1,417.50; 9,082.50 − 15 % (1,362.375, rounded down)
    const xml = t.xml();
    expect([el(xml, "GWA43"), el(xml, "GWA171"), el(xml, "KZ9040"), el(xml, "KZ9050"), el(xml, "KZ9259"), el(xml, "KZ9221"), el(xml, "KZ320")]).toEqual([null, "J", "10000.00", "500.00", "1417.50", "1362.37", "7720.13"]);
    expect(t.e1().warnings).toEqual([expect.stringContaining("KZ 460")]);
    t.answer(2025, { taxAdviceCents: 0 });
    expect(t.e1().warnings).toEqual([]);
    await valid(2025, xml);
  });

  test("Kleinunternehmer: USt-Bruttosystem, gross costs; the Kleinunternehmerpauschalierung has no file", async () => {
    const t = setup(true);
    t.income(500_000, "2025-03-05");
    t.cost("software_abos", 100_000, "2025-04-01");
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    const xml = t.xml();
    // 5,000 − 1,200 = 3,800 − 15 %
    expect([el(xml, "GWAUSTB"), el(xml, "GWAUSTN"), el(xml, "KZ9230"), el(xml, "KZ320")]).toEqual(["J", null, "1200.00", "3230.00"]);
    await valid(2025, xml);
    t.answer(2025, { profitMethod: "kleinunternehmer" });
    expect(computeE1(t.db, 2025, TODAY)).toMatchObject({ supported: false, reason: expect.stringContaining("E 1a-K") });
  });

  test("allowances: waiver, Investitionsfreibetrag, investment-based Gewinnfreibetrag, disposals taxed again", async () => {
    const t = setup();
    t.income(9_000_000, "2026-03-05");
    const asset = (name: string, acquisitionDate: string, allowance: string, usefulLifeYears = 5) =>
      createAsset(t.db, { name, acquisitionDate, inServiceDate: acquisitionDate, costCents: 200_000, usefulLifeYears, allowance } as never).id;
    asset("Server", "2026-04-01", "ifb");
    asset("Laptop", "2026-02-01", "gfb");
    const old = asset("Kamera", "2025-02-01", "ifb");
    disposeAsset(t.db, old, { disposalDate: "2026-06-30", disposalKind: "scrapped" } as never);
    t.answer(2026, { ...BASE, ...SIMPLE, employers: 2, ordinaryDisposalAssetIds: [old], mixedBusiness: true });
    const xml = t.xml(2026);
    expect(Number(el(xml, "KZ9227"))).toBe(2000);
    expect(Number(el(xml, "KZ9337"))).toBe(200);
    expect(Number(el(xml, "KZ9276") ?? el(xml, "KZ9344"))).toBeLessThan(0);
    expect(el(xml, "MIBETR")).toBe("J");
    t.answer(2026, { waiveBasicAllowance: true });
    const waived = t.xml(2026);
    expect([el(waived, "GRUNDFB"), el(waived, "KZ9221")]).toEqual(["J", null]);
    await valid(2026, [xml, waived]);
  });

  test("address: umlauts and & are fine, what the schema refuses blocks the file", async () => {
    const t = setup();
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    updateSettings(t.db, { street: "Größlgasse 3/2", city: "St. Pölten & Umgebung" });
    const xml = t.xml();
    expect(el(xml, "ORT_BETR")).toBe("St. Pölten &amp; Umgebung");
    await valid(2025, xml);
    const refused = (patch: Parameters<typeof updateSettings>[1], text: string) => {
      updateSettings(t.db, { street: "Weg 1", zip: "1010", city: "Wien", country: "AT", ...patch });
      expect(t.errors()).toEqual([expect.stringContaining(text)]);
    };
    refused({ street: "x".repeat(38) }, "höchstens 37 Zeichen");
    refused({ street: "Weg 1 – Hof" }, "höchstens 37 Zeichen");
    refused({ city: "x".repeat(41) }, "höchstens 40 Zeichen");
    refused({ city: "Łódź" }, "nicht möglich");
    refused({ street: "" }, "fehlen");
    refused({ country: "DE" }, "nicht in Österreich");
  });

  test("year not over, unknown year, wrong tax number", () => {
    const t = setup();
    t.answer(2026, { ...BASE, ...SIMPLE, employers: 0 });
    expect(e1XmlErrors(t.e1(2026), FASTNR, "2026-12-31")).toEqual([expect.stringContaining("noch nicht abgeschlossen")]);
    expect(e1XmlErrors(t.e1(2026), { ok: false, error: "Steuernummer fehlt." }, TODAY)).toEqual(["Steuernummer fehlt."]);
    expect(computeE1(t.db, 2024, TODAY).supported).toBe(false);
  });
});

describe("whole years by hand", () => {
  const HOME: TaxYearPatch = { worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no" };
  const values = (xml: string, ...tags: string[]) => Object.fromEntries(tags.map((t) => [t, el(xml, t)]));

  test("2026: § 22, taxed on payments, employed later in the year", async () => {
    const t = setup();
    t.income(1_800_000, "2025-12-20", "2026-01-08"); // paid in 2026: counts
    t.income(4_200_000, "2026-05-05");
    t.income(500_000, "2026-12-15", null); // unpaid: doesn't
    t.cost("software_abos", 120_000, "2026-02-01");
    t.cost("svs", 900_000, "2026-05-15", 0);
    t.cost("bewirtung", 10_000, "2026-06-01");
    createAsset(t.db, { name: "Laptop", acquisitionDate: "2026-02-01", inServiceDate: "2026-02-01", costCents: 240_000, usefulLifeYears: 4, allowance: "ifb" } as never);
    // the job pays less than the limit of 13,539: the big Arbeitsplatzpauschale
    t.answer(2026, { ...BASE, ...SIMPLE, ...HOME, otherJobWorkplace: true, otherJobIncomeCents: 700_000, employers: 1 });
    const xml = t.xml(2026);
    // 60,000 − 1,200 − 9,000 − 100 − 600 AfA − 1,200 = 47,900; + 50 Bewirtung − 480 IFB (20 %) = 47,470; − 4,950
    expect(values(xml, "KZ9040", "KZ9130", "KZ9217", "KZ9225", "KZ9230", "KZ9280", "KZ9344", "KZ9221", "KZ320", "ANZBEZ")).toEqual({
      KZ9040: "60000.00", KZ9130: "600.00", KZ9217: "1200.00", KZ9225: "9000.00", KZ9230: "1200.00", KZ9280: "50.00", KZ9344: "-480.00", KZ9221: "4950.00", KZ320: "42520.00", ANZBEZ: "1",
    });
    await valid(2026, xml);
  });

  test("2025: the Grundfreibetrag is rounded down", async () => {
    const t = setup();
    t.income(3_333_333, "2025-05-05");
    t.cost("software_abos", 100_000, "2025-02-01");
    t.answer(2025, { ...BASE, ...SIMPLE, ...HOME, otherJobWorkplace: false, employers: 0 });
    const xml = t.xml();
    // 33,333.33 − 1,000 − 1,200 = 31,133.33; 15 % = 4,669.9995
    expect(values(xml, "KZ9040", "KZ9217", "KZ9221", "KZ320", "ANZBEZ")).toEqual({ KZ9040: "33333.33", KZ9217: "1200.00", KZ9221: "4669.99", KZ320: "26463.34", ANZBEZ: "0" });
    await valid(2025, xml);
  });
});

describe("no file, or a warning", () => {
  test("an asset sale without VAT rate blocks: its book value is deducted, its proceeds are missing", () => {
    const t = setup();
    t.income(2_000_000, "2025-05-05");
    const a = createAsset(t.db, { name: "Kamera", acquisitionDate: "2025-01-10", inServiceDate: "2025-01-10", costCents: 300_000, usefulLifeYears: 3 } as never);
    disposeAsset(t.db, a.id, { disposalDate: "2025-06-30", disposalKind: "sold", disposalProceedsCents: 200_000, disposalTaxRateBp: 2000, disposalPaidAt: "2025-06-30" });
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    expect(el(t.xml(), "KZ9060")).toBe("2000.00");
    // like a sale recorded before nesev asked for the rate
    t.db.update(fixedAssets).set({ disposalTaxRateBp: null, disposalPaidAt: null }).run();
    expect(t.errors()).toEqual([expect.stringMatching(/^Beilage E 1a: Anlagenverkauf AV-0001 Kamera ist unvollständig/)]);
    // said once, as an error
    expect(t.warnings().join()).not.toContain("Kamera");
  });

  test("the business ended during the year: no file, the values stay; a start during the year is fine", () => {
    const t = setup();
    t.income(1_000_000, "2025-03-05");
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0, wholeYear: false, businessTo: "2025-09-30" });
    expect(t.errors()).toEqual([expect.stringMatching(/am 30\.09\.2025 geendet.*KZ 9010.*KZ 9020.*KZ 9021.*von Hand/)]);
    expect(t.e1().errors).toMatchObject([{ kind: "unsupported" }]);
    expect(t.e1().profit?.amountCents).toBe(850_000);
    t.answer(2025, { businessFrom: "2025-02-15" });
    expect(t.errors()).toHaveLength(1);
    t.answer(2025, { businessTo: null });
    expect(el(t.xml(), "WJ_A")).toBe("2025-02-15");
    expect(t.warnings()).toEqual([]);
  });

  test("the pre-check repeats the warnings of the EAR and the year-end result, each once", () => {
    const t = setup();
    t.income(1_000_000, "2025-03-05");
    t.cost("miete", 50_000, "2025-04-01");
    createExpense(t.db, { supplierName: "Foto", issueDate: "2025-03-05", lines: [] } as never);
    createAsset(t.db, { name: "E-Auto", acquisitionDate: "2025-02-01", inServiceDate: "2025-02-01", costCents: 5_000_000, usefulLifeYears: 8, allowance: "ifb" } as never);
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0, worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: false });
    expect(t.errors()).toEqual([]);
    const w = t.warnings();
    for (const text of ["unvollständige Ausgabe", "Miete, Pacht & Leasing", "von Hand kürzen"]) expect(w.filter((x) => x.includes(text))).toHaveLength(1);
    expect(new Set(w).size).toBe(w.length);
    // not on the card: the page shows them at the top
    expect(t.e1().warnings).toEqual([]);
  });

  test("nothing recorded; income from a job but no employer", () => {
    const t = setup();
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0 });
    expect(t.warnings()).toEqual([expect.stringContaining("Für 2025 ist nichts erfasst")]);
    t.income(1_000_000, "2025-03-05", null); // unpaid, but recorded
    expect(t.warnings()).toEqual([]);
    t.answer(2025, { otherJobIncomeCents: 700_000 });
    expect(t.warnings()).toEqual([expect.stringContaining("0 Arbeitgeber")]);
    expect(t.errors()).toEqual([]);
    t.answer(2025, { employers: 1 });
    expect(t.warnings()).toEqual([]);
    t.answer(2025, { employers: 0, otherJobIncomeCents: 0 });
    expect(t.warnings()).toEqual([]);
  });
});

describe("questions", () => {
  test("help: what is claimed and what is automatic (form E 1 2025, points 4–6, 14, 15.1, 24)", () => {
    const [yes, no, ...rest] = E1_GATES.find((g) => g.field === "hasDeductionsOrCredits")!.help.split("\n");
    expect(rest).toEqual([]);
    for (const x of ["Mehrkindzuschlag", "Kindermehrbetrag", "erhöhtem Pensionistenabsetzbetrag"]) expect(yes).toContain(x);
    for (const x of ["Kirchenbeitrag", "Spenden", "Öko-Sonderausgabenpauschale", "Telearbeitspauschale", "Pendlerpauschale"]) expect([yes!.includes(x), no!.includes(x)]).toEqual([false, true]);
  });

  test("unanswered is open, yes is unsupported, no is fine", () => {
    const t = setup();
    t.income(1_000_000, "2025-03-05");
    t.answer(2025, BASE);
    expect(t.e1().errors.map((e) => `${e.kind}:${e.field}`)).toEqual(["open:employers", ...E1_GATES.map((g) => `open:${g.field}`)]);
    expect(t.e1().employers).toBeNull();
    t.answer(2025, { ...SIMPLE, employers: 0 });
    expect(t.errors()).toEqual([]);
    for (const g of E1_GATES) {
      t.answer(2025, { [g.field]: true });
      expect(t.e1().errors).toEqual([{ kind: "unsupported", text: g.yes, field: g.field }]);
      expect(t.errors()).toEqual([`${g.yes} Trag die E 1 in FinanzOnline von Hand ein, die Werte der Beilage E 1a stehen auf dieser Seite.`]);
      // the values stay available
      expect(t.e1().profit?.amountCents).toBe(850_000);
      t.answer(2025, { [g.field]: null });
      expect(t.e1().errors).toEqual([{ kind: "open", text: g.label, field: g.field }]);
      t.answer(2025, { [g.field]: false });
    }
  });

  test("open points of the E 1a block the E 1 too", () => {
    const t = setup();
    t.answer(2025, { ...BASE, ...SIMPLE, employers: 0, incomeType: null });
    expect(t.e1().profit).toBeNull();
    expect(t.e1().errors).toMatchObject([{ kind: "e1a", field: "incomeType" }]);
    expect(t.errors()).toHaveLength(1);
  });

  test("the checklist names them as a hint, until answered", () => {
    const t = setup();
    t.income(1_000_000, "2025-03-05");
    t.answer(2025, { ...BASE, employers: 0 });
    const item = () => yearChecklist(t.db, 2025, { today: TODAY }).items.find((i) => i.key === "questions-e1");
    expect(item()).toMatchObject({ state: "info", more: 1 });
    t.answer(2025, SIMPLE);
    expect(item()).toBeUndefined();
  });
});

describe("KZ 320/330 and the E 1a", () => {
  test("every Kennzahl nesev knows has a place in the file and in the formula", () => {
    const placed = Object.values(E1A_XML_BLOCKS).flat() as string[];
    expect([...placed].sort()).toEqual(Object.keys(E1A_LABELS).sort());
    expect(bmfE1aResult(placed.map((kz) => ({ kz, amountCents: 1 })))).not.toBeNull();
    expect(bmfE1aResult([{ kz: "9999", amountCents: 1 }])).toBeNull();
    // the Investitionsfreibetrag lowers the profit with either sign
    expect([bmfE1aResult([{ kz: "9276", amountCents: 5 }]), bmfE1aResult([{ kz: "9276", amountCents: -5 }])]).toEqual([-5, -5]);
  });
});

test("filing: KZ 320/330 and the number of employers are frozen, the questions about the file are not", () => {
  const t = setup();
  t.income(1_000_000, "2025-03-05");
  t.answer(2025, { ...BASE, employers: 1 });
  const { figures } = taxYearView(t.db, 2025);
  expect(figures.sections.e1).toEqual([{ key: "320", label: "KZ 320 Einkünfte aus selbständiger Arbeit", amountCents: 850_000 }]);
  const f = createTaxFiling(t.db, { kind: "year", periodKey: "2025", filedOn: "2026-04-01", note: "", euServicesIn021: false, expected: figures as never }, TODAY);
  // guarded like the route does it
  t.answer(2025, SIMPLE);
  expect(taxFilingStatus(t.db, "year", "2025", TODAY).changedCount).toBe(0);
  t.answer(2025, { employers: 2 });
  expect(taxFilingStatus(t.db, "year", "2025", TODAY).comparison.filter((r) => r.changed)).toMatchObject([{ section: "answers", key: "employers", text: { reported: "1", current: "2" } }]);
  // filed before the E 1 was part of it: nothing to compare
  const { e1: _, ...sections } = figures.sections;
  t.db.$client.run("update tax_filings set figures = ? where id = ?", [JSON.stringify({ ...figures, sections, answers: figures.answers!.filter((x) => x.key !== "employers") }), f.id]);
  expect(taxFilingStatus(t.db, "year", "2025", TODAY).changedCount).toBe(0);
});

test("random years: valid against both schemas, KZ 320/330 = result of the E 1a", async () => {
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const files: Record<number, string[]> = { 2025: [], 2026: [] };
  const seen = new Set<string>();
  for (let run = 0; run < 100; run++) {
    const year = run % 2 ? 2026 : 2025;
    const t = setup(rnd(4) === 0);
    const day = () => `${year}-${String(rnd(12) + 1).padStart(2, "0")}-${String(rnd(28) + 1).padStart(2, "0")}`;
    for (let i = rnd(6); i > 0; i--) t.income(rnd(3_000_000) + 1, day());
    for (let i = rnd(8); i > 0; i--) t.cost(["software_abos", "reise", "miete", "kfz", "bewirtung", "fremdleistungen", "werbung", "hardware_gwg", "svs"][rnd(9)]!, rnd(90_000) + 1, day());
    for (let i = rnd(3); i > 0; i--) {
      const date = day();
      const a = createAsset(t.db, { name: "Gerät", acquisitionDate: date, inServiceDate: date, costCents: rnd(500_000) + 100_001, usefulLifeYears: 4 + rnd(3), allowance: ["none", "ifb", "gfb"][rnd(3)] } as never);
      if (rnd(4) === 0) disposeAsset(t.db, a.id, { disposalDate: `${year}-12-30`, disposalKind: "scrapped" } as never);
    }
    const basis = rnd(4) === 0;
    t.answer(year, {
      ...BASE, ...SIMPLE,
      employers: rnd(3),
      incomeType: rnd(2) ? "gewerbe" : "selbstaendig",
      profitMethod: basis ? "basis" : "actual",
      waiveBasicAllowance: rnd(5) === 0,
      transitPassCents: rnd(3) ? null : 109_700,
      directSubcontractorCents: 0,
      ...(year === 2025 && rnd(2) ? { worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: false } : {}),
    } as TaxYearPatch);
    const r = t.e1(year);
    // allowances of disposed assets or a refused flat rate are questions of the year-end page, not of this file
    if (r.errors.some((e) => e.kind === "e1a")) continue;
    expect({ run, errors: t.errors(year) }).toEqual({ run, errors: [] });
    expect(bmfE1aResult(r.e1a.lines)).toBe(r.profit!.amountCents);
    // BMF: 15 % of the profit without 9221/9227, not rounded
    const of = (kz: string) => r.e1a.lines.find((l) => l.kz === kz)?.amountCents ?? 0;
    expect(of("9221") * 100).toBeLessThanOrEqual(Math.max(0, r.profit!.amountCents + of("9221") + of("9227")) * 15);
    const xml = e1Xml(r, META);
    // every line that isn't an optional 0 is in the file, exactly once
    const expected = r.e1a.lines.map((l): unknown[] => [l.kz, l.amountCents || l.mandatory ? (l.amountCents / 100).toFixed(2) : null]);
    expect({ run, values: expected.map(([kz]) => [kz, el(xml, `KZ${kz}`)]) }).toEqual({ run, values: expected });
    r.e1a.lines.forEach((l) => seen.add(l.kz));
    files[year]!.push(xml);
  }
  expect(Math.min(files[2025]!.length, files[2026]!.length)).toBeGreaterThan(25);
  expect(seen.size).toBeGreaterThan(15);
  for (const year of [2025, 2026]) await valid(year, files[year]!);
}, 60_000);

import { describe, expect, test } from "bun:test";
import { formatCents } from "../../shared/money";
import { checkE1a, type E1aReport } from "../../shared/e1a-report";
import type { TaxYearPatch } from "../../shared/schemas/tax-year";
import { createTestDb } from "../db/client";
import { bankAccounts, bankTransactions, clients, fixedAssets, taxStatusPeriods } from "../db/schema";
import { createAsset, disposeAsset } from "./assets";
import { changeStatus, createDocument, finalizeDocument } from "./documents";
import { computeE1a, e1aCsv } from "./e1a";
import { createExpense } from "./expenses";
import { computeUva, computeZm } from "./tax";
import { createTaxFiling } from "./tax-filings";
import { uvaFigures, zmFigures } from "../../shared/tax-filings";
import { parsePeriod } from "../../shared/tax-report";
import { updateSettings } from "./settings-write";
import { setTaxStatus } from "./tax-status-write";
import { patchAnswers } from "./tax-answers";
import { seedSeller } from "./test-seller";
import { yearChecklist } from "./year-checklist";

const TODAY = "2026-06-01";
const BASE: TaxYearPatch = { incomeType: "selbstaendig", branchCode: "621", wholeYear: true, worksAtHome: false, basisRate: "standard", previousTurnoverCents: 0 };

function setup(smallBusiness = false) {
  const db = createTestDb();
  seedSeller(db);
  setTaxStatus(db, { vatBasis: "cash", smallBusiness });
  const client = (number: number, name: string, country: string, uid: string) => db.insert(clients).values({ number, name, country, uid }).returning().get().id;
  const [at, de, ch] = [client(1, "AT GmbH", "AT", "ATU87654321"), client(2, "DE GmbH", "DE", "DE123456789"), client(3, "CH AG", "CH", "")];
  const invoice = (clientId: number, net: number, date: string, paidAt?: string, taxRateBp = 2000) => {
    const d = createDocument(db, { type: "invoice", clientId, issueDate: date, items: [{ title: "Leistung", description: "", quantity: 1000, unit: "Std.", unitPriceCents: net * 100, taxRateBp, discountBp: 0 }] });
    finalizeDocument(db, d.id);
    if (paidAt) changeStatus(db, d.id, { action: "paid", paidAt });
    return d.id;
  };
  const cost = (supplierName: string, category: string, net: number, date: string, over: { paidAt?: string | null; dueDate?: string; rate?: number; vat?: string; share?: number; country?: string } = {}) =>
    createExpense(db, {
      supplierName,
      supplierCountry: over.country ?? "AT",
      issueDate: date,
      dueDate: over.dueDate,
      paidAt: over.paidAt === undefined ? date : over.paidAt,
      vatTreatment: over.vat ?? "domestic",
      lines: [{ category, description: "", netCents: net * 100, taxRateBp: over.rate ?? 2000, taxCents: (net * (over.rate ?? 2000)) / 100, deductibleBp: 10000, businessShareBp: over.share ?? 10000 }],
    } as never).id;
  const answer = (patch: TaxYearPatch, year = 2025) => patchAnswers(db, year, patch);
  const e1a = (year = 2025): E1aReport => {
    const r = computeE1a(db, year, TODAY);
    if (!r.supported) throw new Error(r.reason);
    return r;
  };
  return { db, at, de, ch, invoice, cost, answer, e1a };
}

/** A whole freelance year 2025; every figure below is worked out by hand. */
function referenceYear() {
  const t = setup();
  t.invoice(t.at, 5000, "2025-02-10", "2025-03-05");
  t.invoice(t.de, 3000, "2025-03-20", "2025-04-15");
  const credited = t.invoice(t.at, 1500, "2025-05-15", "2025-06-01");
  t.invoice(t.ch, 1000, "2025-09-01", "2025-09-10");
  const open = t.invoice(t.at, 4000, "2025-12-10", "2026-01-15");
  t.cost("US Soft", "software_abos", 100, "2025-02-05", { vat: "reverse_charge", country: "US" });
  const laptop = t.cost("Laptop", "anlagen", 1800, "2025-04-10");
  t.cost("Bahn", "reise", 100, "2025-06-05", { rate: 1000 });
  t.cost("Monitor", "hardware_gwg", 400, "2025-08-12");
  t.cost("Wirt", "bewirtung", 100, "2025-10-20", { rate: 1000 });
  t.cost("SVS", "svs", 2000, "2025-02-28", { vat: "none", rate: 0 });
  t.cost("Internet", "telefon_internet", 50, "2025-11-03", { share: 5000 });
  const link = () => createAsset(t.db, { name: "Laptop", expenseId: laptop, acquisitionDate: "2025-04-10", inServiceDate: "2025-04-10", costCents: 180_000, usefulLifeYears: 3 });
  const camera = createAsset(t.db, { name: "Kamera", acquisitionDate: "2024-08-01", inServiceDate: "2024-08-01", costCents: 90_000, usefulLifeYears: 3 });
  disposeAsset(t.db, camera.id, { disposalDate: "2025-11-30", disposalKind: "sold", disposalProceedsCents: 20_000, disposalTaxRateBp: 2000, disposalPaidAt: "2025-11-30" });
  return { ...t, laptop, link, credited, open };
}

const amounts = (r: E1aReport) => Object.fromEntries(r.lines.map((l) => [l.kz, l.amountCents / 100]));

describe("Beilage E 1a", () => {
  test("a whole year: amounts, order, signs, sources", () => {
    const t = referenceYear();
    t.link();
    t.answer(BASE);
    const r = t.e1a();
    // 5000 + 3000 + 1500 + 1000; AfA 600 + 300, GWG 400; camera 900 − 150 − 300; software 100 + half of 50
    expect(amounts(r)).toEqual({ "9040": 10500, "9050": 0, "9060": 200, "9130": 1300, "9160": 100, "9200": 100, "9210": 450, "9225": 2000, "9230": 125, "9280": 50, "9221": 1001.25 });
    expect(r.lines.map((l) => l.kz)).toEqual(["9040", "9050", "9060", "9130", "9160", "9200", "9210", "9225", "9230", "9280", "9221"]);
    // 10,700 − 4,075 = 6,625; + 50; − 15 %
    expect(r.totals).toEqual({ incomeCents: 1_070_000, expensesCents: 407_500, profitCents: 662_500, correctedProfitCents: 667_500, taxProfitCents: 567_375 });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.header).toEqual({
      incomeType: "selbstaendig",
      address: { street: "Musterstraße 1", zip: "1010", city: "Wien", country: "AT" },
      branchCode: "621",
      branchLabel: expect.any(String),
      mixedBusiness: false,
      method: "GWA43",
      vatSystem: "net",
      businessFrom: "2025-01-01",
      businessTo: "2025-12-31",
      basicAllowanceWaived: false,
    });
    // sources add up to every section 4 line
    for (const l of r.lines.filter((x) => (x.section === "income" || x.section === "expenses") && x.amountCents)) expect([l.kz, l.sources.reduce((s, x) => s + x.amountCents, 0)]).toEqual([l.kz, l.amountCents]);
    expect(r.lines.find((l) => l.kz === "9130")!.sources.map((s) => [s.kind, s.party, s.amountCents])).toEqual([["expense", "Monitor", 40_000], ["asset", "Kamera", 30_000], ["asset", "Laptop", 60_000]]);
    const csv = e1aCsv(r);
    expect(csv).toContain("9040;Erlöse (Betriebseinnahmen);10500,00");
    expect(csv).toContain("5673,75");
  });

  test("§ 109a income moves from 9040 to 9050, never counted twice", () => {
    const t = referenceYear();
    t.link();
    t.answer({ ...BASE, noticeIncomeCents: 150_000 });
    const r = t.e1a();
    expect(amounts(r)).toMatchObject({ "9040": 9000, "9050": 1500 });
    expect(r.totals.taxProfitCents).toBe(567_375);
    expect(r.lines[0]!.sources.reduce((s, x) => s + x.amountCents, 0)).toBe(900_000);
    t.answer({ noticeIncomeCents: 1_050_001 });
    expect(t.e1a().errors).toMatchObject([{ kind: "form", text: expect.stringContaining("§ 109a") }]);
    expect(amounts(t.e1a())).toMatchObject({ "9040": 0, "9050": 10500 });
  });

  test("Basispauschalierung: only what is allowed next to it", () => {
    const t = referenceYear();
    t.link();
    t.answer({ ...BASE, profitMethod: "basis" });
    const r = t.e1a();
    // 13.5 % × 10,500 = 1,417.50; 10,700 − 2,000 − 1,417.50 = 7,282.50; 15 % = 1,092.375, rounded down
    expect(amounts(r)).toEqual({ "9040": 10500, "9050": 0, "9060": 200, "9225": 2000, "9259": 1417.5, "9221": 1092.37 });
    expect(r.header.method).toBe("GWA171");
    expect(r.errors).toEqual([]);
    // § 109a doesn't shrink the base of the flat rate
    t.answer({ noticeIncomeCents: 500_000 });
    expect(amounts(t.e1a())).toMatchObject({ "9040": 5500, "9050": 5000, "9259": 1417.5 });
    t.answer({ profitMethod: "kleinunternehmer" });
    expect(computeE1a(t.db, 2025, TODAY)).toMatchObject({ supported: false });
  });

  test("Kleinunternehmer: gross and USt-Bruttosystem; for a part of the year a warning", () => {
    const t = setup(true);
    t.invoice(t.at, 10_000, "2025-01-20", "2025-02-01", 0);
    t.cost("Soft", "software_abos", 1000, "2025-03-01");
    t.answer(BASE);
    const r = t.e1a();
    expect(amounts(r)).toEqual({ "9040": 10_000, "9050": 0, "9230": 1200, "9221": 1320 });
    expect(r.header.vatSystem).toBe("gross");
    setTaxStatus(t.db, { smallBusiness: false }, "2025-07-01");
    expect(t.e1a().header.vatSystem).toBe("net");
    expect(t.e1a().warnings).toMatchObject([expect.stringContaining("nur einen Teil des Jahres Kleinunternehmer")]);
  });

  test("incomplete asset sale: open point, because KZ 9060 is missing; end of the business: only a warning here", () => {
    const t = referenceYear();
    t.link();
    t.answer({ ...BASE, wholeYear: false, businessTo: "2025-12-30" });
    expect(t.e1a()).toMatchObject({ errors: [], warnings: [expect.stringContaining("KZ 9020")] });
    t.answer({ businessTo: "2025-12-31" });
    expect(t.e1a().warnings).toEqual([expect.stringContaining("lass das Feld leer")]);
    t.answer({ businessFrom: "2025-02-01", businessTo: null });
    expect(t.e1a().warnings).toEqual([]);
    t.db.update(fixedAssets).set({ disposalTaxRateBp: null, disposalPaidAt: null }).run();
    expect(t.e1a().errors).toEqual([{ kind: "open", text: expect.stringMatching(/Kamera ist unvollständig.*KZ 9060/) }]);
    expect(amounts(t.e1a())).toMatchObject({ "9210": 450 });
    expect(amounts(t.e1a())).not.toHaveProperty("9060");
  });

  test("open questions and a missing address are errors; empty year still has both mandatory lines", () => {
    const t = setup();
    updateSettings(t.db, { street: "", zip: "80331", city: "Wien" });
    const r = t.e1a();
    expect(amounts(r)).toEqual({ "9040": 0, "9050": 0 });
    expect(r.errors.filter((e) => e.kind === "open").map((e) => e.field)).toEqual(expect.arrayContaining(["incomeType", "branchCode", "wholeYear", "worksAtHome"]));
    expect(r.errors.filter((e) => e.kind === "form")).toHaveLength(2);
    expect(computeE1a(t.db, 2024, TODAY)).toMatchObject({ supported: false });
  });

  test("Betriebskosten and repairs in 9230, only rent and leasing in 9180, commissions in 9190", () => {
    const t = setup();
    t.invoice(t.at, 5000, "2025-02-10", "2025-02-20");
    t.cost("Vermieter", "miete", 600, "2025-03-01");
    t.cost("Energie AG", "betriebskosten", 200, "2025-03-01");
    t.cost("Tischler", "instandhaltung", 100, "2025-03-01");
    t.cost("Plattform", "provisionen", 100, "2025-03-01");
    t.answer(BASE);
    // 5,000 − 600 − 300 − 100 = 4,000; 15 % = 600
    expect(amounts(t.e1a())).toMatchObject({ "9180": 600, "9190": 100, "9230": 300, "9221": 600 });
    expect(amounts(t.e1a())).not.toHaveProperty("9150");
  });

  test("BMF checks", () => {
    const t = referenceYear();
    t.link();
    t.answer(BASE);
    const r = t.e1a();
    const errors = (change: (x: E1aReport) => void) => {
      const x = structuredClone(r);
      change(x);
      return checkE1a(x).errors;
    };
    const line = (x: E1aReport, kz: string, cents: number, effect: 1 | -1) => {
      x.lines.push({ kz, label: "", section: "expenses", amountCents: cents, effect, mandatory: false, note: "", sources: [] });
      x.totals.taxProfitCents += cents * effect;
    };
    expect(errors(() => {})).toEqual([]);
    expect(errors((x) => (x.header.method = "GWA171")).length).toBe(4); // 9130, 9200, 9210, no 9259
    expect(errors((x) => line(x, "9259", 100, -1))).toEqual([expect.stringContaining("9259"), expect.stringContaining("9221")]); // and 9221 is now too high
    expect(errors((x) => line(x, "9227", 100, -1))).toEqual([expect.stringContaining("KZ 9227 ist nur bei einem Gewinn über")]);
    expect(errors((x) => (x.header.basicAllowanceWaived = true))).toEqual([expect.stringContaining("schließen einander aus")]);
    expect(errors((x) => (x.header.businessTo = "2026-01-31"))).toEqual(["Das Wirtschaftsjahr muss 2025 enden."]);
    expect(errors((x) => (x.lines = x.lines.filter((l) => l.kz !== "9050")))).toEqual([expect.stringContaining("KZ 9050 müssen")]);
    expect(errors((x) => (x.totals.taxProfitCents += 1))).toEqual([expect.stringContaining("Fehler in nesev")]);
  });
});

describe("year-end checklist", () => {
  const list = (t: { db: ReturnType<typeof createTestDb> }, options = {}, year = 2025) => {
    const c = yearChecklist(t.db, year, { today: TODAY, ...options });
    return { ...c, state: Object.fromEntries(c.items.map((i) => [i.key, i.state])), item: (key: string) => c.items.find((i) => i.key === key) };
  };

  test("empty account: one hint, nothing to do", () => {
    expect(list(setup(), { lastBackup: null })).toMatchObject({ empty: true, todo: 0, state: { empty: "info" } });
  });

  test("what is missing in the reference year", () => {
    const t = referenceYear();
    let c = list(t, { lastBackup: "2026-05-01" });
    expect(c.state).toMatchObject({ questions: "todo", assets: "todo", uva: "todo", zm: "todo", backup: "todo", unpaid: "info", "tax-status": "ok", "incomplete-expenses": "ok" });
    expect(c.state).not.toHaveProperty("bank");
    expect(c.item("unpaid")!.title).toBe(`Am 31.12.2025 unbezahlt: 1 Rechnung (${formatCents(480_000)})`);
    expect(c.item("uva")!.links.map((l) => l.label)).toHaveLength(4);
    expect(c.item("zm")!.links).toHaveLength(1);
    expect(c.item("months")!.title).toBe("Keine Belege im Jänner, Juli");

    t.link();
    t.answer(BASE);
    for (const key of ["2025-Q1", "2025-Q2", "2025-Q3", "2025-Q4"])
      createTaxFiling(t.db, { kind: "uva", periodKey: key, filedOn: "2026-02-15", note: "", euServicesIn021: false, expected: uvaFigures(computeUva(t.db, parsePeriod(key)!)) as never }, TODAY);
    createTaxFiling(t.db, { kind: "zm", periodKey: "2025-Q1", filedOn: "2026-02-15", note: "", euServicesIn021: false, expected: zmFigures(computeZm(t.db, parsePeriod("2025-Q1")!)) as never }, TODAY);
    c = list(t, { lastBackup: "2026-05-30" });
    expect(c.todo).toBe(0);
    expect(c.state).toMatchObject({ questions: "ok", uva: "ok", zm: "ok", backup: "ok" });
  });

  test("furniture next to the Arbeitsplatzpauschale: pointed out, computers aren't named", () => {
    const t = setup();
    t.invoice(t.at, 1000, "2025-02-10", "2025-02-20");
    t.cost("Notebookshop", "hardware_gwg", 800, "2025-03-01");
    const chair = t.cost("Bürostuhl24", "hardware_gwg", 400, "2025-03-02");
    const desk = createAsset(t.db, { name: "Schreibtisch", acquisitionDate: "2025-04-10", inServiceDate: "2025-04-10", costCents: 180_000, usefulLifeYears: 10 });
    const item = () => list(t).item("home-furniture");
    const home: TaxYearPatch = { ...BASE, worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: false };
    t.answer(BASE);
    expect(item()).toBeUndefined(); // not at home
    t.answer(home);
    expect(item()).toMatchObject({ state: "info", title: "2 Belege sehen nach Möbeln aus", links: [{ target: { kind: "expense", id: chair } }, { target: { kind: "asset", id: desk.id } }] });
    expect(item()!.detail).toContain("Das große Arbeitsplatzpauschale deckt die Einrichtung zu Hause ab");
    t.answer({ otherJobWorkplace: true, otherJobIncomeCents: 2_000_000 });
    expect(item()!.detail).toMatch(/kleinen Arbeitsplatzpauschale .* bis \D*300,00/);
    for (const other of [{ claimsStudy: true }, { claimsStudy: false, otherBusinessRoom: "all" }, { otherBusinessRoom: "no", profitMethod: "basis" }] as TaxYearPatch[]) {
      t.answer(other);
      expect(item()).toBeUndefined();
    }
  });

  test("furniture booked as Büromaterial is found without any GWG or asset", () => {
    const t = setup();
    t.invoice(t.at, 1000, "2025-02-10", "2025-02-20");
    t.answer({ ...BASE, worksAtHome: true, claimsStudy: false, otherBusinessRoom: "no", otherJobWorkplace: false });
    t.cost("Papierladen", "buero", 20, "2025-03-01");
    expect(list(t).item("home-furniture")).toBeUndefined();
    const desk = t.cost("Möbelhaus", "buero", 150, "2025-03-02");
    expect(list(t).item("home-furniture")).toMatchObject({ links: [{ target: { kind: "expense", id: desk } }] });
  });

  test("a supplier's credit for an asset isn't a missing asset", () => {
    const t = setup();
    t.cost("Notebookshop", "anlagen", -500, "2025-03-01");
    const c = list(t);
    expect(c.item("assets")).toBeUndefined();
    expect(c.items.find((i) => i.key.startsWith("asset-credit-"))).toMatchObject({ state: "info", detail: expect.stringContaining("Kürze die Anschaffungskosten") });
  });

  test("a year without amounts in nesev is never done", () => {
    const t = setup();
    for (const year of [2024, 2027]) {
      t.invoice(t.at, 1000, `${year}-02-10`, `${year}-02-20`);
      const c = yearChecklist(t.db, year, { today: "2028-06-01" });
      expect(c.items.find((i) => i.key === "unsupported")).toMatchObject({ state: "todo", detail: expect.stringContaining(`Für ${year} kennt nesev`) });
      expect(c.todo).toBeGreaterThan(0);
    }
  });

  test("a filed UVA whose figures moved; one that isn't due yet is only a hint", () => {
    const t = setup();
    t.invoice(t.at, 1000, "2025-02-10", "2025-02-20");
    t.invoice(t.at, 1000, "2025-11-10", "2025-11-20");
    createTaxFiling(t.db, { kind: "uva", periodKey: "2025-Q1", filedOn: "2025-05-10", note: "", euServicesIn021: false, expected: uvaFigures(computeUva(t.db, parsePeriod("2025-Q1")!)) as never }, TODAY);
    // past the lock, like an update that changes a calculation
    t.db.$client.exec("update tax_filings set figures = replace(figures, '100000', '90000')");
    const c = list(t, { today: "2026-01-20" });
    expect(c.state).toMatchObject({ "uva-changed": "todo", "uva-due": "info" });
    expect(c.state).not.toHaveProperty("uva");
  });

  test("bank, receipts without lines, GWG over the limit, incomplete sale", () => {
    const t = setup();
    const account = t.db.insert(bankAccounts).values({ name: "Giro" }).returning().get().id;
    t.db.insert(bankTransactions).values([
      { accountId: account, bookingDate: "2025-03-01", amountCents: -500, importHash: "a" },
      { accountId: account, bookingDate: "2025-03-02", amountCents: -500, importHash: "b", status: "ignored" },
      { accountId: account, bookingDate: "2026-01-02", amountCents: -500, importHash: "c" },
    ]).run();
    t.cost("Shop", "hardware_gwg", 1500, "2025-03-01");
    createExpense(t.db, { supplierName: "Foto", issueDate: "2025-03-05", vatTreatment: "domestic", lines: [] } as never);
    const c = list(t);
    expect(c.state).toMatchObject({ bank: "todo", "incomplete-expenses": "todo", gwg: "info" });
    expect(c.item("bank")!.title).toBe("1 Bankbuchung ist nicht zugeordnet");
    const r = referenceYear();
    r.db.update(fixedAssets).set({ disposalTaxRateBp: null, disposalPaidAt: null }).run();
    expect(list(r).state.disposals).toBe("todo");
  });

  test("default tax status: pointed out until it is saved once", () => {
    const t = setup();
    t.invoice(t.at, 1000, "2025-02-10", "2025-02-20");
    t.db.delete(taxStatusPeriods).run();
    expect(list(t).state["tax-status"]).toBe("todo");
    const row = t.db.select().from(taxStatusPeriods).get()!;
    t.db.update(taxStatusPeriods).set({ createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-02-01T00:00:00.000Z" }).run();
    expect(row.vatBasis).toBe("accrual");
    expect(list(t).state["tax-status"]).toBe("ok");
  });

  test("regular payments around New Year", () => {
    const t = setup();
    t.cost("Vermieter", "miete", 500, "2025-10-01");
    t.cost("Vermieter", "miete", 500, "2025-11-01");
    const december = t.cost("Vermieter", "miete", 510, "2025-12-28", { paidAt: "2026-01-05" });
    const january = t.cost("Vermieter", "miete", 520, "2025-12-20", { paidAt: "2025-12-22", dueDate: "2026-01-01" });
    t.cost("Vermieter", "miete", 530, "2025-12-15", { paidAt: "2026-01-16" }); // too late
    t.cost("Vermieter", "miete", 540, "2025-11-30", { paidAt: "2026-01-04", dueDate: "2025-11-30" }); // was due long before
    t.cost("Einmal", "versicherung", 100, "2025-12-28", { paidAt: "2026-01-05" }); // not regular
    t.cost("Laden", "buero", 100, "2025-12-28", { paidAt: "2026-01-05" });
    const item = list(t).item("year-turn")!;
    expect(item.state).toBe("info");
    expect(item.links.map((l) => l.target)).toEqual([{ kind: "expense", id: january }, { kind: "expense", id: december }]);
    // seen from 2026: the January rent was paid in 2025, the December rent is in that year but belongs to 2025
    expect(list(t, {}, 2026).item("year-turn")!.links.map((l) => l.target)).toEqual([{ kind: "expense", id: january }, { kind: "expense", id: december }]);
  });

  test("drafts dated in the year are a hint, also when there is nothing else", () => {
    const t = setup();
    const draft = (date: string) => createDocument(t.db, { type: "invoice", clientId: t.at, issueDate: date, items: [{ title: "Leistung", description: "", quantity: 1000, unit: "Std.", unitPriceCents: 10_000, taxRateBp: 2000, discountBp: 0 }] }).id;
    const id = draft("2025-06-10");
    draft("2026-06-10");
    expect(list(t)).toMatchObject({ empty: true, todo: 0, state: { empty: "info", drafts: "info" } });
    t.invoice(t.at, 1000, "2025-02-10", "2025-02-20");
    const item = list(t).item("drafts")!;
    expect(item).toMatchObject({ state: "info", title: "1 Entwurf ist nicht abgeschlossen", links: [{ label: `Rechnung vom 10.06.2025, AT GmbH, ${formatCents(12_000)}`, target: { kind: "document", id, docType: "invoice" } }] });
  });
});

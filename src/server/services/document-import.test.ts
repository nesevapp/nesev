import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { compareTotals, fallbackItems, type ImportExtraction } from "../../shared/document-import";
import { formatCents } from "../../shared/money";
import { DEFAULT_OCR_SETTINGS } from "../../shared/receipts";
import { importCommitSchema, type ImportCommitInput } from "../../shared/schemas/document-import";
import { createTestDb } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, documentImports, documentItems, documents, settings } from "../db/schema";
import { nextNumber } from "../lib/numbering";
import { parsePeriod } from "../../shared/tax-report";
import { computeEar, computeUva } from "./tax";
import { getDashboard } from "./dashboard";
import { eInvoiceStatus } from "./einvoice";
import { setTaxStatus } from "./tax-status-write";
import type { LlamaEndpoint } from "../lib/llama/server";
import { createClient } from "./clients";
import {
  claimNextImport,
  commitImport,
  dismissImports,
  enqueueImports,
  getImport,
  importInfo,
  importNumbering,
  importPdfPath,
  ImportWorker,
  listImports,
  matchClients,
  recoverStaleImports,
  stageImportFile,
  undoBlockers,
  undoImport,
} from "./document-import";
import { groundClient, type ImportLlmOutput, mapImportOutput } from "./document-import-llm";
import { analyzeImport, finishExtraction, type ImportAnalyzeOutput, paidHint, textHints } from "./document-import-pipeline";
import { loadAssetSales } from "./asset-sales";
import { createAsset, disposeAsset } from "./assets";
import { createCreditNote, getDocument } from "./documents";
import { refreezeMissingPdfs } from "./pdf-refreeze";
import { ImportedPdfMissingError, renderDocumentPdfWith } from "./pdf";
import { seedSeller } from "./test-seller";
import { updateSettings } from "./settings-write";

const root = mkdtempSync(join(tmpdir(), "nesev-document-import-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dataDir = root;
let n = 0;
beforeEach(() => {
  dataDir = join(root, `d${++n}`);
  mkdirSync(join(dataDir, "pdfs"), { recursive: true });
});

const pdfBytes = (tag: string) => new TextEncoder().encode(`%PDF-1.4\n% ${tag}\n%%EOF`);

const OWN = { companyName: "Muster e.U.", uid: "ATU12345675", iban: "AT611904300234573201" };

const TEXT = `Muster e.U.
Musterstraße 1, 1010 Wien
UID: ATU12345675

Beispiel GmbH
z. H. Anna Berger
Hauptplatz 3
8010 Graz
UID: ATU13585627

Rechnung Nr. RE-3/2026
Rechnungsdatum: 15.03.2026
Leistungszeitraum: 01.03.2026 - 31.03.2026
Fällig am: 29.03.2026

Pos Bezeichnung Menge Einheit Einzelpreis Gesamt
1 Webdesign 10 Std. 95,00 950,00
2 Hosting 1 Pauschal 120,00 120,00

Summe netto 1.070,00
USt 20 % 214,00
Gesamtbetrag 1.284,00
Bankverbindung: IBAN AT61 1904 3002 3457 3201`;

const MODEL: ImportLlmOutput = {
  invoiceNumber: "RE-3/2026",
  issueDate: "2026-03-15",
  dueDate: "2026-03-29",
  servicePeriodStart: "2026-03-01",
  servicePeriodEnd: "2026-03-31",
  subject: null,
  client: { name: "Beispiel GmbH", contactPerson: "z. H. Anna Berger", street: "Hauptplatz 3", zip: "8010", city: "Graz", country: "AT", uid: "ATU13585627", email: null },
  reverseChargeNote: false,
  smallBusinessNote: false,
  thirdCountryNote: false,
  items: [
    { title: "Webdesign", description: null, quantity: 10, unit: "Std.", unitPrice: 95, taxRatePercent: 20, discountPercent: null, lineTotal: 950 },
    { title: "Hosting", description: null, quantity: 1, unit: "Pauschal", unitPrice: 120, taxRatePercent: 20, discountPercent: null, lineTotal: 120 },
  ],
  netTotal: 1070,
  taxTotal: 214,
  grossTotal: 1284,
  taxLines: [{ ratePercent: 20, net: 1070, tax: 214 }],
  paid: false,
  paidDate: null,
  confidence: { invoiceNumber: 0.95, issueDate: 0.9, dueDate: 0.9, servicePeriod: 0.8, client: 0.9, items: 0.9, totals: 0.95, taxMode: 0.8, paid: 0.8 },
};

const endpoint: LlamaEndpoint = { baseUrl: "http://fake/v1", apiKey: "k", port: 1, model: "fake-model", vision: false, startMs: 0 };
const fakeLlama = { run: <T>(_o: unknown, _c: unknown, fn: (e: LlamaEndpoint) => Promise<T>) => fn(endpoint) };
const modelFetch = (out: ImportLlmOutput) => async (_url: string, _init?: RequestInit) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) }, finish_reason: "stop" }] }), { status: 200 });
const tools = (text: string) => ({
  pdfText: async () => ({ pageCount: 1, pages: [text] }),
  ocr: async () => {
    throw new Error("no OCR in tests");
  },
});

async function analyze(out: ImportLlmOutput | null, text = TEXT, file?: string) {
  const f = file ?? join(dataDir, "x.pdf");
  if (!file) writeFileSync(f, pdfBytes("x"));
  return analyzeImport({
    file: f,
    settings: { ...DEFAULT_OCR_SETTINGS, llmEnabled: out !== null },
    context: { ownName: OWN.companyName, ownUid: OWN.uid, ownIban: OWN.iban },
    tools: tools(text),
    llama: fakeLlama,
    llamaConfig: { binary: "/bin/false", model: "/m.gguf", mmproj: null, contextSize: 8192 },
    fetchFn: modelFetch(out ?? MODEL),
  });
}

function setupDb() {
  const db = createTestDb();
  seedSeller(db);
  updateSettings(db, OWN);
  return db;
}

async function staged(db: ReturnType<typeof setupDb>, tag = "a", result?: ImportAnalyzeOutput) {
  const r = await stageImportFile(db, { name: `Rechnung ${tag}.pdf`, bytes: pdfBytes(tag) }, { dataDir });
  if (r.kind !== "added") throw new Error("not added");
  if (result) {
    db.update(documentImports).set({ status: "analyzed", result: result.result, text: result.text }).where(eq(documentImports.id, r.item.id)).run();
  }
  return r.item;
}

const commitInput = (over: Partial<ImportCommitInput> = {}) =>
  importCommitSchema.parse({
    number: "RE-3/2026",
    issueDate: "2026-03-15",
    dueDate: "2026-03-29",
    servicePeriodStart: "2026-03-01",
    servicePeriodEnd: "2026-03-31",
    taxMode: "AT_DOMESTIC",
    clientId: null,
    client: { type: "company", name: "Beispiel GmbH", contactPerson: "Anna Berger", street: "Hauptplatz 3", zip: "8010", city: "Graz", country: "AT", uid: "ATU13585627", email: "" },
    items: [
      { title: "Webdesign", description: "", quantity: 10_000, unit: "Std.", unitPriceCents: 9500, taxRateBp: 2000, discountBp: 0 },
      { title: "Hosting", description: "", quantity: 1000, unit: "Pauschal", unitPriceCents: 12000, taxRateBp: 2000, discountBp: 0 },
    ],
    ...over,
  });

describe("upload / staging", () => {
  test("stages PDFs under imports/, dedupes by sha256 and never queues an analysis", async () => {
    const db = setupDb();
    const a = await staged(db, "a");
    expect(a.status).toBe("new");
    expect(a.storedPath).toMatch(/^imports\/[0-9a-f]{12}-Rechnung_a\.pdf$/);
    expect(existsSync(join(dataDir, a.storedPath!))).toBe(true);
    const again = await stageImportFile(db, { name: "kopie.pdf", bytes: pdfBytes("a") }, { dataDir });
    expect(again).toMatchObject({ kind: "duplicate", reason: "bereits hochgeladen" });
    expect(listImports(db).map((i) => i.status)).toEqual(["new"]);
  });

  test("refuses non-PDFs, empty and oversized files", async () => {
    const db = setupDb();
    await expect(stageImportFile(db, { name: "x.png", bytes: new Uint8Array([1, 2, 3]) }, { dataDir })).rejects.toThrow(/nur PDF/);
    await expect(stageImportFile(db, { name: "x.pdf", bytes: new Uint8Array() }, { dataDir })).rejects.toThrow(/leer/);
    await expect(stageImportFile(db, { name: "x.pdf", bytes: new TextEncoder().encode("hello") }, { dataDir })).rejects.toThrow(/keine gültige PDF/);
  });

  test("a dismissed file comes back on re-upload; an imported one is reported", async () => {
    const db = setupDb();
    const a = await staged(db, "a");
    await dismissImports(db, [a.id], dataDir);
    expect(existsSync(join(dataDir, a.storedPath!))).toBe(false);
    const back = await stageImportFile(db, { name: "a.pdf", bytes: pdfBytes("a") }, { dataDir });
    expect(back.kind).toBe("added");
    await commitImport(db, a.id, commitInput(), { dataDir });
    const dup = await stageImportFile(db, { name: "a.pdf", bytes: pdfBytes("a") }, { dataDir });
    expect(dup).toMatchObject({ kind: "duplicate", reason: "bereits importiert als RE-3/2026" });
  });
});

describe("extraction", () => {
  test("maps the model answer for an outgoing invoice and checks the lines against the totals", async () => {
    const out = await analyze(MODEL);
    expect(out.status).toBe("analyzed");
    expect(out.error).toBe("");
    const f = out.result.fields;
    expect(f.number?.value).toBe("RE-3/2026");
    expect(f.issueDate?.value).toBe("2026-03-15");
    expect(f.dueDate?.value).toBe("2026-03-29");
    expect([f.servicePeriodStart?.value, f.servicePeriodEnd?.value]).toEqual(["2026-03-01", "2026-03-31"]);
    expect(f.clientName?.value).toBe("Beispiel GmbH");
    expect(f.clientContactPerson?.value).toBe("Anna Berger");
    expect(f.clientUid?.value).toBe("ATU13585627");
    expect(f.taxMode?.value).toBe("AT_DOMESTIC");
    expect(f.items?.value).toEqual([
      { title: "Webdesign", description: "", quantity: 10_000, unit: "Std.", unitPriceCents: 9500, taxRateBp: 2000, discountBp: 0 },
      { title: "Hosting", description: "", quantity: 1000, unit: "Pauschal", unitPriceCents: 12000, taxRateBp: 2000, discountBp: 0 },
    ]);
    expect(f.totals?.value).toMatchObject({ netCents: 107_000, taxCents: 21_400, grossCents: 128_400 });
    expect(out.result.itemsMatchTotals).toBe(true);
    expect(out.result.fallbackItems).toEqual([
      { title: "Leistungen lt. Rechnung RE-3/2026", description: "", quantity: 1000, unit: "", unitPriceCents: 107_000, taxRateBp: 2000, discountBp: 0 },
    ]);
    expect(out.model).toBe("fake-model");
  });

  test("drops our own UID and our own name from the client data", () => {
    const own = mapImportOutput({ ...MODEL, client: { ...MODEL.client, uid: "ATU12345675" } });
    expect(groundClient(own.fields, TEXT, { ownUid: OWN.uid }).fields.clientUid).toBeUndefined();
    const seller = mapImportOutput({ ...MODEL, client: { name: "Muster e.U.", street: "Musterstraße 1", zip: "1010", city: "Wien" } });
    const g = groundClient(seller.fields, TEXT, { ownName: OWN.companyName });
    expect(g.fields.clientName).toBeUndefined();
    expect(g.fields.clientStreet).toBeUndefined();
    expect(g.dropped).toContain("clientName");
    // a UID that isn't in the text at all
    const invented = mapImportOutput({ ...MODEL, client: { ...MODEL.client, uid: "DE811907980" } });
    expect(groundClient(invented.fields, TEXT, {}).fields.clientUid).toBeUndefined();
  });

  test("lines that don't add up: lower confidence, warning, one line per tax rate as fallback", async () => {
    const out = await analyze({ ...MODEL, items: [MODEL.items![0]!] });
    expect(out.result.itemsMatchTotals).toBe(false);
    expect(out.result.fields.items!.confidence).toBeLessThanOrEqual(0.45);
    expect(out.result.warnings.join(" ")).toContain("„Eine Zeile je Steuersatz“");
    const fb = out.result.fallbackItems!;
    expect(compareTotals(fb, "AT_DOMESTIC", out.result.fields.totals!.value).matches).toBe(true);
  });

  test("fallback lines for two rates and for reverse charge", () => {
    const two = fallbackItems(
      {
        netCents: 15_000,
        taxCents: 2_500,
        grossCents: 17_500,
        taxLines: [
          { taxRateBp: 1000, netCents: 5000, taxCents: 500, grossCents: 5500 },
          { taxRateBp: 2000, netCents: 10_000, taxCents: 2000, grossCents: 12_000 },
        ],
      },
      "AT_DOMESTIC",
      "RE-1/2026",
    )!;
    expect(two.map((i) => [i.unitPriceCents, i.taxRateBp])).toEqual([
      [10_000, 2000],
      [5000, 1000],
    ]);
    expect(compareTotals(two, "AT_DOMESTIC", { netCents: 15_000, taxCents: 2_500, grossCents: 17_500 }).matches).toBe(true);
    const rc = fallbackItems({ netCents: 50_000, taxCents: 0, grossCents: 50_000, taxLines: [] }, "EU_REVERSE_CHARGE", "RE-2/2026")!;
    expect(rc).toEqual([{ title: "Leistungen lt. Rechnung RE-2/2026", description: "", quantity: 1000, unit: "", unitPriceCents: 50_000, taxRateBp: 0, discountBp: 0 }]);
  });

  test("reverse charge to an EU client: tax mode, 0 % lines", async () => {
    const text = `Muster e.U.\nUID ATU12345675\nAcme GmbH\nFriedrichstraße 1\n10117 Berlin\nDeutschland\nUSt-IdNr. DE811907980\nRechnung RE-2/2026 vom 10.02.2026\nBeratung 4 Std. 100,00 400,00\nNettobetrag 400,00\nSteuerschuldnerschaft des Leistungsempfängers (Reverse Charge)\nGesamtbetrag 400,00`;
    const out = await analyze(
      {
        ...MODEL,
        invoiceNumber: "RE-2/2026",
        issueDate: "2026-02-10",
        client: { name: "Acme GmbH", street: "Friedrichstraße 1", zip: "10117", city: "Berlin", country: "DE", uid: "DE811907980" },
        reverseChargeNote: true,
        items: [{ title: "Beratung", quantity: 4, unit: "Std.", unitPrice: 100, taxRatePercent: 0, lineTotal: 400 }],
        netTotal: 400,
        taxTotal: 0,
        grossTotal: 400,
        taxLines: [{ ratePercent: 0, net: 400, tax: 0 }],
      },
      text,
    );
    expect(out.result.fields.taxMode?.value).toBe("EU_REVERSE_CHARGE");
    expect(out.result.fields.clientCountry?.value).toBe("DE");
    expect(out.result.itemsMatchTotals).toBe(true);
  });

  test("rules only (model off): number, dates, totals, paid hint; no lines", async () => {
    const out = await analyze(null, `${TEXT}\nBetrag dankend erhalten am 20.03.2026`);
    expect(out.result.llmSkipped).toBe(true);
    const f = out.result.fields;
    expect(f.number?.value).toBe("RE-3/2026");
    expect(f.issueDate?.value).toBe("2026-03-15");
    expect(f.totals?.value.grossCents).toBe(128_400);
    expect(f.items).toBeUndefined();
    expect(f.paid?.value).toEqual({ paid: true, paidAt: "2026-03-20" });
    expect(out.result.fallbackItems?.[0]?.unitPriceCents).toBe(107_000);
  });

  test("hint regexes", () => {
    expect(textHints("Übergang der Steuerschuld auf den Leistungsempfänger").reverseCharge).toBe(true);
    expect(textHints("Umsatzsteuerbefreit – Kleinunternehmer gem. § 6 Abs. 1 Z 27 UStG").smallBusiness).toBe(true);
    expect(textHints("Nicht im Inland steuerbare Leistung").thirdCountry).toBe(true);
    expect(paidHint("Zahlbar innerhalb von 14 Tagen")).toBeNull();
    expect(paidHint("Bezahlt am 03.04.2026")).toEqual({ paid: true, paidAt: "2026-04-03" });
  });

  test("an invented subject or service period is dropped", () => {
    const noPeriod = TEXT.replace("Leistungszeitraum: 01.03.2026 - 31.03.2026\n", "");
    const m = mapImportOutput({ ...MODEL, subject: "Webdesign" });
    const r = finishExtraction(noPeriod, m.fields, m.hints, { ownName: OWN.companyName });
    expect(r.fields.title).toBeUndefined();
    expect(r.fields.servicePeriodStart).toBeUndefined();
    const generic = mapImportOutput({ ...MODEL, subject: "Rechnung" });
    expect(finishExtraction(TEXT, generic.fields, generic.hints, {}).fields.title).toBeUndefined();
    const real = mapImportOutput({ ...MODEL, subject: "Hosting" });
    expect(finishExtraction(`${TEXT}\nBetreff: Website März`, { ...real.fields, title: { value: "Website März", confidence: 0.6, source: "llm" } }, real.hints, {}).fields.title?.value).toBe("Website März");
    expect(finishExtraction(TEXT, m.fields, m.hints, {}).fields.servicePeriodEnd?.value).toBe("2026-03-31");
  });

  test("a number the model invented (not in the text) gets a low confidence", () => {
    const m = mapImportOutput({ ...MODEL, invoiceNumber: "2026-0003" });
    const r = finishExtraction(TEXT, m.fields, m.hints, { ownName: OWN.companyName, ownUid: OWN.uid });
    expect(r.fields.number!.confidence).toBeLessThanOrEqual(0.4);
  });
});

describe("import", () => {
  test("creates a finalized imported invoice: number, snapshots, totals, original PDF, client", async () => {
    const db = setupDb();
    const analysis = await analyze(MODEL);
    const item = await staged(db, "a", analysis);
    const original = readFileSync(join(dataDir, item.storedPath!));
    const res = await commitImport(db, item.id, commitInput(), { dataDir });
    expect(res.createdClient).toBe(true);
    const doc = getDocument(db, res.documentId);
    expect(doc).toMatchObject({
      type: "invoice",
      status: "final",
      number: "RE-3/2026",
      source: "import",
      issueDate: "2026-03-15",
      dueDate: "2026-03-29",
      taxMode: "AT_DOMESTIC",
      netCents: 107_000,
      taxCents: 21_400,
      grossCents: 128_400,
      openCents: 128_400,
      paidAt: null,
    });
    expect(doc.finalizedAt).toBeTruthy();
    expect(doc.clientSnapshot).toMatchObject({ name: "Beispiel GmbH", contactPerson: "Anna Berger", city: "Graz", uid: "ATU13585627" });
    expect(doc.sellerSnapshot).toMatchObject({ companyName: "Muster e.U.", uid: "ATU12345675" });
    expect(doc.items.map((i) => i.title)).toEqual(["Webdesign", "Hosting"]);
    // "/" in the number: no subdirectory
    expect(doc.pdfPath).toBe("pdfs/import-RE-3_2026.pdf");
    expect(readFileSync(join(dataDir, doc.pdfPath!))).toEqual(original);
    expect(existsSync(join(dataDir, item.storedPath!))).toBe(false);
    const row = getImport(db, item.id);
    expect(row).toMatchObject({ status: "imported", documentId: res.documentId, storedPath: null, documentNumber: "RE-3/2026" });
    expect(importNumbering(db)).toEqual([{ year: 2026, count: 1, creditNotes: 0, highest: "RE-3/2026" }]);
  });

  test("paid on a date: status paid via the hand-marked payment, nothing open", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const res = await commitImport(db, item.id, commitInput({ paidAt: "2026-03-20" }), { dataDir });
    const doc = getDocument(db, res.documentId);
    expect(doc.status).toBe("paid");
    expect(doc.paidAt).toBe("2026-03-20");
    expect(doc.overdue).toBe(false);
  });

  test("the number must be unique across all documents (409)", async () => {
    const db = setupDb();
    const a = await staged(db, "a", await analyze(MODEL));
    const b = await staged(db, "b", await analyze(MODEL));
    await commitImport(db, a.id, commitInput(), { dataDir });
    expect(getImport(db, b.id).numberConflict).toBe("Die Nummer RE-3/2026 ist bereits vergeben (Rechnung)");
    await expect(commitImport(db, b.id, commitInput(), { dataDir })).rejects.toMatchObject({ status: 409 });
    expect(readdirPdfs()).toEqual(["import-RE-3_2026.pdf"]);
    expect(getImport(db, b.id).status).toBe("analyzed");
  });

  test("a gross that differs from the PDF needs an explicit confirmation", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const short = commitInput({ items: [{ title: "Webdesign", quantity: 10_000, unitPriceCents: 9500, taxRateBp: 2000 }] });
    await expect(commitImport(db, item.id, short, { dataDir })).rejects.toMatchObject({ status: 422 });
    const res = await commitImport(db, item.id, { ...short, confirmDifference: true }, { dataDir });
    expect(getDocument(db, res.documentId).grossCents).toBe(114_000);
  });

  test("existing client: matched by UID, the snapshot keeps the address as on the PDF", async () => {
    const db = setupDb();
    const client = createClient(db, { type: "company", name: "Beispiel Ges.m.b.H.", uid: "ATU 1358 5627", city: "Wien" } as never);
    expect(matchClients(db, "Beispiel GmbH", "ATU13585627")[0]).toMatchObject({ id: client.id, by: "uid", score: 1 });
    expect(matchClients(db, "Beispiel GmbH", undefined)[0]).toMatchObject({ id: client.id, by: "name" });
    const item = await staged(db, "a", await analyze(MODEL));
    const res = await commitImport(db, item.id, commitInput({ clientId: client.id }), { dataDir });
    expect(res).toMatchObject({ clientId: client.id, createdClient: false });
    expect(getDocument(db, res.documentId).clientSnapshot).toMatchObject({ clientId: client.id, number: client.number, city: "Graz" });
  });

  test("reverse charge needs the client's UID", async () => {
    const db = setupDb();
    const item = await staged(db, "a");
    const input = commitInput({ taxMode: "EU_REVERSE_CHARGE", client: { ...commitInput().client, uid: "" } });
    await expect(commitImport(db, item.id, input, { dataDir })).rejects.toMatchObject({ status: 422 });
  });

  test("pdf names are unique and flat", () => {
    const taken = new Set(["pdfs/import-RE-1_2026.pdf"]);
    expect(importPdfPath("RE-1/2026", (p) => taken.has(p))).toBe("pdfs/import-RE-1_2026-2.pdf");
    expect(importPdfPath("../../etc", () => false)).toBe("pdfs/import-etc.pdf");
  });
});

function readdirPdfs() {
  return require("node:fs").readdirSync(join(dataDir, "pdfs")) as string[];
}

describe("undo", () => {
  test("blocked while a credit note, reminder or bank allocation references the invoice", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const { documentId } = await commitImport(db, item.id, commitInput(), { dataDir });
    createCreditNote(db, documentId);
    expect(undoBlockers(db, documentId)).toEqual(["Gutschrift (Entwurf)"]);
    await expect(undoImport(db, documentId, { dataDir })).rejects.toMatchObject({ status: 409 });

    const item2 = await staged(db, "b", await analyze(MODEL));
    const second = await commitImport(db, item2.id, commitInput({ number: "RE-4/2026" }), { dataDir });
    const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
    const tx = db
      .insert(bankTransactions)
      .values({ accountId: account.id, bookingDate: "2026-03-20", amountCents: 128_400, importHash: "h1" } as never)
      .returning()
      .get();
    db.insert(bankMatches).values({ transactionId: tx.id, documentId: second.documentId, amountCents: 128_400 }).run();
    expect(undoBlockers(db, second.documentId)).toEqual(["eine Bankzuordnung"]);
  });

  test("deletes the document and moves the PDF back so it can be imported again", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const { documentId } = await commitImport(db, item.id, commitInput(), { dataDir });
    const pdfPath = getDocument(db, documentId).pdfPath!;
    await undoImport(db, documentId, { dataDir });
    expect(db.select().from(documents).where(eq(documents.id, documentId)).get()).toBeUndefined();
    expect(db.select().from(documentItems).where(eq(documentItems.documentId, documentId)).all()).toEqual([]);
    expect(existsSync(join(dataDir, pdfPath))).toBe(false);
    const row = getImport(db, item.id);
    expect(row).toMatchObject({ status: "analyzed", documentId: null });
    expect(existsSync(join(dataDir, row.storedPath!))).toBe(true);
    // and again
    const again = await commitImport(db, item.id, commitInput(), { dataDir });
    expect(getDocument(db, again.documentId).number).toBe("RE-3/2026");
  });

  test("names the asset sale that loses its invoice, before and after", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const { documentId, warnings } = await commitImport(db, item.id, commitInput(), { dataDir });
    expect(warnings).toEqual([]); // not a reverse-charge invoice
    expect(importInfo(db, documentId).warnings).toEqual([]);
    const issueDate = getDocument(db, documentId).issueDate;
    const asset = createAsset(db, { name: "Kamera", acquisitionDate: "2025-01-10", inServiceDate: "2025-01-10", costCents: 90_000, usefulLifeYears: 3 });
    disposeAsset(db, asset.id, { disposalKind: "sold", disposalDate: issueDate, disposalProceedsCents: 20_000, disposalDocumentId: documentId });
    const before = importInfo(db, documentId).warnings;
    expect(before).toHaveLength(1);
    expect(before[0]).toMatch(/Verkauf der Anlage AV-0001 Kamera .*Erlös von \D*200,00/);
    expect((await undoImport(db, documentId, { dataDir })).warnings).toEqual(before);
    expect(loadAssetSales(db)[0]).toMatchObject({ documentId: null, proceedsCents: 20_000, incomplete: true });
  });

  test("only imported documents", async () => {
    const db = setupDb();
    const client = createClient(db, { type: "company", name: "X" } as never);
    const doc = db.insert(documents).values({ type: "invoice", status: "final", number: "RE-2026-0001", clientId: client.id, issueDate: "2026-01-01", taxMode: "AT_DOMESTIC" }).returning().get();
    await expect(undoImport(db, doc.id, { dataDir })).rejects.toMatchObject({ status: 409 });
  });
});

describe("never re-rendered", () => {
  test("refreeze skips imported invoices and rendering one refuses", async () => {
    const db = setupDb();
    const item = await staged(db, "a", await analyze(MODEL));
    const { documentId } = await commitImport(db, item.id, commitInput(), { dataDir });
    rmSync(join(dataDir, getDocument(db, documentId).pdfPath!));
    const r = await refreezeMissingPdfs(db, { dataDir, pdfsDir: join(dataDir, "pdfs") });
    expect(r).toEqual({ documents: [], reminders: [], failed: [] });
    await expect(renderDocumentPdfWith(db, documentId)).rejects.toBeInstanceOf(ImportedPdfMissingError);
  });
});

describe("queue", () => {
  test("worker runs queued items one at a time, stores the result; recovery requeues interrupted runs", async () => {
    const db = setupDb();
    const a = await staged(db, "a");
    const b = await staged(db, "b");
    expect(enqueueImports(db, [a.id, b.id, a.id, 999])).toEqual({ queued: [a.id, b.id], skipped: [{ id: 999, reason: "nicht gefunden" }] });
    expect(enqueueImports(db, [a.id]).skipped).toEqual([{ id: a.id, reason: "bereits in Warteschlange" }]);
    const seen: number[] = [];
    const result: ImportExtraction = { fields: {}, warnings: [], itemsMatchTotals: false, fallbackItems: null };
    const worker = new ImportWorker(db, async (_db, row) => {
      seen.push(row.id);
      return { status: "analyzed", textSource: "pdf_text", text: "t", result, model: "m", error: "" };
    });
    worker.kick();
    await worker.idle();
    expect(seen).toEqual([a.id, b.id]);
    expect(listImports(db).map((i) => i.status)).toEqual(["analyzed", "analyzed"]);

    enqueueImports(db, [a.id]);
    claimNextImport(db);
    expect(recoverStaleImports(db)).toBe(1);
    expect(getImport(db, a.id).status).toBe("queued");
  });
});

// --- stornos (cancellations numbered in the invoice series) ------------------------------------------------------

const STORNO_TEXT = `Muster e.U.
Musterstraße 1, 1010 Wien
UID: ATU12345675

Beispiel GmbH
Hauptplatz 3
8010 Graz

Stornorechnung Nr. RE-8/2026
Rechnungsdatum: 20.03.2026
Storno zu Rechnung RE-7/2026 vom 15.03.2026

1 Webdesign 10 Std. -95,00 -950,00
2 Hosting 1 Pauschal -120,00 -120,00

Summe netto -1.070,00
USt 20 % -214,00
Gesamtbetrag -1.284,00`;

const STORNO_MODEL: ImportLlmOutput = {
  ...MODEL,
  documentKind: "storno",
  invoiceNumber: "RE-8/2026",
  referencedInvoiceNumber: "RE-7/2026",
  issueDate: "2026-03-20",
  dueDate: null,
  servicePeriodStart: null,
  servicePeriodEnd: null,
  items: [
    { title: "Webdesign", description: null, quantity: 10, unit: "Std.", unitPrice: -95, taxRatePercent: 20, discountPercent: null, lineTotal: -950 },
    { title: "Hosting", description: null, quantity: 1, unit: "Pauschal", unitPrice: -120, taxRatePercent: 20, discountPercent: null, lineTotal: -120 },
  ],
  netTotal: -1070,
  taxTotal: -214,
  grossTotal: -1284,
  taxLines: [{ ratePercent: 20, net: -1070, tax: -214 }],
};

/** RE-7/2026 imported as an invoice (same lines as commitInput) */
async function importedInvoice(db: ReturnType<typeof setupDb>, number = "RE-7/2026", over: Partial<ImportCommitInput> = {}) {
  const item = await staged(db, `inv-${number}`, await analyze({ ...MODEL, invoiceNumber: number }, TEXT.replace("RE-3/2026", number)));
  return commitImport(db, item.id, commitInput({ number, ...over }), { dataDir });
}

const stornoInput = (parentId: number | null, over: Partial<ImportCommitInput> = {}) =>
  commitInput({ type: "credit_note", parentId, number: "RE-8/2026", issueDate: "2026-03-20", dueDate: null, servicePeriodStart: null, servicePeriodEnd: null, ...over });

describe("tax rows with the same rate", () => {
  const row = (net: number, tax: number) => ({ ratePercent: 20, net, tax });
  const totals = (over: Partial<ImportLlmOutput>) => mapImportOutput({ ...MODEL, ...over }).fields.totals!.value;
  const one = (netCents: number, taxCents: number) => [{ taxRateBp: 2000, netCents, taxCents, grossCents: netCents + taxCents }];

  test("added up to the total, also without a gross total", () => {
    const split = { netTotal: 150, taxTotal: 30, grossTotal: 180, taxLines: [row(100, 20), row(50, 10)] };
    expect(totals(split).taxLines).toEqual(one(15000, 3000));
    expect(totals({ ...split, grossTotal: null }).taxLines).toEqual(one(15000, 3000));
    expect(totals({ ...split, taxLines: [row(150, 30), row(150, 30)] }).taxLines).toEqual(one(15000, 3000));
  });

  test("storno: negative rows and totals become positive; signs that don't match keep the first row", () => {
    const storno = { documentKind: "storno" as const, netTotal: -150, taxTotal: -30, grossTotal: -180, taxLines: [row(-100, -20), row(-50, -10)] };
    expect(totals(storno)).toMatchObject({ grossCents: 18000, taxLines: one(15000, 3000) });
    expect(totals({ ...storno, netTotal: 150, taxTotal: 30, grossTotal: 180 }).taxLines).toEqual(one(-10000, -2000));
  });
});

describe("storno import", () => {
  test("model: negative amounts become a credit note with positive lines and totals, referenced invoice", async () => {
    const out = await analyze(STORNO_MODEL, STORNO_TEXT);
    const f = out.result.fields;
    expect(f.kind).toMatchObject({ value: "credit_note" });
    expect(f.kind!.confidence).toBeGreaterThanOrEqual(0.9);
    expect(f.referencedNumber?.value).toBe("RE-7/2026");
    expect(f.number?.value).toBe("RE-8/2026");
    expect(f.items?.value.map((i) => i.unitPriceCents)).toEqual([9500, 12000]);
    expect(f.totals?.value).toMatchObject({ netCents: 107_000, taxCents: 21_400, grossCents: 128_400 });
    expect(f.totals?.value.taxLines[0]).toMatchObject({ netCents: 107_000, taxCents: 21_400 });
    expect(out.result.itemsMatchTotals).toBe(true);
    expect(out.result.fallbackItems?.[0]?.title).toBe("Storno zu Rechnung RE-7/2026");
    expect(f.paid).toBeUndefined();
  });

  test("rules only: storno heading, referenced number and amounts read positive", async () => {
    const out = await analyze(null, STORNO_TEXT);
    const f = out.result.fields;
    expect(f.kind?.value).toBe("credit_note");
    expect(f.referencedNumber?.value).toBe("RE-7/2026");
    expect(f.number?.value).toBe("RE-8/2026");
    expect(f.totals?.value.grossCents).toBe(128_400);
    expect(out.result.fallbackItems).toEqual([
      { title: "Storno zu Rechnung RE-7/2026", description: "", quantity: 1000, unit: "", unitPriceCents: 107_000, taxRateBp: 2000, discountBp: 0 },
    ]);
  });

  test("a normal invoice with a discount line stays an invoice", async () => {
    const out = await analyze({ ...MODEL, items: [...MODEL.items!, { title: "Rabatt", quantity: 1, unitPrice: -50, taxRatePercent: 20, lineTotal: -50 }], netTotal: 1020, taxTotal: 204, grossTotal: 1224, taxLines: [{ ratePercent: 20, net: 1020, tax: 204 }] });
    expect(out.result.fields.kind?.value).toBe("invoice");
    expect(out.result.fields.items?.value.at(-1)?.unitPriceCents).toBe(-5000);
  });

  test("import links the invoice and settles it (fully credited → paid via credit, not cash)", async () => {
    const db = setupDb();
    const inv = await importedInvoice(db);
    const item = await staged(db, "storno", await analyze(STORNO_MODEL, STORNO_TEXT));
    const detail = getImport(db, item.id);
    expect(detail.referencedInvoice).toMatchObject({ id: inv.documentId, number: "RE-7/2026", grossCents: 128_400, creditedCents: 0, source: "import" });
    const res = await commitImport(db, item.id, stornoInput(inv.documentId, { clientId: 999 }), { dataDir });
    expect(res).toMatchObject({ type: "credit_note", number: "RE-8/2026", clientId: getDocument(db, inv.documentId).clientId });
    const cn = getDocument(db, res.documentId);
    expect(cn).toMatchObject({ type: "credit_note", status: "final", source: "import", parentId: inv.documentId, taxMode: "AT_DOMESTIC", netCents: 107_000, taxCents: 21_400, grossCents: 128_400 });
    expect(cn.title).toBe("Storno zu Rechnung RE-7/2026");
    // the invoice's client snapshot, not the form's client data
    expect(cn.clientSnapshot).toEqual(getDocument(db, inv.documentId).clientSnapshot);
    expect(cn.pdfPath).toBe("pdfs/import-RE-8_2026.pdf");
    const invoice = getDocument(db, inv.documentId);
    expect(invoice).toMatchObject({ status: "paid", paidAt: "2026-03-20", openCents: 0 });
    expect(importNumbering(db)).toEqual([{ year: 2026, count: 2, creditNotes: 1, highest: "RE-8/2026" }]);

    // reports: revenue reduced, EAR counts no payment for a credit
    const uva = computeUva(db, parsePeriod("2026-Q1")!);
    expect(uva.lines.find((l) => l.kz === "000")!.amountCents).toBe(0);
    expect(computeEar(db, 2026).incomeCents).toBe(0);
    expect(getDashboard(db, 2026, "2026-11-29").kpis.revenue.cents).toBe(0);
  });

  test("partial storno: invoice stays open with the rest", async () => {
    const db = setupDb();
    const inv = await importedInvoice(db);
    const item = await staged(db, "storno-part");
    const res = await commitImport(db, item.id, stornoInput(inv.documentId, { items: [{ title: "Hosting", quantity: 1000, unitPriceCents: 12000, taxRateBp: 2000 }] }), { dataDir });
    expect(getDocument(db, res.documentId).grossCents).toBe(14_400);
    expect(getDocument(db, inv.documentId)).toMatchObject({ status: "final", openCents: 128_400 - 14_400 });
  });

  test("tax mode must be the invoice's; credit notes may not exceed the invoice (422)", async () => {
    const db = setupDb();
    const inv = await importedInvoice(db);
    const a = await staged(db, "storno-a");
    await expect(commitImport(db, a.id, stornoInput(inv.documentId, { taxMode: "THIRD_COUNTRY" }), { dataDir })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("Steuerart der Rechnung RE-7/2026"),
    });
    await expect(
      commitImport(db, a.id, stornoInput(inv.documentId, { items: [{ title: "Zu viel", quantity: 1000, unitPriceCents: 200_000, taxRateBp: 2000 }], confirmDifference: true }), { dataDir }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining("Gutschriften übersteigen die Rechnung RE-7/2026") });
    // two partial stornos together may not exceed it either
    await commitImport(db, a.id, stornoInput(inv.documentId, { items: [{ title: "Teil", quantity: 1000, unitPriceCents: 100_000, taxRateBp: 2000 }] }), { dataDir });
    const b = await staged(db, "storno-b");
    await expect(
      commitImport(db, b.id, stornoInput(inv.documentId, { number: "RE-9/2026", items: [{ title: "Teil", quantity: 1000, unitPriceCents: 10_000, taxRateBp: 2000 }] }), { dataDir }),
    ).rejects.toMatchObject({ status: 422 });
    expect(readdirPdfs().sort()).toEqual(["import-RE-7_2026.pdf", "import-RE-8_2026.pdf"]);
  });

  test("storno before its invoice: no referenced invoice, import blocked", async () => {
    const db = setupDb();
    const item = await staged(db, "storno", await analyze(STORNO_MODEL, STORNO_TEXT));
    expect(getImport(db, item.id).referencedInvoice).toBeNull();
    await expect(commitImport(db, item.id, { ...stornoInput(1), parentId: 12345 }, { dataDir })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("zuerst die Rechnung importieren"),
    });
    expect(getImport(db, item.id).status).toBe("analyzed");
  });

  test("undo: the storno can go (invoice open again), the invoice can't while the storno exists", async () => {
    const db = setupDb();
    const inv = await importedInvoice(db);
    const item = await staged(db, "storno", await analyze(STORNO_MODEL, STORNO_TEXT));
    const cn = await commitImport(db, item.id, stornoInput(inv.documentId), { dataDir });
    expect(undoBlockers(db, inv.documentId)).toEqual(["Gutschrift RE-8/2026"]);
    await expect(undoImport(db, inv.documentId, { dataDir })).rejects.toMatchObject({ status: 409 });
    expect(undoBlockers(db, cn.documentId)).toEqual([]);
    await undoImport(db, cn.documentId, { dataDir });
    expect(getDocument(db, inv.documentId)).toMatchObject({ status: "final", paidAt: null, openCents: 128_400 });
    expect(getImport(db, item.id)).toMatchObject({ status: "analyzed", documentId: null });
    // a hand-marked payment is never reverted by the undo
    const paid = await importedInvoice(db, "RE-10/2026", { paidAt: "2026-03-18" });
    const s2 = await staged(db, "storno-2");
    const cn2 = await commitImport(db, s2.id, stornoInput(paid.documentId, { number: "RE-11/2026" }), { dataDir });
    await undoImport(db, cn2.documentId, { dataDir });
    expect(getDocument(db, paid.documentId)).toMatchObject({ status: "paid", paidAt: "2026-03-18" });
  });

  test("numbering: RE-7 invoice and RE-8 storno imported → the next nesev invoice is RE-9/2026", async () => {
    const db = setupDb();
    db.update(settings).set({ numberFormats: { invoice: "RE-{N}/{JJJJ}" } }).run();
    const client = createClient(db, { type: "company", name: "Früher" } as never);
    for (let n = 1; n <= 6; n++) {
      db.insert(documents).values({ type: "invoice", status: "final", number: `RE-${n}/2026`, clientId: client.id, issueDate: "2026-01-10", taxMode: "AT_DOMESTIC", source: "import" }).run();
    }
    const inv = await importedInvoice(db);
    const item = await staged(db, "storno", await analyze(STORNO_MODEL, STORNO_TEXT));
    await commitImport(db, item.id, stornoInput(inv.documentId), { dataDir });
    expect(db.transaction((tx) => nextNumber(tx, "invoice", 2026)).number).toBe("RE-9/2026");
    expect(importNumbering(db)[0]).toMatchObject({ count: 8, creditNotes: 1, highest: "RE-8/2026" });
  });
});

// --- adjustment lines and stornos of invoices that aren't in nesev ----------------------------------------------

const ADJUST_TEXT = `Muster e.U.
UID: ATU12345675
Beispiel GmbH
Hauptplatz 3
8010 Graz
Rechnung Nr. RE-6/2026
Rechnungsdatum: 10.03.2026
Pos Bezeichnung Menge Einzelpreis Gesamt
1 Website-Betreuung 12 Monate 1 Pauschal 3.600,00 3.600,00 EUR
2 Hosting 12 Monate 1 Pauschal 1.060,00 1.060,00 EUR
3 Wartung 12 Monate 1 Pauschal 1.200,00 1.200,00 EUR
Summe Positionen 5.860,00 EUR
Refundierung von 2 x 12 Monate Hosting & 2 x 12 Monate Wartung -1.198,00 EUR
Gesamtbetrag netto 4.662,00 EUR
Enthaltene Umsatzsteuer 20% 932,40 EUR
Gesamtbetrag brutto 5.594,40 EUR`;

const ADJUST_MODEL: ImportLlmOutput = {
  ...MODEL,
  invoiceNumber: "RE-6/2026",
  issueDate: "2026-03-10",
  servicePeriodStart: null,
  servicePeriodEnd: null,
  items: [
    { title: "Website-Betreuung 12 Monate", quantity: 1, unit: "Pauschal", unitPrice: 3600, taxRatePercent: 20, lineTotal: 3600 },
    { title: "Hosting 12 Monate", quantity: 1, unit: "Pauschal", unitPrice: 1060, taxRatePercent: 20, lineTotal: 1060 },
    { title: "Wartung 12 Monate", quantity: 1, unit: "Pauschal", unitPrice: 1200, taxRatePercent: 20, lineTotal: 1200 },
  ],
  netTotal: 4662,
  taxTotal: 932.4,
  grossTotal: 5594.4,
  taxLines: [{ ratePercent: 20, net: 4662, tax: 932.4 }],
};

describe("adjustment lines after the item subtotal", () => {
  test("a refund line the model left out becomes a negative line (rule repair), marked for review", async () => {
    const out = await analyze(ADJUST_MODEL, ADJUST_TEXT);
    expect(out.result.itemsMatchTotals).toBe(true);
    const items = out.result.fields.items!;
    expect(items.value.at(-1)).toEqual({
      title: "Refundierung von 2 x 12 Monate Hosting & 2 x 12 Monate Wartung",
      description: "",
      quantity: 1000,
      unit: "",
      unitPriceCents: -119_800,
      taxRateBp: 2000,
      discountBp: 0,
    });
    expect(items.confidence).toBe(0.6);
    expect(items.note).toBe("Position 4 aus Abzugszeile übernommen");
    expect(out.result.warnings.join(" ")).toContain("Abzugszeile");
  });

  test("the model's own negative line matches directly; an invoice with it imports with a negative line", async () => {
    const withLine = { ...ADJUST_MODEL, items: [...ADJUST_MODEL.items!, { title: "Refundierung", quantity: 1, unitPrice: -1198, taxRatePercent: 20, lineTotal: -1198 }] };
    const out = await analyze(withLine, ADJUST_TEXT);
    expect(out.result.itemsMatchTotals).toBe(true);
    expect(out.result.fields.items!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(out.result.fields.kind?.value).toBe("invoice");
    const db = setupDb();
    const item = await staged(db, "adj", out);
    const res = await commitImport(db, item.id, commitInput({ number: "RE-6/2026", issueDate: "2026-03-10", servicePeriodStart: null, servicePeriodEnd: null, items: out.result.fields.items!.value }), { dataDir });
    expect(getDocument(db, res.documentId)).toMatchObject({ netCents: 466_200, taxCents: 93_240, grossCents: 559_440 });
  });

  test("no subtotal and no adjusting word: nothing is invented", () => {
    const m = mapImportOutput({ ...ADJUST_MODEL, items: ADJUST_MODEL.items!.slice(0, 2) });
    const r = finishExtraction(ADJUST_TEXT.replace("Summe Positionen 5.860,00 EUR\n", "").replace("Refundierung von", "Position"), m.fields, m.hints, {});
    expect(r.itemsMatchTotals).toBe(false);
  });
});

const OLD_STORNO_TEXT = `Muster e.U.
UID: ATU12345675
Beispiel GmbH                                         Stornorechnung Nr. RE-10/2026 zur Rechnung Nr. RE-8/2025
Hauptplatz 3
8010 Graz
Datum: 05.01.2026
Hiermit stelle ich die folgenden Leistungen in Rechnung:
1 Beratung 4 Std. -100,00 -400,00
Summe netto -400,00
USt 20 % -80,00
Gesamtbetrag -480,00`;

describe("storno of an invoice that isn't in nesev", () => {
  test("heading wins over copied invoice wording; reference kept", async () => {
    const out = await analyze(
      {
        ...MODEL,
        documentKind: "invoice",
        invoiceNumber: "RE-10/2026",
        referencedInvoiceNumber: null,
        issueDate: "2026-01-05",
        dueDate: null,
        servicePeriodStart: null,
        servicePeriodEnd: null,
        items: [{ title: "Beratung", quantity: 4, unit: "Std.", unitPrice: -100, taxRatePercent: 20, lineTotal: -400 }],
        netTotal: -400,
        taxTotal: -80,
        grossTotal: -480,
        taxLines: [{ ratePercent: 20, net: -400, tax: -80 }],
      },
      OLD_STORNO_TEXT,
    );
    const f = out.result.fields;
    expect(f.kind?.value).toBe("credit_note");
    expect(f.referencedNumber?.value).toBe("RE-8/2025");
    expect(f.items?.value[0]?.unitPriceCents).toBe(10_000);
    expect(f.totals?.value.grossCents).toBe(48_000);
    expect(out.result.itemsMatchTotals).toBe(true);
    const db = setupDb();
    expect(getImport(db, (await staged(db, "old", out)).id).referencedInvoice).toBeNull();
  });

  test("imports as a standalone credit note: client and tax mode from the form, reference in the title, revenue reduced, nothing settled", async () => {
    const db = setupDb();
    const item = await staged(db, "old");
    const input = commitInput({
      type: "credit_note",
      parentId: null,
      referencedNumber: "RE-8/2025",
      externalInvoicePaid: true,
      number: "RE-10/2026",
      issueDate: "2026-01-05",
      dueDate: null,
      servicePeriodStart: null,
      servicePeriodEnd: null,
      items: [{ title: "Beratung", quantity: 4000, unit: "Std.", unitPriceCents: 10_000, taxRateBp: 2000 }],
    });
    const res = await commitImport(db, item.id, input, { dataDir });
    expect(res).toMatchObject({ type: "credit_note", createdClient: true });
    const cn = getDocument(db, res.documentId);
    expect(cn).toMatchObject({ type: "credit_note", status: "final", parentId: null, source: "import", title: "Storno zu Rechnung RE-8/2025", grossCents: 48_000, paidAt: null });
    expect(cn.clientSnapshot).toMatchObject({ name: "Beispiel GmbH", city: "Graz" });
    // revenue reduced in the storno's period
    // (a quarter with only this credit: no negative KZ 000, the VAT correction shows in KZ 090)
    expect(computeUva(db, parsePeriod("2026-Q1")!).lines.find((l) => l.kz === "090")!.amountCents).toBe(-8_000);
    expect(getDashboard(db, 2026, "2026-11-29").kpis.revenue.cents).toBe(-40_000);
    expect(() => eInvoiceStatus(db, res.documentId)).toThrow(/Importierte Rechnungen/);
    expect(importNumbering(db)[0]).toMatchObject({ count: 1, creditNotes: 1, highest: "RE-10/2026" });
    await undoImport(db, res.documentId, { dataDir });
    expect(db.select().from(documents).where(eq(documents.id, res.documentId)).get()).toBeUndefined();
    expect(getImport(db, item.id).status).toBe("new");
  });

  test("standalone refused when the referenced invoice is in nesev (link it instead)", async () => {
    const db = setupDb();
    await importedInvoice(db, "RE-8/2025", { issueDate: "2025-12-01", dueDate: null, servicePeriodStart: null, servicePeriodEnd: null });
    const item = await staged(db, "old");
    await expect(
      commitImport(db, item.id, stornoInput(null, { referencedNumber: "RE-8/2025", externalInvoicePaid: true, number: "RE-10/2026", issueDate: "2026-01-05" }), { dataDir }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining("bitte das Storno mit ihr verknüpfen") });
  });
});

describe("text-layer quirks", () => {
  // the PDF helper's text layer: label and amount of the adjustment on different lines, a qty read as 1
  const HELPER_TEXT = ADJUST_TEXT.replace(
    "Summe Positionen 5.860,00 EUR\nRefundierung von 2 x 12 Monate Hosting & 2 x 12 Monate Wartung -1.198,00 EUR",
    "Refundierung von 2 x 12 Monate Hosting & 2 x 12 Monate Wartung Summe Positionen 5.860,00 €\n-1.198,00 €",
  );

  test("an invoice with a subtotal followed by a negative line is not a storno; the split adjustment line is found", async () => {
    const out = await analyze(ADJUST_MODEL, HELPER_TEXT);
    expect(out.result.fields.kind?.value).toBe("invoice");
    expect(out.result.itemsMatchTotals).toBe(true);
    expect(out.result.fields.items!.value.at(-1)).toMatchObject({ title: "Refundierung von 2 x 12 Monate Hosting & 2 x 12 Monate Wartung", unitPriceCents: -119_800 });
  });

  test("quantity from the line total; summary rows listed as items are dropped", () => {
    const m = mapImportOutput({
      ...MODEL,
      items: [
        { title: "Hosting", quantity: 1, unit: "Jahr", unitPrice: 530, taxRatePercent: 20, lineTotal: 1060 },
        { title: "Zwischensumme netto", quantity: 1, unitPrice: 1060, taxRatePercent: 20, lineTotal: 1060 },
        { title: "USt. 20 %", quantity: 1, unitPrice: 212, taxRatePercent: 20, lineTotal: 212 },
      ],
    });
    expect(m.fields.items!.value).toEqual([{ title: "Hosting", description: "", quantity: 2000, unit: "Jahr", unitPriceCents: 53_000, taxRateBp: 2000, discountBp: 0 }]);
  });
});

test("a quantity read as 1 is fixed from the PDF line, together with the refund line", async () => {
  const text = ADJUST_TEXT.replace("2 Hosting 12 Monate 1 Pauschal 1.060,00 1.060,00 EUR", "2 Hosting 12 Monate\n2 Jahr 530,00 € 20 % 1.060,00 €");
  const model = { ...ADJUST_MODEL, items: ADJUST_MODEL.items!.map((i) => (i.title?.startsWith("Hosting") ? { ...i, quantity: 1, unitPrice: 530, lineTotal: 530 } : i)) };
  const out = await analyze(model, text);
  expect(out.result.itemsMatchTotals).toBe(true);
  expect(out.result.fields.items!.value.map((i) => [i.quantity, i.unitPriceCents])).toEqual([
    [1000, 360_000],
    [2000, 53_000],
    [1000, 120_000],
    [1000, -119_800],
  ]);
  expect(out.result.fields.items!.note).toBe("Menge in Position 2 aus der Zeilensumme; Position 4 aus Abzugszeile übernommen");
});

describe("standalone storno: was the cancelled invoice paid?", () => {
  const standalone = (paid: boolean | null) =>
    commitInput({
      type: "credit_note",
      parentId: null,
      referencedNumber: "RE-8/2025",
      externalInvoicePaid: paid,
      number: "RE-10/2026",
      issueDate: "2026-01-05",
      dueDate: null,
      servicePeriodStart: null,
      servicePeriodEnd: null,
      items: [{ title: "Beratung", quantity: 4000, unit: "Std.", unitPriceCents: 10_000, taxRateBp: 2000 }],
    });
  const q1 = () => parsePeriod("2026-Q1")!;
  const vat = (db: ReturnType<typeof setupDb>) => computeUva(db, q1()).lines.find((l) => l.kz === "090")?.amountCents ?? 0;

  test("required: no default, the import is blocked until chosen", async () => {
    expect(() => importCommitSchema.parse(standalone(null))).toThrow(/bezahlt war/);
    const db = setupDb();
    const item = await staged(db, "old");
    await expect(commitImport(db, item.id, { ...standalone(true), externalInvoicePaid: null }, { dataDir })).rejects.toMatchObject({ status: 422 });
  });

  test("never paid: EAR and Ist-UVA unchanged, Soll-UVA corrected; stored on the credit note", async () => {
    const db = setupDb();
    const item = await staged(db, "old");
    const res = await commitImport(db, item.id, standalone(false), { dataDir });
    expect(getDocument(db, res.documentId).externalInvoicePaid).toBe(false);
    expect(computeEar(db, 2026).incomeCents).toBe(0);
    expect(vat(db)).toBe(-8_000); // Soll (default): corrected in the storno's period
    setTaxStatus(db, { vatBasis: "cash" });
    expect(vat(db)).toBe(0); // Ist: no effect
    expect(computeEar(db, 2026).incomeCents).toBe(0);
  });

  test("paid: the storno reduces EAR and Ist-UVA at its date (as before)", async () => {
    const db = setupDb();
    const item = await staged(db, "old");
    await commitImport(db, item.id, standalone(true), { dataDir });
    expect(computeEar(db, 2026).incomeCents).toBe(-40_000);
    setTaxStatus(db, { vatBasis: "cash" });
    expect(vat(db)).toBe(-8_000);
  });

  test("linked stornos and invoices keep null", async () => {
    const db = setupDb();
    const inv = await importedInvoice(db);
    const item = await staged(db, "storno", await analyze(STORNO_MODEL, STORNO_TEXT));
    const cn = await commitImport(db, item.id, stornoInput(inv.documentId, { externalInvoicePaid: false }), { dataDir });
    expect(getDocument(db, cn.documentId).externalInvoicePaid).toBeNull();
    expect(getDocument(db, inv.documentId).externalInvoicePaid).toBeNull();
  });
});

describe("review fixes", () => {
  test("concurrent imports never share or delete each other's frozen PDF", async () => {
    const db = setupDb();
    const a = await staged(db, "a", await analyze(MODEL));
    const b = await staged(db, "b", await analyze(MODEL));
    const bytesA = readFileSync(join(dataDir, a.storedPath!));
    const bytesB = readFileSync(join(dataDir, b.storedPath!));
    // numbers that sanitize to the same file name
    const [ra, rb] = await Promise.all([
      commitImport(db, a.id, commitInput({ number: "RE-1/2026" }), { dataDir }),
      commitImport(db, b.id, commitInput({ number: "RE-1_2026" }), { dataDir }),
    ]);
    const pa = getDocument(db, ra.documentId).pdfPath!;
    const pb = getDocument(db, rb.documentId).pdfPath!;
    expect(pa).not.toBe(pb);
    expect([pa, pb].sort()).toEqual(["pdfs/import-RE-1_2026-2.pdf", "pdfs/import-RE-1_2026.pdf"]);
    expect(readFileSync(join(dataDir, pa))).toEqual(bytesA);
    expect(readFileSync(join(dataDir, pb))).toEqual(bytesB);

    // the same number twice at once: one wins, the loser removes only its own copy
    const c = await staged(db, "c", await analyze(MODEL));
    const d = await staged(db, "d", await analyze(MODEL));
    const results = await Promise.allSettled([
      commitImport(db, c.id, commitInput({ number: "RE-2/2026" }), { dataDir }),
      commitImport(db, d.id, commitInput({ number: "RE-2/2026" }), { dataDir }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409 });
    const winner = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ documentId: number }>).value;
    const winnerPdf = getDocument(db, winner.documentId).pdfPath!;
    expect(existsSync(join(dataDir, winnerPdf))).toBe(true);
    expect(readdirPdfs().filter((f) => f.startsWith("import-RE-2_2026"))).toEqual([winnerPdf.slice("pdfs/".length)]);
    // the earlier imports' PDFs are untouched
    expect(readFileSync(join(dataDir, pa))).toEqual(bytesA);
  });

  test("amounts in warnings and notes go through the shared money formatter", async () => {
    const out = await analyze({ ...MODEL, items: [MODEL.items![0]!], grossTotal: 1234.5, netTotal: null, taxTotal: null, taxLines: [] });
    expect(out.result.warnings.join(" ")).toContain(`${formatCents(114_000)} brutto statt ${formatCents(123_450)} laut PDF`);
    expect(out.result.fields.totals?.note).toBe(`Regeln fanden Gesamtbetrag ${formatCents(128_400)}`);
    expect(formatCents(123_450)).toMatch(/1\.234,50/);
  });
});

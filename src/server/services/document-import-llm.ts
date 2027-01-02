import type { FieldSuggestion, TaxLineSuggestion } from "../../shared/receipts";
import type { ImportFields, ImportItem } from "../../shared/document-import";
import { errorText, type FetchFn, jsonBody, LlmError, oneRowPerRate, request, strictSchema } from "./receipt-llm";
import { BP_SCALE, parseQuantity, QTY_SCALE, roundHalfAwayFromZero } from "../../shared/money";
import { calcLine, calcTotals } from "../../shared/totals";
import { eurToCents, normalizeUid, parseDate } from "./receipt-parse";

// Field extraction of an OUTGOING invoice (issued by the user with another tool) by the local model: prompt, JSON
// schema, mapping to suggestions. Same transport as the receipt extraction (receipt-llm.ts): llama-server's
// /chat/completions with a strict json_schema (enforced as a grammar), temperature 0, thinking off.

const nullable = (type: string) => ({ type: [type, "null"] });

const CONFIDENCE_KEYS = ["documentKind", "invoiceNumber", "issueDate", "dueDate", "servicePeriod", "client", "items", "totals", "taxMode", "paid"] as const;
type ConfidenceKey = (typeof CONFIDENCE_KEYS)[number];

export const IMPORT_SCHEMA = {
  type: "object",
  properties: {
    documentKind: { type: "string", enum: ["invoice", "storno"] },
    invoiceNumber: nullable("string"),
    referencedInvoiceNumber: nullable("string"),
    issueDate: nullable("string"),
    dueDate: nullable("string"),
    servicePeriodStart: nullable("string"),
    servicePeriodEnd: nullable("string"),
    subject: nullable("string"),
    client: {
      type: "object",
      properties: {
        name: nullable("string"),
        contactPerson: nullable("string"),
        street: nullable("string"),
        zip: nullable("string"),
        city: nullable("string"),
        country: nullable("string"),
        uid: nullable("string"),
        email: nullable("string"),
      },
      required: ["name", "contactPerson", "street", "zip", "city", "country", "uid", "email"],
    },
    reverseChargeNote: { type: "boolean" },
    smallBusinessNote: { type: "boolean" },
    thirdCountryNote: { type: "boolean" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: nullable("string"),
          quantity: nullable("number"),
          unit: nullable("string"),
          unitPrice: nullable("number"),
          taxRatePercent: nullable("number"),
          discountPercent: nullable("number"),
          lineTotal: nullable("number"),
        },
        required: ["title", "description", "quantity", "unit", "unitPrice", "taxRatePercent", "discountPercent", "lineTotal"],
      },
    },
    netTotal: nullable("number"),
    taxTotal: nullable("number"),
    grossTotal: nullable("number"),
    taxLines: {
      type: "array",
      items: {
        type: "object",
        properties: { ratePercent: { type: "number" }, net: nullable("number"), tax: nullable("number") },
        required: ["ratePercent", "net", "tax"],
      },
    },
    paid: { type: "boolean" },
    paidDate: nullable("string"),
    confidence: {
      type: "object",
      properties: Object.fromEntries(CONFIDENCE_KEYS.map((k) => [k, { type: "number" }])),
      required: CONFIDENCE_KEYS,
    },
  },
  required: [
    "documentKind",
    "invoiceNumber",
    "referencedInvoiceNumber",
    "issueDate",
    "dueDate",
    "servicePeriodStart",
    "servicePeriodEnd",
    "subject",
    "client",
    "reverseChargeNote",
    "smallBusinessNote",
    "thirdCountryNote",
    "items",
    "netTotal",
    "taxTotal",
    "grossTotal",
    "taxLines",
    "paid",
    "paidDate",
    "confidence",
  ],
} as const;

export interface ImportPromptContext {
  /** the user = the invoice's seller */
  ownName?: string;
  ownUid?: string;
  ownIban?: string;
}

const MAX_TEXT = 14_000;

export function buildImportPrompt(text: string, ctx: ImportPromptContext): { system: string; user: string } {
  const own = [ctx.ownName, ctx.ownUid].filter(Boolean).join(", ");
  const system = [
    "Du liest eine AUSGANGSRECHNUNG aus und antwortest ausschließlich mit JSON nach dem vorgegebenen Schema.",
    `Die Rechnung haben wir selbst ausgestellt${own ? ` (${own})` : ""}: wir sind der Rechnungsaussteller/Verkäufer. Unsere eigenen Daten (Name, Adresse, UID, IBAN, Bankverbindung) gehören NIE in „client“.`,
    "Regeln:",
    "- documentKind: „storno“, wenn das Dokument eine Rechnung storniert oder korrigiert (Stornorechnung, Storno, Rechnungskorrektur, Gutschrift, negative Beträge), sonst „invoice“.",
    "- invoiceNumber: Nummer DIESES Dokuments genau wie gedruckt (z. B. „RE-1/2026“, „2026-015“), keine Kundennummer, keine Auftragsnummer.",
    "- referencedInvoiceNumber: bei einem Storno die Nummer der stornierten/korrigierten Rechnung (z. B. aus „Storno zu Rechnung RE-7/2026“), sonst null.",
    "- issueDate, dueDate, servicePeriodStart, servicePeriodEnd, paidDate: Datum im Format YYYY-MM-DD. Leistungsdatum an einem Tag: Beginn = Ende. Monat als Zeitraum: erster bis letzter Tag.",
    "- subject: Betreff der Rechnung, falls vorhanden (z. B. „Website-Relaunch“), sonst null.",
    "- client: Rechnungsempfänger (Kunde) mit Name (Firma oder Person), Ansprechperson (z. B. „z. H. …“), Straße, PLZ, Ort, ISO-Ländercode (AT, DE, …), UID des Kunden ohne Leerzeichen, E-Mail. Was nicht gedruckt ist: null.",
    "- reverseChargeNote: true, wenn ein Hinweis auf Reverse Charge / Übergang der Steuerschuld / Steuerschuldnerschaft des Leistungsempfängers steht.",
    "- smallBusinessNote: true, wenn ein Kleinunternehmer-Hinweis steht (z. B. „umsatzsteuerbefreit gem. § 6 Abs. 1 Z 27 UStG“).",
    "- thirdCountryNote: true, wenn die Leistung als nicht im Inland steuerbar / Drittland ausgewiesen ist.",
    "- items: jede Rechnungsposition in Reihenfolge: title (Bezeichnung), description (Zusatztext oder null), quantity (Menge, Zahl), unit (Einheit wie „Std.“, „Stk.“, „Pauschal“), unitPrice (Einzelpreis NETTO), taxRatePercent (z. B. 20, 10, 13, 0), discountPercent (Rabatt in Prozent oder null), lineTotal (Positionssumme netto). Keine Summenzeilen als Position. Zeilen zwischen der Positionssumme (z. B. „Summe Positionen“, „Zwischensumme“) und dem Nettobetrag, die den Betrag verändern (Rabatt, Nachlass, Refundierung, Gutschrift, Abzug, Skonto, abzüglich Anzahlung …), sind ebenfalls Positionen: quantity 1, unitPrice = der Betrag mit Minus (z. B. -1198), taxRatePercent wie die übrigen Positionen, falls nicht anders angegeben.",
    "- netTotal, taxTotal, grossTotal: Nettosumme, Umsatzsteuer gesamt, Gesamtbetrag (brutto) wie gedruckt.",
    "- taxLines: USt-Aufschlüsselung je Steuersatz (ratePercent, net, tax). Ohne USt (Reverse Charge, Kleinunternehmer): ein Eintrag mit ratePercent 0.",
    "- Beträge als Zahl mit Punkt als Dezimaltrennzeichen (z. B. 1250.5), keine Tausendertrennzeichen, kein Währungszeichen. Negative Beträge (z. B. bei einem Storno) mit Minus übernehmen.",
    "- paid: true nur, wenn die Rechnung als bezahlt ausgewiesen ist (z. B. „Betrag dankend erhalten“, „bereits bezahlt“, „Bezahlt am …“); dann paidDate, falls gedruckt.",
    "- confidence: deine Sicherheit je Bereich zwischen 0 und 1.",
    "- Was nicht auf der Rechnung steht: null. Nichts erfinden.",
  ].join("\n");
  const body = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[…gekürzt]` : text;
  return { system, user: `Rechnungstext:\n"""\n${body}\n"""` };
}

export interface ImportLlmOutput {
  documentKind?: string | null;
  invoiceNumber?: string | null;
  referencedInvoiceNumber?: string | null;
  issueDate?: string | null;
  dueDate?: string | null;
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
  subject?: string | null;
  client?: Partial<Record<"name" | "contactPerson" | "street" | "zip" | "city" | "country" | "uid" | "email", string | null>>;
  reverseChargeNote?: boolean;
  smallBusinessNote?: boolean;
  thirdCountryNote?: boolean;
  items?: {
    title?: string;
    description?: string | null;
    quantity?: number | string | null;
    unit?: string | null;
    unitPrice?: number | string | null;
    taxRatePercent?: number | null;
    discountPercent?: number | null;
    lineTotal?: number | string | null;
  }[];
  netTotal?: number | string | null;
  taxTotal?: number | string | null;
  grossTotal?: number | string | null;
  taxLines?: { ratePercent?: number; net?: number | string | null; tax?: number | string | null }[];
  paid?: boolean;
  paidDate?: string | null;
  confidence?: Partial<Record<ConfidenceKey, number>>;
}

/** the model's tax-mode hints, mapped to a tax mode in the pipeline (with the client's country) */
export interface TaxHints {
  reverseCharge: boolean;
  smallBusiness: boolean;
  thirdCountry: boolean;
}

export interface MappedImport {
  fields: ImportFields;
  hints: TaxHints;
  /** confidence of the tax-mode hints */
  hintConfidence: number;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "null" ? v.trim() : null);

/** quantity → milli-units ("8,5" / 8.5 → 8500) */
function milli(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return roundHalfAwayFromZero(v * QTY_SCALE);
  if (typeof v === "string") return parseQuantity(v.trim());
  return null;
}

const percentBp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 100) : null);

/** summary rows a small model sometimes lists as items ("Zwischensumme netto", "USt. 20 %", "Gesamtbetrag") */
const SUMMARY_TITLE =
  /^(zwischen)?summe\b|^gesamt(betrag|summe)?\b|^rechnungsbetrag|^endbetrag|^zahlbetrag|^(zzgl\.?\s*|enthaltene\s+)?(ust|mwst|umsatzsteuer)\b|^(netto|brutto)(betrag|summe)?\b|^total\b|^sub-?total/i;

/** One model line → an ImportItem; fills in a missing unit price from the line total. */
export function mapItem(r: NonNullable<ImportLlmOutput["items"]>[number]): ImportItem | null {
  const title = str(r.title);
  if (!title) return null;
  let quantity = milli(r.quantity) ?? 1000;
  let unitPrice = eurToCents(r.unitPrice);
  const lineTotal = eurToCents(r.lineTotal);
  const discountBp = percentBp(r.discountPercent) ?? 0;
  if (quantity === 0) quantity = 1000;
  // "-1 x 100,00": the sign belongs to the price (quantities stay positive)
  if (quantity < 0) {
    quantity = -quantity;
    if (unitPrice != null) unitPrice = -unitPrice;
  }
  if (unitPrice == null) {
    if (lineTotal == null) return null;
    // only the line total: one unit at that price, unless the quantity divides it exactly
    const per = (lineTotal * 1000) / quantity;
    if (discountBp === 0 && Number.isInteger(per)) unitPrice = per;
    else {
      quantity = 1000;
      unitPrice = lineTotal;
    }
  }
  // "2 Jahr 530,00 1.060,00" read as quantity 1: the line total decides the quantity when it is a whole multiple
  if (lineTotal != null && discountBp === 0 && unitPrice !== 0 && calcLine({ quantity, unitPriceCents: unitPrice, taxRateBp: 0 }, "AT_DOMESTIC").netCents !== lineTotal) {
    const q = lineTotal / unitPrice;
    if (Number.isInteger(q) && q > 0) quantity = q * 1000;
  }
  return {
    title: title.slice(0, 500),
    description: (str(r.description) ?? "").slice(0, 5000),
    quantity,
    unit: (str(r.unit) ?? "").slice(0, 20),
    unitPriceCents: unitPrice,
    taxRateBp: percentBp(r.taxRatePercent) ?? 0,
    discountBp,
  };
}

/** Model output → field suggestions (normalized, model confidences capped at 0.9). */
export function mapImportOutput(out: ImportLlmOutput): MappedImport {
  const conf = out.confidence ?? {};
  const c = (key: ConfidenceKey) => {
    const v = conf[key];
    return typeof v === "number" && v >= 0 && v <= 1 ? Math.min(0.9, v) : 0.7;
  };
  const llm = <T>(value: T, key: ConfidenceKey): FieldSuggestion<T> => ({ value, confidence: c(key), source: "llm" });
  const fields: ImportFields = {};

  const number = str(out.invoiceNumber);
  if (number) fields.number = llm(number.slice(0, 60), "invoiceNumber");
  const date = (v: unknown) => (str(v) ? parseDate(str(v)!) : null);
  const issue = date(out.issueDate);
  if (issue) fields.issueDate = llm(issue, "issueDate");
  const due = date(out.dueDate);
  if (due) fields.dueDate = llm(due, "dueDate");
  const ps = date(out.servicePeriodStart);
  const pe = date(out.servicePeriodEnd);
  if (ps) fields.servicePeriodStart = llm(ps, "servicePeriod");
  if (pe) fields.servicePeriodEnd = llm(pe, "servicePeriod");
  const subject = str(out.subject);
  if (subject) fields.title = { value: subject.slice(0, 200), confidence: 0.6, source: "llm" };

  const client = out.client ?? {};
  const put = (key: keyof ImportFields, v: string | null, max: number, factor = 1) => {
    if (v) (fields as Record<string, FieldSuggestion<string>>)[key] = { value: v.slice(0, max), confidence: Math.round(c("client") * factor * 100) / 100, source: "llm" };
  };
  put("clientName", str(client.name), 200);
  put("clientContactPerson", str(client.contactPerson)?.replace(/^(z\.\s?h\.?|zh\.?|attn\.?:?)\s*/i, "") ?? null, 200);
  put("clientStreet", str(client.street), 500);
  put("clientZip", str(client.zip), 20);
  put("clientCity", str(client.city), 500);
  const country = str(client.country)?.toUpperCase();
  if (country && /^[A-Z]{2}$/.test(country)) put("clientCountry", country === "EL" ? "GR" : country, 2);
  const uid = str(client.uid);
  if (uid) put("clientUid", normalizeUid(uid), 30);
  const email = str(client.email);
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) put("clientEmail", email.toLowerCase(), 200);

  const items = (out.items ?? [])
    .map(mapItem)
    .filter((i): i is ImportItem => !!i && !SUMMARY_TITLE.test(i.title));
  if (items.length) fields.items = llm(items, "items");

  const rows: TaxLineSuggestion[] = [];
  for (const r of out.taxLines ?? []) {
    const rate = typeof r.ratePercent === "number" ? Math.round(r.ratePercent * 100) : null;
    if (rate == null || rate < 0 || rate > 10000) continue;
    const net = eurToCents(r.net);
    let tax = eurToCents(r.tax);
    if (net == null) continue;
    tax ??= roundHalfAwayFromZero((net * rate) / BP_SCALE);
    rows.push({ taxRateBp: rate, netCents: net, taxCents: tax, grossCents: net + tax });
  }
  let netTotal = eurToCents(out.netTotal);
  let taxTotal = eurToCents(out.taxTotal);
  let grossTotal = eurToCents(out.grossTotal);
  // before any sign is flipped: rows and total then still carry the signs the model gave them
  const taxLines = oneRowPerRate(rows, grossTotal ?? (netTotal != null && taxTotal != null ? netTotal + taxTotal : null));
  // a storno: negative totals (or the model says so). Credit notes store POSITIVE amounts: flip every sign.
  const negative = (grossTotal ?? netTotal ?? 0) < 0;
  const storno = out.documentKind === "storno" || negative;
  fields.kind = { value: storno ? "credit_note" : "invoice", confidence: storno && negative ? Math.max(c("documentKind"), 0.85) : c("documentKind"), source: "llm" };
  if (storno && negative) {
    const flip = (n: number | null) => (n == null ? null : -n);
    netTotal = flip(netTotal);
    taxTotal = flip(taxTotal);
    grossTotal = flip(grossTotal);
    for (const r of taxLines) Object.assign(r, { netCents: -r.netCents, taxCents: -r.taxCents, grossCents: -r.grossCents });
  }
  // the lines are flipped on their own: a model may print negative lines but positive totals (or the other way round)
  const linesNet = fields.items ? calcTotals(fields.items.value, "AT_DOMESTIC").netCents : 0;
  if (storno && fields.items && linesNet < 0) {
    fields.items = { ...fields.items, value: fields.items.value.map((i) => ({ ...i, unitPriceCents: -i.unitPriceCents })) };
  }
  const ref = str(out.referencedInvoiceNumber);
  if (storno && ref && ref !== number) fields.referencedNumber = llm(ref.slice(0, 60), "documentKind");
  if (netTotal != null || grossTotal != null || taxLines.length) {
    fields.totals = llm(
      { netCents: netTotal, taxCents: taxTotal, grossCents: grossTotal, taxLines: taxLines.sort((a, b) => b.taxRateBp - a.taxRateBp) },
      "totals",
    );
  }
  if (out.paid) fields.paid = llm({ paid: true, paidAt: date(out.paidDate) }, "paid");

  return {
    fields,
    hints: { reverseCharge: !!out.reverseChargeNote, smallBusiness: !!out.smallBusinessNote, thirdCountry: !!out.thirdCountryNote },
    hintConfidence: c("taxMode"),
  };
}

const compact = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const sameName = (a: string, b: string) => {
  const x = a.toLowerCase().replace(/[^a-z0-9äöüß]/g, "");
  const y = b.toLowerCase().replace(/[^a-z0-9äöüß]/g, "");
  return !!x && !!y && (x === y || (y.length >= 5 && x.includes(y)) || (x.length >= 5 && y.includes(x)));
};

/**
 * Drops client data that is our own (a small model copies the seller block or the UID from the prompt) or, for
 * identifiers, isn't in the text at all. Returns the names of the dropped fields.
 */
export function groundClient(fields: ImportFields, text: string, ctx: ImportPromptContext): { fields: ImportFields; dropped: string[] } {
  const out = { ...fields };
  const dropped: string[] = [];
  const haystack = compact(text);
  const uid = out.clientUid?.value;
  if (uid && ((ctx.ownUid && compact(uid) === compact(ctx.ownUid)) || !haystack.includes(compact(uid)))) {
    delete out.clientUid;
    dropped.push("clientUid");
  }
  if (out.clientName && ctx.ownName && sameName(out.clientName.value, ctx.ownName)) {
    // the model took the seller for the client: the rest of the address is ours too
    for (const k of ["clientName", "clientStreet", "clientZip", "clientCity", "clientContactPerson", "clientEmail"] as const) {
      if (out[k]) {
        delete out[k];
        dropped.push(k);
      }
    }
  }
  const email = out.clientEmail?.value;
  if (email && !text.toLowerCase().includes(email)) {
    delete out.clientEmail;
    dropped.push("clientEmail");
  }
  return { fields: out, dropped };
}

const RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: { name: "invoice", strict: true, schema: strictSchema(IMPORT_SCHEMA as unknown as Record<string, unknown>) },
};

export interface ExtractImportOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  text: string;
  context?: ImportPromptContext;
  signal?: AbortSignal;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}

export interface ExtractImportResult extends MappedImport {
  raw: unknown;
  durationMs: number;
}

export async function extractInvoiceFields(opts: ExtractImportOptions): Promise<ExtractImportResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const ctx = opts.context ?? {};
  const { system, user } = buildImportPrompt(opts.text, ctx);
  const started = performance.now();
  const res = await request(fetchFn, `${opts.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? 600_000,
    body: JSON.stringify({
      model: opts.model,
      stream: false,
      temperature: 0,
      max_tokens: 6144,
      chat_template_kwargs: { enable_thinking: false },
      response_format: RESPONSE_FORMAT,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new LlmError(`Modell-Fehler: ${(await errorText(res)) || `HTTP ${res.status}`}`, "bad_response");
  const body = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string | null }; finish_reason?: string }[] };
  const choice = body.choices?.[0];
  let parsed: ImportLlmOutput;
  try {
    parsed = JSON.parse(jsonBody(choice?.message?.content ?? "")) as ImportLlmOutput;
  } catch {
    const cut = choice?.finish_reason === "length" ? " (Antwort abgeschnitten – Kontextgröße zu klein?)" : "";
    throw new LlmError(`Modell lieferte kein gültiges JSON${cut}`, "bad_response");
  }
  const mapped = mapImportOutput(parsed);
  return { ...mapped, fields: groundClient(mapped.fields, opts.text, ctx).fields, raw: parsed, durationMs: Math.round(performance.now() - started) };
}

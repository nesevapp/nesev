import { type ImportExtraction, type ImportFields, type ImportItem, type ImportTotals, compareTotals, fallbackItems } from "../../shared/document-import";
import type { FieldSuggestion, OcrSettings, TextSource } from "../../shared/receipts";
import { defaultTaxMode, isEuCountry, type TaxMode } from "../../shared/tax";
import type { LlamaLease } from "../lib/llama/lease";
import type { LlamaConfig } from "../lib/llama/server";
import { modelAlias } from "../lib/llama/paths";
import { AbortedError } from "../lib/ocr/run";
import { extractInvoiceFields, groundClient, type ImportPromptContext, type TaxHints } from "./document-import-llm";
import { amountsIn, extractWithRules } from "./receipt-heuristics";
import { getLlamaLease, llamaConfigFor, toLlmError } from "./receipt-llama";
import { type FetchFn, LlmError } from "./receipt-llm";
import { checkUid, DATE_PATTERN, parseDate, uidCountry } from "./receipt-parse";
import { defaultTools, meaningfulText, type ReceiptTools } from "./receipt-pipeline";

// One staged invoice PDF → text (PDF text layer, OCR for scans) → fields (rules + local model) → checks (client data
// that is our own, tax mode, lines vs. printed totals with a one-line-per-rate fallback). Reuses the receipt text
// extraction and llama-server access unchanged; only the prompt/schema (document-import-llm.ts) and the checks differ.

export interface ImportAnalyzeInput {
  /** absolute path of the staged PDF */
  file: string;
  settings: OcrSettings;
  context: ImportPromptContext;
  /** Kleinunternehmer at a date (Steuerstatus), for the tax-mode default */
  smallBusinessAt?: (date: string | undefined) => boolean;
  signal?: AbortSignal;
  tools?: Pick<ReceiptTools, "pdfText" | "ocr">;
  fetchFn?: FetchFn;
  llama?: Pick<LlamaLease, "run">;
  /** llama-server config (default: from the OCR settings, text mode; tests pass a dummy) */
  llamaConfig?: LlamaConfig;
}

export interface ImportAnalyzeOutput {
  status: "analyzed" | "failed";
  textSource: TextSource | null;
  text: string;
  result: ImportExtraction;
  model: string;
  error: string;
}

/** Invoices with many lines need more room than receipts (prompt + text + the JSON answer). */
export const IMPORT_MIN_CONTEXT = 16_384;

const elapsed = (start: number) => Math.round(performance.now() - start);

const REVERSE_CHARGE_RE =
  /reverse[\s-]?charge|steuerschuldnerschaft|übergang der steuerschuld|uebergang der steuerschuld|steuerschuld geht .{0,30}über|art\.?\s*196|§\s*19\s*abs\.?\s*1\s*ustg|autoliquidation|vat to be accounted for by the recipient/i;
const SMALL_BUSINESS_RE = /kleinunternehmer|§\s*6\s*abs\.?\s*1\s*z\.?\s*27|umsatzsteuerbefreit|unecht\s+steuerbefreit/i;
const THIRD_COUNTRY_RE = /nicht\s+(im\s+inland\s+)?steuerbar|drittland|not\s+taxable\s+in\s+austria|outside the scope of (austrian )?vat/i;
/**
 * A storno / correction heading. Unambiguous words anywhere ("Stornorechnung Nr. …", "Storno zur Rechnung …",
 * "Rechnungskorrektur"; layout text may put the address column in front), "Storno"/"Gutschrift" alone only at a line
 * start. Copied template text in the body ("Hiermit stelle ich … in Rechnung") doesn't matter.
 */
const STORNO_RE =
  /\b(stornorechnung|storno-?rechnung|stornierungsrechnung|rechnungskorrektur|korrekturrechnung|rechnungsstorno|storno\s+(?:nr\.?|zu[rm]?|der|für|von)\b)|^\s*(storno|stornierung|gutschrift|credit\s+note|cancellation)\b/im;
/** the cancelled invoice's number: "Storno zu Rechnung RE-7/2026", "Korrektur der Rechnung Nr. 2026-015", "zu Rechnung RE-7/2026" */
const REFERENCE_RES = [
  /(?:zu|zur|für|betrifft|bezug\s+auf|ersetzt|storniert)\s+(?:der\s+|die\s+|unsere\s+)?rechnung\s*(?:nr\.?|nummer|no\.?)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-/._]{0,30}\d[A-Z0-9\-/._]*)/gi,
  /(?:storno|stornierung|korrektur|gutschrift)[^\n]{0,40}?(?:rechnung|re\.|rg\.)\s*(?:nr\.?|nummer|no\.?)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-/._]{0,30}\d[A-Z0-9\-/._]*)/gi,
];

/**
 * Storno hints in the text: heading and the referenced invoice number (rules; the model reports them too). The
 * document's own number ("Stornorechnung Nr. RE-8/2026") is skipped when given.
 */
export function stornoHints(text: string, ownNumber?: string | null): { storno: boolean; referencedNumber: string | null } {
  let referencedNumber: string | null = null;
  for (const re of REFERENCE_RES) {
    for (const m of text.matchAll(re)) {
      const n = m[1]!.replace(/[.,:;]+$/, "");
      if (n !== ownNumber) {
        referencedNumber = n;
        break;
      }
    }
    if (referencedNumber) break;
  }
  return { storno: STORNO_RE.test(text), referencedNumber };
}

const SUBTOTAL_RE = /\b(summe\s+(?:der\s+)?positionen|positionssumme|zwischensumme|summe\s+netto|nettosumme|sub-?total|summe\s+leistungen|positionen\s+gesamt)\b/i;
const TOTAL_RE = /\b(gesamtbetrag|gesamtsumme|rechnungsbetrag|endbetrag|summe\s+brutto|nettobetrag|gesamt\s+netto|netto\s+gesamt|zahlbetrag|total)\b|\b(ust\.?|mwst\.?|umsatzsteuer)\b/i;
const ADJUST_RE = /(rabatt|nachlass|refundierung|rückerstattung|rueckerstattung|erstattung|gutschrift|abzug|abzüglich|abzueglich|skonto|anzahlung|teilzahlung|akonto|bonus|verrechnet|minus)/i;

/**
 * Deterministic repair when the lines don't reproduce the totals: amount lines between the item subtotal ("Summe
 * Positionen", "Zwischensumme" = the lines' net) and the net/gross total that lower the amount ("Refundierung …
 * -1.198,00", "abzüglich Anzahlung -500,00") become lines with a negative price. Without a subtotal line only lines
 * with such a word count. Returns the added lines when the totals then match exactly (calcTotals), else null.
 */
export function adjustmentLines(
  text: string,
  items: ImportItem[],
  taxMode: TaxMode,
  printed: Pick<ImportTotals, "netCents" | "taxCents" | "grossCents">,
): ImportItem[] | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/[−–]\s?(?=\d)/g, "-").replace(/(^|\s)-\s+(?=\d)/g, "$1-").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const itemsNet = compareTotals(items, taxMode, null).computed.netCents;
  const last = (l: string) => amountsIn(l).at(-1);
  const start = lines.findIndex((l) => SUBTOTAL_RE.test(l) && Math.abs((last(l) ?? NaN) - itemsNet) <= 1);
  const found: { title: string; cents: number }[] = [];
  /** the label of an amount on its own line: the line before (text layers often split label and amount) */
  const labelBefore = (i: number) => {
    const prev = (lines[i - 1] ?? "").replace(SUBTOTAL_RE, "\u0000").split("\u0000")[0]!.trim();
    return ADJUST_RE.test(prev) ? prev : "";
  };
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    const amount = last(l);
    const label = amountsIn(l).length && !/[A-Za-zÄÖÜäöü]{3}/.test(l) ? labelBefore(i) : "";
    const adjusting = ADJUST_RE.test(l) || !!label;
    if (TOTAL_RE.test(l) && !adjusting) {
      if (start >= 0) break;
      continue;
    }
    if (amount == null || amount >= 0 || (start < 0 && !adjusting)) continue;
    const title = (label || l)
      .replace(/[-]?\d{1,3}(?:[.\s]\d{3})*,\d{2}|[-]?\d+[.,]\d{2}/g, "")
      .replace(/\b(EUR|€)\b|€/g, "")
      .replace(/\s+/g, " ")
      .trim();
    found.push({ title: title || "Abzug", cents: amount });
  }
  if (!found.length) return null;
  const rates = [...new Set(items.map((i) => i.taxRateBp))];
  for (const rate of taxMode === "AT_DOMESTIC" ? (rates.length ? rates : [2000]) : [0]) {
    const added: ImportItem[] = found.map((f) => ({ title: f.title.slice(0, 500), description: "", quantity: 1000, unit: "", unitPriceCents: f.cents, taxRateBp: rate, discountBp: 0 }));
    if (compareTotals([...items, ...added], taxMode, printed).matches) return added;
  }
  return null;
}

/**
 * Quantities a model read as 1 although the PDF line says otherwise ("2 Jahr 530,00 € 20 % 1.060,00 €"): a text line
 * holding the unit price whose last amount is a whole multiple of it gives the quantity. Returns the fixed lines and
 * their positions (1-based), or null when nothing changed.
 */
export function fixQuantities(text: string, items: ImportItem[]): { items: ImportItem[]; changed: number[] } | null {
  const lines = text.split(/\r?\n/).map((l) => amountsIn(l));
  const changed: number[] = [];
  const fixed = items.map((item, i) => {
    if (item.discountBp || item.unitPriceCents <= 0) return item;
    for (const amounts of lines) {
      if (amounts.length < 2 || !amounts.slice(0, -1).includes(item.unitPriceCents)) continue;
      const k = amounts.at(-1)! / item.unitPriceCents;
      if (Number.isInteger(k) && k > 1 && k * 1000 !== item.quantity) {
        changed.push(i + 1);
        return { ...item, quantity: k * 1000 };
      }
    }
    return item;
  });
  return changed.length ? { items: fixed, changed } : null;
}

/** A minus in front of an amount ("-1.284,00", "€ -50,00") removed, so the receipt rules read a storno's amounts. */
const stripMinus = (text: string) => text.replace(/(^|[\s€(:])[-−–](?=\s?\d)/gm, "$1");

const PAID_RE = /(betrag\s+(dankend\s+)?erhalten|dankend\s+erhalten|bereits\s+(be)?zahlt|bezahlt\s+am|bar\s+bezahlt|zahlung\s+erhalten|\bpaid\b(?!\s+(by|within|until|bis)))/i;

/** Tax-mode hints in the text (rules; the model reports them too). */
export function textHints(text: string): TaxHints {
  return { reverseCharge: REVERSE_CHARGE_RE.test(text), smallBusiness: SMALL_BUSINESS_RE.test(text), thirdCountry: THIRD_COUNTRY_RE.test(text) };
}

/** "Betrag dankend erhalten am 12.03.2026" → paid, with the date on that line if there is one. */
export function paidHint(text: string): { paid: boolean; paidAt: string | null } | null {
  for (const line of text.split(/\r?\n/)) {
    if (!PAID_RE.test(line)) continue;
    const dates = [...line.matchAll(DATE_PATTERN)].map((m) => parseDate(m[0])).filter((d): d is string => !!d);
    return { paid: true, paidAt: dates[0] ?? null };
  }
  return null;
}

/**
 * The tax mode from the hints, the printed tax and the client: a reverse-charge note means EU reverse charge (or
 * third country for a non-EU client), a Kleinunternehmer note SMALL_BUSINESS, printed VAT AT_DOMESTIC; otherwise
 * what nesev would default to for that client at the issue date.
 */
export function suggestTaxMode(
  hints: TaxHints,
  totals: ImportTotals | undefined,
  client: { country?: string; uid?: string },
  ctx: { smallBusiness: boolean; ownUid?: string },
): FieldSuggestion<TaxMode> {
  const country = client.country?.toUpperCase();
  const tax = totals?.taxCents ?? (totals?.taxLines.length ? totals.taxLines.reduce((s, r) => s + r.taxCents, 0) : null);
  const s = (value: TaxMode, confidence: number, note?: string): FieldSuggestion<TaxMode> => ({ value, confidence, source: "rules", ...(note ? { note } : {}) });
  if (tax != null && tax > 0) return s("AT_DOMESTIC", 0.9, "USt. ausgewiesen");
  if (hints.reverseCharge) {
    if (country && country !== "AT" && !isEuCountry(country)) return s("THIRD_COUNTRY", 0.8, "Reverse-Charge-Hinweis, Kunde außerhalb der EU");
    return s("EU_REVERSE_CHARGE", 0.85, "Reverse-Charge-Hinweis");
  }
  if (hints.smallBusiness) return s("SMALL_BUSINESS", 0.85, "Kleinunternehmer-Hinweis");
  if (hints.thirdCountry) return s("THIRD_COUNTRY", 0.8, "Hinweis „nicht steuerbar“");
  const mode = defaultTaxMode({ country: country ?? "AT", uid: client.uid ?? "" }, { smallBusiness: ctx.smallBusiness, uid: ctx.ownUid });
  return s(mode, 0.5, "aus Kunde und Steuerstatus abgeleitet");
}

/** Combines a model suggestion with the rules' one: agreement raises the confidence, disagreement lowers it. */
function combine<T>(model: FieldSuggestion<T> | undefined, rules: FieldSuggestion<T> | undefined, same = (a: T, b: T) => a === b): FieldSuggestion<T> | undefined {
  if (!model) return rules;
  if (!rules) return model;
  if (same(model.value, rules.value)) return { ...model, confidence: Math.min(0.95, Math.max(model.confidence, rules.confidence) + 0.05) };
  return { ...model, confidence: Math.round(model.confidence * 0.7 * 100) / 100, note: `Regeln fanden ${String(rules.value)}` };
}

const compactText = (s: string) => s.toUpperCase().replace(/\s+/g, "");

/**
 * Merge of model and rule fields plus the checks. Exported for tests (the model part is the mapped LLM output or
 * empty when the model didn't run).
 */
export function finishExtraction(
  text: string,
  model: ImportFields,
  modelHints: TaxHints | null,
  ctx: ImportPromptContext & { smallBusinessAt?: (date: string | undefined) => boolean },
): { fields: ImportFields; warnings: string[]; itemsMatchTotals: boolean; fallbackItems: ImportItem[] | null } {
  const warnings: string[] = [];
  // storno / correction: the rules read its (negative) amounts as positive ones, like credit notes store them
  const sh = stornoHints(text, model.number?.value ?? extractWithRules(text, { ownUid: ctx.ownUid }).fields.supplierInvoiceNumber?.value);
  const modelStorno = model.kind?.value === "credit_note";
  // a negative grand total on its own line (not "Summe Positionen 5.860,00" followed by an adjustment "-1.198,00")
  const rulesNegative = /(gesamtbetrag|rechnungsbetrag|gesamtsumme|endbetrag|zahlbetrag|summe\s+brutto|brutto\s+gesamt|total)[^\n]*?[ \t€(:][-−–] ?\d/i.test(text);
  const storno = modelStorno || sh.storno || rulesNegative;
  const rules = extractWithRules(storno ? stripMinus(text) : text, { ownName: ctx.ownName, ownUid: ctx.ownUid, ownIban: ctx.ownIban }).fields;
  let fields: ImportFields = { ...model };

  // number: verbatim; a model number that isn't in the text is suspicious
  if (storno) {
    const agree = modelStorno && (sh.storno || rulesNegative);
    fields.kind = {
      value: "credit_note",
      confidence: agree ? 0.95 : modelStorno ? Math.min(model.kind!.confidence, 0.7) : 0.75,
      source: modelStorno ? "llm" : "rules",
      note: modelStorno && !agree ? "nur vom Modell erkannt" : !modelStorno ? "Storno-Hinweis im Text" : undefined,
    };
    // the cancelled invoice: verbatim in the text and not this document's own number
    const ownNumber = model.number?.value ?? rules.supplierInvoiceNumber?.value;
    const candidates = [model.referencedNumber, sh.referencedNumber ? { value: sh.referencedNumber, confidence: 0.75, source: "rules" as const } : undefined];
    const ref = candidates.find((r) => r && r.value !== ownNumber && compactText(text).includes(compactText(r.value)));
    if (ref) fields.referencedNumber = sh.referencedNumber && ref.value === sh.referencedNumber && ref.source === "llm" ? { ...ref, confidence: 0.95 } : ref;
    else delete fields.referencedNumber;
    if (!fields.referencedNumber) warnings.push("Storno erkannt, aber keine Nummer der stornierten Rechnung – Rechnung wählen oder als eigenständige Gutschrift übernehmen");
  } else {
    fields.kind = { value: "invoice", confidence: model.kind?.confidence ?? 0.7, source: model.kind ? "llm" : "rules" };
    delete fields.referencedNumber;
  }
  fields.number = combine(model.number, rules.supplierInvoiceNumber);
  if (fields.number && !compactText(text).includes(compactText(fields.number.value))) {
    fields.number = { ...fields.number, confidence: Math.min(fields.number.confidence, 0.4), note: "nicht wörtlich im PDF-Text gefunden" };
  }
  fields.issueDate = combine(model.issueDate, rules.issueDate);
  fields.dueDate = combine(model.dueDate, rules.dueDate);
  if (fields.dueDate && fields.issueDate && fields.dueDate.value < fields.issueDate.value) {
    fields.dueDate = { ...fields.dueDate, confidence: 0.3, note: "liegt vor dem Rechnungsdatum" };
  }

  // a subject or service period the model filled in although the PDF has none: a 4B model likes to repeat the first
  // line item as the subject and the issue date as the service date
  const textLower = text.toLowerCase();
  const items0 = model.items?.value ?? [];
  const subject = fields.title ? compactText(fields.title.value) : "";
  if (
    fields.title &&
    (!compactText(text).includes(subject) || items0.some((i) => compactText(i.title) === subject) || /^(RECHNUNG|INVOICE|FAKTURA|HONORARNOTE)\W*$/.test(subject))
  ) {
    delete fields.title;
  }
  if ((fields.servicePeriodStart || fields.servicePeriodEnd) && !/leistung|liefer|zeitraum|period|ausgeführt/.test(textLower)) {
    delete fields.servicePeriodStart;
    delete fields.servicePeriodEnd;
  }

  // totals: model, else the rules' gross and tax table
  let totals = model.totals;
  const rulesGross = rules.grossCents?.value;
  if (!totals && (rulesGross != null || rules.taxLines)) {
    const taxLines = [...(rules.taxLines?.value ?? [])].sort((a, b) => b.taxRateBp - a.taxRateBp);
    const net = taxLines.length ? taxLines.reduce((s, r) => s + r.netCents, 0) : null;
    const tax = taxLines.length ? taxLines.reduce((s, r) => s + r.taxCents, 0) : null;
    totals = { value: { netCents: net, taxCents: tax, grossCents: rulesGross ?? (net != null && tax != null ? net + tax : null), taxLines }, confidence: 0.6, source: "rules" };
  } else if (totals && rulesGross != null && totals.value.grossCents != null) {
    totals = totals.value.grossCents === rulesGross
      ? { ...totals, confidence: Math.min(0.95, totals.confidence + 0.05) }
      : { ...totals, confidence: Math.round(totals.confidence * 0.7 * 100) / 100, note: `Regeln fanden Gesamtbetrag ${(rulesGross / 100).toFixed(2)}` };
  }
  if (totals) {
    // internal consistency: net + tax = gross, the breakdown sums to the totals
    const t = { ...totals.value };
    if (t.grossCents == null && t.netCents != null && t.taxCents != null) t.grossCents = t.netCents + t.taxCents;
    if (t.taxCents == null && t.netCents != null && t.grossCents != null) t.taxCents = t.grossCents - t.netCents;
    if (t.netCents == null && t.grossCents != null && t.taxCents != null) t.netCents = t.grossCents - t.taxCents;
    if (!t.taxLines.length && t.netCents != null && t.taxCents === 0) t.taxLines = [{ taxRateBp: 0, netCents: t.netCents, taxCents: 0, grossCents: t.netCents }];
    totals = { ...totals, value: t };
    if (t.netCents != null && t.taxCents != null && t.grossCents != null && t.netCents + t.taxCents !== t.grossCents) {
      warnings.push("Summen auf dem PDF: Netto + USt. ergibt nicht den Gesamtbetrag – bitte prüfen");
      totals = { ...totals, confidence: Math.min(totals.confidence, 0.4) };
    }
    fields.totals = totals;
  } else delete fields.totals;

  // client: our own data never; country from the UID
  const grounded = groundClient(fields, text, ctx);
  fields = grounded.fields;
  if (grounded.dropped.includes("clientName")) warnings.push("Das Modell hat die eigenen Firmendaten als Kunden gelesen – Kundendaten bitte eintragen");
  const uid = fields.clientUid?.value;
  if (uid) {
    const check = checkUid(uid);
    if (check === "invalid") fields.clientUid = { ...fields.clientUid!, confidence: 0.3, note: "UID-Format oder Prüfziffer ungültig" };
    const fromUid = uidCountry(uid);
    if (fromUid && !fields.clientCountry) fields.clientCountry = { value: fromUid, confidence: 0.8, source: "rules", note: "aus der UID" };
    else if (fromUid && fields.clientCountry && fields.clientCountry.value !== fromUid) {
      fields.clientCountry = { ...fields.clientCountry, confidence: 0.4, note: `UID ist aus ${fromUid}` };
    }
  }
  if (!fields.clientCountry) fields.clientCountry = { value: "AT", confidence: 0.3, source: "rules", note: "angenommen" };

  // tax mode
  const rh = textHints(text);
  const hints: TaxHints = {
    reverseCharge: rh.reverseCharge || !!modelHints?.reverseCharge,
    smallBusiness: rh.smallBusiness || !!modelHints?.smallBusiness,
    thirdCountry: rh.thirdCountry || !!modelHints?.thirdCountry,
  };
  const taxMode = suggestTaxMode(hints, fields.totals?.value, { country: fields.clientCountry.value, uid: fields.clientUid?.value }, {
    smallBusiness: ctx.smallBusinessAt?.(fields.issueDate?.value) ?? false,
    ownUid: ctx.ownUid,
  });
  fields.taxMode = taxMode;
  if (taxMode.value === "EU_REVERSE_CHARGE" && !fields.clientUid) warnings.push("Reverse Charge ohne erkannte Kunden-UID – UID bitte ergänzen");

  // lines: only AT_DOMESTIC charges VAT; the stored rate of other modes is 0
  let items = fields.items;
  if (items && taxMode.value !== "AT_DOMESTIC") items = { ...items, value: items.value.map((i) => ({ ...i, taxRateBp: 0 })) };
  const printed = fields.totals?.value;
  let itemsMatchTotals = false;
  if (items && printed && printed.grossCents != null) {
    const cmp = compareTotals(items.value, taxMode.value, printed);
    itemsMatchTotals = cmp.matches;
    // deterministic repairs, each only taken when the totals then match exactly: quantities from the line totals,
    // adjustment lines after the item subtotal (both together, too)
    let repaired: { value: ImportItem[]; notes: string[]; warning: string } | null = null;
    if (!cmp.matches) {
      const q = fixQuantities(text, items.value);
      const qNote = q ? `Menge in Position ${q.changed.join(", ")} aus der Zeilensumme` : "";
      if (q && compareTotals(q.items, taxMode.value, printed).matches) {
        repaired = { value: q.items, notes: [qNote], warning: `${qNote} korrigiert – bitte prüfen` };
      } else if (!storno) {
        for (const base of q ? [q.items, items.value] : [items.value]) {
          const added = adjustmentLines(text, base, taxMode.value, printed);
          if (!added) continue;
          const first = base.length + 1;
          const which = added.length === 1 ? `Position ${first}` : `Positionen ${first}–${first + added.length - 1}`;
          const notes = [...(base === q?.items ? [qNote] : []), `${which} aus Abzugszeile übernommen`];
          repaired = {
            value: [...base, ...added],
            notes,
            warning: `${notes.join("; ")} (${added.map((a) => a.title).join("; ")}) – bitte prüfen`,
          };
          break;
        }
      }
    }
    if (cmp.matches) items = { ...items, confidence: Math.max(items.confidence, 0.85) };
    else if (repaired) {
      items = { ...items, value: repaired.value, confidence: 0.6, note: repaired.notes.join("; ") };
      itemsMatchTotals = true;
      warnings.push(repaired.warning);
    } else {
      items = { ...items, confidence: Math.min(items.confidence, 0.45), note: "Positionen ergeben nicht die Summen des PDFs" };
      warnings.push(
        `Die Positionen ergeben ${(cmp.computed.grossCents / 100).toFixed(2).replace(".", ",")} € brutto statt ${(printed.grossCents / 100).toFixed(2).replace(".", ",")} € laut PDF – Positionen prüfen oder „Eine Zeile je Steuersatz“ verwenden`,
      );
    }
  }
  if (items) fields.items = items;
  else delete fields.items;
  const fallback = printed ? fallbackItems(printed, taxMode.value, fields.number?.value, fields.kind?.value, fields.referencedNumber?.value) : null;
  if (!items && !fallback) warnings.push("Weder Positionen noch Summen erkannt – Positionen bitte von Hand erfassen");

  // paid (a storno isn't paid; it settles its invoice)
  const paidRule = storno ? null : paidHint(text);
  if (storno) delete fields.paid;
  if (!fields.paid && paidRule) fields.paid = { value: paidRule, confidence: 0.6, source: "rules" };
  else if (fields.paid && !fields.paid.value.paidAt && paidRule?.paidAt) fields.paid = { ...fields.paid, value: { paid: true, paidAt: paidRule.paidAt } };

  for (const k of Object.keys(fields) as (keyof ImportFields)[]) if (!fields[k]) delete fields[k];
  return { fields, warnings, itemsMatchTotals, fallbackItems: fallback };
}

export async function analyzeImport(input: ImportAnalyzeInput): Promise<ImportAnalyzeOutput> {
  const tools = input.tools ?? defaultTools;
  const { settings, signal } = input;
  const started = performance.now();
  const timings: NonNullable<ImportExtraction["timings"]> = {};
  const warnings: string[] = [];
  const checkAborted = () => {
    if (signal?.aborted) throw new AbortedError();
  };

  let text = "";
  let textSource: TextSource | null = null;
  let pageCount: number | undefined;
  let t = performance.now();
  try {
    const layer = await tools.pdfText(input.file, signal);
    if (layer) {
      pageCount = layer.pageCount;
      const joined = layer.pages.join("\n\n").trim();
      if (meaningfulText(joined)) {
        text = joined;
        textSource = "pdf_text";
      }
    }
  } catch (err) {
    if (err instanceof AbortedError) throw err;
    warnings.push(`PDF-Text konnte nicht gelesen werden: ${(err as Error).message}`);
  }
  timings.text = elapsed(t);
  checkAborted();

  if (!textSource) {
    // scanned invoice: OCR
    t = performance.now();
    const ocr = await tools.ocr(input.file, settings.ocrEngine, signal);
    timings.ocr = elapsed(t);
    text = ocr.text.trim();
    textSource = ocr.source;
    pageCount = ocr.pageCount;
    warnings.push(...ocr.warnings);
  }
  checkAborted();
  const empty = (error: string): ImportAnalyzeOutput => ({
    status: "failed",
    textSource,
    text,
    model: "",
    error,
    result: { fields: {}, warnings, itemsMatchTotals: false, fallbackItems: null, pageCount, timings: { ...timings, total: elapsed(started) }, llmSkipped: true },
  });
  if (!text.trim()) return empty("Kein Text erkannt – PDF unlesbar?");

  let modelFields: ImportFields = {};
  let modelHints: TaxHints | null = null;
  let error = "";
  let llmSkipped = true;
  let model = "";
  if (settings.llmEnabled) {
    t = performance.now();
    let started = false;
    try {
      // text mode always (the PDF text or the OCR text); more context than receipts for long invoices
      const base = input.llamaConfig ?? llamaConfigFor({ ...settings, mode: "text" });
      const config = { ...base, contextSize: Math.max(base.contextSize, IMPORT_MIN_CONTEXT) };
      model = modelAlias(config.model);
      const out = await (input.llama ?? getLlamaLease()).run(
        "ocr",
        config,
        (server) => {
          started = true;
          model = server.model;
          if (server.startMs) timings.server = server.startMs;
          return extractInvoiceFields({
            baseUrl: server.baseUrl,
            apiKey: server.apiKey,
            model: server.model,
            text,
            context: input.context,
            signal,
            fetchFn: input.fetchFn,
          });
        },
        { signal },
      );
      modelFields = out.fields;
      modelHints = out.hints;
      llmSkipped = false;
    } catch (err) {
      if (signal?.aborted) throw new AbortedError();
      const e = started || err instanceof LlmError ? err : toLlmError(err);
      if (!(e instanceof LlmError)) throw e;
      error = e.message;
      warnings.push("Nur regelbasierte Erkennung (ohne Positionen und Kundendaten) – Felder bitte besonders sorgfältig prüfen");
    }
    timings.llm = elapsed(t);
  }

  const done = finishExtraction(text, modelFields, modelHints, { ...input.context, smallBusinessAt: input.smallBusinessAt });
  timings.total = elapsed(started);
  return {
    // a failed model step still leaves usable rule results: "analyzed" with the error shown
    status: "analyzed",
    textSource,
    text,
    model: settings.llmEnabled ? model : "",
    error,
    result: {
      fields: done.fields,
      warnings: [...warnings, ...done.warnings],
      itemsMatchTotals: done.itemsMatchTotals,
      fallbackItems: done.fallbackItems,
      pageCount,
      timings,
      llmSkipped,
    },
  };
}

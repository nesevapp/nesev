import { defaultVatTreatment, netFromGross, type VatTreatment } from "../../shared/expenses";
import type { AmountBasis, FieldSuggestion, ReceiptFields, TaxLineSuggestion } from "../../shared/receipts";
import { addDays } from "../../shared/dates";
import { GWG_LIMIT_CENTS } from "../../shared/assets";
import type { ExpenseCategoryKey } from "../../shared/expenses";
import {
  checkUid,
  DATE_PATTERN,
  IBAN_PATTERN,
  ibanFromMatch,
  normalizeIban,
  normalizeUid,
  parseAmountCents,
  parseDate,
  UID_PATTERN,
  uidCountry,
} from "./receipt-parse";

// Rule-based field extraction for (mostly Austrian) receipts and invoices. Works without any model, so the
// user gets partial results even when the model can't run; with a model it serves as a cross-check.

export interface RulesContext {
  /** our own UID / IBAN / company name (from settings), never the supplier's */
  ownUid?: string;
  ownIban?: string;
  ownName?: string;
  /** Kleinunternehmer: the GWG limit applies to the gross amount (no Vorsteuer) */
  smallBusiness?: boolean;
}

const rules = <T>(value: T, confidence: number): FieldSuggestion<T> => ({ value, confidence, source: "rules" });

/** amounts with exactly two decimals, e.g. "1.234,56", "1,234.56", "17,11", "-3,20" (not "3,5%" or "1,2kg") */
const AMOUNT_RE = /(?<![\d.,])-?\d{1,3}(?:[.\s]\d{3})*,\d{2}(?![\d%])|(?<![\d.,])-?\d{1,3}(?:,\d{3})*\.\d{2}(?![\d%])|(?<![\d.,])-?\d+[.,]\d{2}(?![\d%])/g;

const DAY_MONTH_RE = /^(?:0?[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])$/;

/**
 * "20.10" of a date: "20.10.2026", "20.10.26", "20.10. 2026", and without a year only where the wording says so
 * ("am 20.10.", "01.10. – 31.10."). "Summe 20.10" and "… beträgt 20.10." stay amounts.
 */
function isDatePart(before: string, match: string, after: string): boolean {
  if (/^\.\d/.test(after)) return true;
  if (!after.startsWith(".") || !DAY_MONTH_RE.test(match)) return false;
  return (
    /^\.\s(?:19|20)\d{2}(?!\d|[.,]\d)/.test(after) ||
    /^\.\s?(?:[-–—]|bis|und)\s?\d{1,2}\.\d{1,2}\./.test(after) ||
    /(?:\b(?:am|ab|vom|bis|seit)\s|\d\.\s?[-–—]\s?)$/i.test(before)
  );
}

export function amountsIn(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(AMOUNT_RE)) {
    const after = line.slice(m.index! + m[0].length);
    // a few characters are enough, and a long line stays linear
    const before = line.slice(Math.max(0, m.index! - 10), m.index!);
    if (after.trimStart().startsWith("%") || isDatePart(before, m[0], after)) continue;
    const cents = parseAmountCents(m[0]);
    if (cents != null) out.push(cents);
  }
  return out;
}

const RATE_RE = /(?<![\d,.])(\d{1,2})(?:[.,](\d{1,2}))?\s?%/g;
/** rates that may appear on receipts (AT rates plus common EU ones; validation flags non-AT rates) */
const KNOWN_RATES_BP = new Set([0, 500, 700, 900, 1000, 1300, 1900, 2000, 2100, 2200, 2300, 2400, 2500]);

const near = (a: number, b: number, tol = 2) => Math.abs(a - b) <= tol;
const taxOf = (net: number, rateBp: number) => Math.round((net * rateBp) / 10000);

/** Interprets the amounts of a tax-summary row ("A 10% 6,03 0,60 6,63", "zzgl. 20% USt 80,00"). */
function taxRow(rateBp: number, amounts: number[], gross?: number): Partial<TaxLineSuggestion> | null {
  for (let i = 0; i + 2 < amounts.length; i++) {
    const [a, b, c] = [amounts[i]!, amounts[i + 1]!, amounts[i + 2]!];
    if (near(a + b, c) && near(taxOf(a, rateBp), b, Math.max(2, a / 1000))) return { netCents: a, taxCents: b, grossCents: c };
  }
  if (amounts.length >= 2) {
    const [a, b] = amounts.slice(-2) as [number, number];
    if (near(taxOf(a, rateBp), b)) return { netCents: a, taxCents: b, grossCents: a + b };
    if (near(taxOf(b, rateBp), a)) return { netCents: b, taxCents: a, grossCents: a + b };
    // tax and gross
    if (b > a && near(taxOf(b - a, rateBp), a)) return { netCents: b - a, taxCents: a, grossCents: b };
    if (a > b && near(taxOf(a - b, rateBp), b)) return { netCents: a - b, taxCents: b, grossCents: a };
  }
  if (amounts.length >= 1) {
    const x = amounts[amounts.length - 1]!;
    // "Gesamt 120,00 inkl. 20 % MwSt." – the amount is the gross total
    if (gross != null && x === gross && rateBp > 0) return { ...netFromGross(gross, rateBp), grossCents: gross };
    return rateBp === 0 ? { taxCents: 0, ...(x ? { netCents: x } : {}) } : { taxCents: x };
  }
  return null;
}

const NET_TOTAL_RE = /\b(summe netto|netto(?:betrag|summe)?|zwischensumme|subtotal|sub-total|net amount|total net|total excl\.?(?: vat)?)\b/i;
const GROSS_STRONG_RE =
  /\b(zu zahlen|zahlbetrag|rechnungsbetrag|gesamtbetrag|endbetrag|endsumme|amount due|total due|grand total|balance due|total amount|bruttobetrag|gesamt brutto|summe brutto)\b/i;
const GROSS_WEAK_RE = /\b(gesamt|total|summe|brutto|betrag)\b/i;
const NOT_GROSS_RE = /(netto|\bnet\b|subtotal|sub-total|zwischensumme|exkl|excl|ohne\s+(ust|mwst)|rückgeld|rueckgeld|gegeben|\bbar\b|change)/i;
const RATE_ON_LINE = /\d\s?%/;
/** "Gesamt 120,00 inkl. 20 % MwSt." */
const INCLUSIVE_RE = /\b(inkl|incl|including|inklusive)\b/i;

function findGross(lines: string[]): FieldSuggestion<number> | undefined {
  let best: { cents: number; prio: number } | undefined;
  lines.forEach((line, i) => {
    const prio = GROSS_STRONG_RE.test(line) ? 2 : GROSS_WEAK_RE.test(line) ? 1 : 0;
    if (!prio || NOT_GROSS_RE.test(line) || (RATE_ON_LINE.test(line) && !INCLUSIVE_RE.test(line))) return;
    let amounts = amountsIn(line);
    // OCR sometimes puts the amount on the next line
    if (!amounts.length && lines[i + 1] && /^[^A-Za-z]*$/.test(lines[i + 1]!)) amounts = amountsIn(lines[i + 1]!);
    const cents = amounts[amounts.length - 1];
    if (cents == null || cents <= 0) return;
    if (!best || prio > best.prio || (prio === best.prio && cents > best.cents)) best = { cents, prio };
  });
  return best && rules(best.cents, best.prio === 2 ? 0.75 : 0.65);
}

function findNetTotal(lines: string[]): number | undefined {
  for (const line of lines) {
    if (!NET_TOTAL_RE.test(line) || RATE_ON_LINE.test(line)) continue;
    const amounts = amountsIn(line);
    if (amounts.length) return amounts[amounts.length - 1];
  }
  return undefined;
}

function findTaxLines(lines: string[], gross: number | undefined, netTotal: number | undefined) {
  const rows = new Map<number, Partial<TaxLineSuggestion>>();
  for (const line of lines) {
    if (/rabatt|skonto|discount|nachlass|ermäßigung/i.test(line)) continue;
    const rates = [...line.matchAll(RATE_RE)];
    if (rates.length !== 1) continue;
    const m = rates[0]!;
    const rateBp = Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
    if (!KNOWN_RATES_BP.has(rateBp) || rows.has(rateBp)) continue;
    // a tax keyword or a summary-table shape ("A 10% 6,03 0,60 6,63")
    const amounts = amountsIn(line);
    const isTaxLine = /\b(ust|mwst|mwst\.|vat|tax|steuer|ust\.|est)\b/i.test(line) || amounts.length >= 3;
    if (!isTaxLine) continue;
    const row = taxRow(rateBp, amounts, gross);
    if (row) rows.set(rateBp, row);
  }
  // "inkl. 20 % MwSt." without amounts → derive from the gross total
  if (!rows.size && gross) {
    const incl = /inkl\.?\s*(\d{1,2})\s?%/i.exec(lines.join("\n"));
    if (incl && KNOWN_RATES_BP.has(Number(incl[1]) * 100)) {
      const rateBp = Number(incl[1]) * 100;
      const { netCents, taxCents } = netFromGross(gross, rateBp);
      return { rows: [{ taxRateBp: rateBp, netCents, taxCents, grossCents: gross }], derived: true };
    }
  }

  const complete: TaxLineSuggestion[] = [];
  const single = rows.size === 1;
  for (const [taxRateBp, r] of rows) {
    let netCents = r.netCents;
    const taxCents = r.taxCents ?? 0;
    if (netCents == null && single) netCents = netTotal ?? (gross != null ? gross - taxCents : undefined);
    if (netCents == null) continue;
    complete.push({ taxRateBp, netCents, taxCents, grossCents: r.grossCents ?? netCents + taxCents });
  }
  return { rows: complete.sort((a, b) => a.taxRateBp - b.taxRateBp), derived: false };
}

const ISSUE_LABEL = /(rechnungsdatum|belegdatum|ausstellungsdatum|invoice date|date of issue|issue date|datum|date)\b/i;
const DUE_LABEL = /(fällig|faellig|zahlbar bis|due date|payment due|due on|zahlungsziel|fälligkeit|bis\s+\d)/i;
/** a period for something else than paying: exchange, return, guarantee, complaints, … */
const NOT_DUE =
  /refund|return|exchange|cancel|withdraw|warrant|guarantee|erstattung|umtausch|umgetauscht|retour|(?:rück|rueck|zurück|zurueck)(?:gabe|geb|gegeben|nahme|send|gesendet|tritt)|widerruf|widerspr|einspruch|garantie|gew(?:ä|ae)hrleist|kündig|storn|reklam|beanstand|mängel|einwend/i;
/** names the payment: decides where a part mentions both */
const PAYABLE =
  /zahlbar|zu (?:be)?zahlen|zahlungs(?:ziel|frist|kondition|bedingung|termin)|ohne abzug|(?<!\p{L})(?:netto|fällig|faellig|überweis|begleich|payable|due)/iu;
/** sentences, clauses, brackets; not at the "." or "," of a date ("3. Oktober 2026", "October 3, 2026") */
const PARTS = /(?<=\.\d{1,2}\.\d{2})[.,;]\s|(?<!\b\d{1,2})[.,;!?]\s|\s[-–—|/·]\s|\s?[•()]\s?/;
const PERIOD_START = /^(?:innerhalb|binnen|within|bis)\b/i;

/**
 * The lines without periods that aren't for paying. A part that starts with a period belongs to the one before, also on
 * the previous line ("Umtausch nur mit Kassenbon⏎innerhalb von 14 Tagen"), unless that ended the sentence.
 */
function paymentTerms(lines: string[]): string[] {
  let other = false;
  return lines.map((line) => {
    const parts = line.split(PARTS);
    const kept = parts.filter((part) => {
      other = !PAYABLE.test(part) && (NOT_DUE.test(part) || (other && PERIOD_START.test(part)));
      return !other;
    });
    if (/[.!?]$/.test(line)) other = false;
    return kept.length === parts.length ? line : kept.join("\n");
  });
}
const NOT_ISSUE = /(fällig|faellig|due|leistung|liefer|zeitraum|period|zahlbar|gültig|valid|geburts|seit)/i;

function datesIn(line: string): string[] {
  return [...line.matchAll(DATE_PATTERN)].map((m) => parseDate(m[0])).filter((d): d is string => !!d);
}

function findDates(lines: string[]) {
  let issueDate: FieldSuggestion<string> | undefined;
  let dueDate: FieldSuggestion<string> | undefined;
  const terms = paymentTerms(lines);
  for (const [i, line] of lines.entries()) {
    const dates = datesIn(line);
    if (!dates.length) continue;
    const due = DUE_LABEL.test(terms[i]!) ? datesIn(terms[i]!).at(-1) : undefined;
    if (!dueDate && due) dueDate = rules(due, 0.7);
    else if (!issueDate && ISSUE_LABEL.test(line) && !NOT_ISSUE.test(line)) issueDate = rules(dates[0]!, 0.75);
  }
  if (!issueDate) {
    const first = lines.find((l) => !NOT_ISSUE.test(l) && datesIn(l).length);
    if (first) issueDate = rules(datesIn(first)[0]!, 0.55);
  }
  if (!dueDate && issueDate) {
    const days = /(?:innerhalb|within|binnen)\s+(?:von\s+)?(\d{1,3})\s+(?:tagen|days)/i.exec(terms.join("\n"));
    if (days) dueDate = rules(addDays(issueDate.value, Number(days[1])), 0.5);
  }
  return { issueDate, dueDate };
}

const INVOICE_NO_RE =
  /(?:rechnungs?[-\s]?(?:nr|nummer|no)|rechnung\s+(?:nr|no)|rg\.?[-\s]?nr|re[-\s]?nr|beleg[-\s]?(?:nr|nummer)|invoice\s*(?:no|number|nr|#)|invoice\s*id|document\s*(?:no|number)|bon(?:[-\s]?nr)?|quittung\s*nr)\.?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-/._]{0,30})/i;

function findInvoiceNumber(lines: string[]): FieldSuggestion<string> | undefined {
  for (const line of lines) {
    const m = INVOICE_NO_RE.exec(line);
    if (m && /\d/.test(m[1]!)) {
      const value = m[1]!.replace(/[.:]+$/, "");
      return rules(value, /^bon/i.test(m[0]) ? 0.5 : 0.75);
    }
  }
  return undefined;
}

const CUSTOMER_CONTEXT = /(kunde|customer|bill to|billed to|rechnungsempfänger|rechnungsadresse|empfänger|ihre uid|your vat|client|an:)/i;
const UID_LABEL = /(uid|ust-?id|ust\.?-?idnr|vat|mwst|tax\s?id|steuer)/i;

/** "Übergang der Steuerschuld auf den Leistungsempfänger", "customer to account for VAT": a note, no customer block */
const TAX_LIABILITY_NOTE = new RegExp(
  [
    // up to the person in the same sentence (a "." after a short word is an abbreviation), not past the label of a number
    String.raw`steuerschuld(?:(?!\buid|ust-?\s?id|steuer-?\s?(?:id|nr|nummer)|ident|\bvat)(?:[^:;!?.]|(?<!\p{L}{4})\.)){0,100}?\b(?:de[nmrs]|beim|vom)\s(?:leistungs|rechnungs)?(?:empfänger|kunde)\p{L}{0,3}`,
    String.raw`(?:leistungs|rechnungs)?(?:empfänger|kunde)\p{L}{0,3}\s(?:schuldet|geschuldet|abzuführen|zu\sentrichten|ist\s(?:der\s)?steuerschuldner)`,
    String.raw`(?:vat|tax|reverse[\s-]?charge)\b[^:;.]{0,60}?\bby\sthe\s(?:customer|client)`,
    String.raw`(?:customer|client)\s(?:to|must|shall|is\sliable\sto)\s(?:account|pay)`,
  ].join("|"),
  "giu",
);

/** "… auf den Kunden ATU12345675": the customer's number even within such a note */
const AFTER_CUSTOMER = /(?:empfänger|kunde)\p{L}{0,3}\W{0,3}$/iu;

function findUid(lines: string[], ownUid: string) {
  // blanked over the joined lines, since the note may wrap
  const context = lines
    .join("\n")
    .replace(TAX_LIABILITY_NOTE, (note) => note.replace(/[^\n]/g, ""))
    .split("\n");
  const candidates: { uid: string; score: number }[] = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(UID_PATTERN)) {
      const uid = normalizeUid(m[0]);
      if (uid === ownUid || checkUid(uid) === "invalid") continue;
      let score = 1 - i / Math.max(lines.length, 1) / 2;
      if (UID_LABEL.test(line)) score += 1;
      const before = line.slice(Math.max(0, m.index! - 20), m.index!);
      if (CUSTOMER_CONTEXT.test(`${context[i - 1] ?? ""} ${context[i]}`) || AFTER_CUSTOMER.test(before)) score -= 2;
      candidates.push({ uid, score });
    }
  });
  const best = candidates.sort((a, b) => b.score - a.score)[0];
  if (!best || best.score < 0) return undefined;
  return rules(best.uid, best.score > 1 ? 0.8 : 0.6);
}

function findIban(text: string, ownIban: string): FieldSuggestion<string> | undefined {
  for (const m of text.toUpperCase().matchAll(IBAN_PATTERN)) {
    const iban = ibanFromMatch(m[0]);
    if (iban && iban !== ownIban) return rules(iban, 0.85);
  }
  return undefined;
}

const LEGAL_FORM = /\b(gmbh|ges\.?m\.?b\.?h|ag|og|kg|e\.\s?u\.|eu|ltd\.?|limited|inc\.?|llc|se|s\.a\.|s\.r\.l\.|b\.v\.|plc|gbr|kft|s\.p\.a\.|sp\. z o\.o\.)(?=$|[\s,.])/i;
const NOT_NAME = /^(rechnung|invoice|tax invoice|receipt|beleg|kassabon|kassenbon|quittung|bon|lieferschein|gutschrift|credit note|seite|page|original|kopie|copy)\b/i;

/** contact and number lines; whole words only ("Hotel" and "Telekom" contain "tel") */
const CONTACT_RE =
  /[:@]|www\.|(?<!\p{L})(?:(?:tel(?:ef(?:on(?:isch)?|ax)?|ephone|ekopie)?|fax|uid|iban)(?:nr|nummer)?(?!\p{L})|(?:uid|iban)\p{L}{2,3}\d)|\d{4,}/iu;

function findSupplierName(lines: string[], ownName: string): FieldSuggestion<string> | undefined {
  const head = lines.slice(0, 10).filter((l) => l.length >= 3 && l.length <= 80);
  const own = ownName.trim().toLowerCase();
  const usable = (l: string) =>
    !NOT_NAME.test(l) &&
    /[A-Za-zÄÖÜäöü]{3}/.test(l) &&
    !datesIn(l).length &&
    !CONTACT_RE.test(l) &&
    !(own && l.toLowerCase().includes(own));
  const legal = head.find((l) => LEGAL_FORM.test(l) && usable(l));
  if (legal) return rules(legal.replace(/\s{2,}.*/, "").trim(), 0.65);
  const first = head.find(usable);
  return first ? rules(first.replace(/\s{2,}.*/, "").trim(), 0.4) : undefined;
}

function findCountry(text: string, uid?: string, iban?: string): FieldSuggestion<string> | undefined {
  const fromUid = uid ? uidCountry(uid) : null;
  if (fromUid) return rules(fromUid, 0.8);
  if (/\b(österreich|oesterreich|austria)\b/i.test(text) || /\bA-\d{4}\b/.test(text)) return rules("AT", 0.6);
  if (/\b(deutschland|germany)\b/i.test(text) || /\bD-\d{5}\b/.test(text)) return rules("DE", 0.55);
  if (/\b(ireland|irland)\b/i.test(text)) return rules("IE", 0.55);
  if (/\b(schweiz|switzerland|suisse)\b/i.test(text) || /\bCH-\d{4}\b/.test(text)) return rules("CH", 0.55);
  if (/\b(united states|usa|u\.s\.a\.)\b/i.test(text)) return rules("US", 0.5);
  if (iban) return rules(iban.slice(0, 2), 0.5);
  return rules("AT", 0.3);
}

function findCurrency(text: string): FieldSuggestion<string> | undefined {
  if (/\bEUR\b|€/.test(text)) return rules("EUR", 0.8);
  if (/\bUSD\b|US\$|\$\s?\d/.test(text)) return rules("USD", 0.7);
  if (/\bCHF\b/.test(text)) return rules("CHF", 0.7);
  if (/\bGBP\b|£/.test(text)) return rules("GBP", 0.7);
  return undefined;
}

const REVERSE_CHARGE_RE =
  /reverse[\s-]?charge|steuerschuldnerschaft|übergang der steuerschuld|uebergang der steuerschuld|art\.?\s*196|§\s*19\s*(abs|ustg)|autoliquidation|inversione contabile|vat to be accounted for by the recipient/i;
const IG_RE = /innergemeinschaftliche\s+lieferung|intra-?community\s+supply|art\.?\s*138|steuerfreie\s+ig/i;
const NO_VAT_RE = /kleinunternehmer|§\s*6\s*abs\.?\s*1\s*z\s*27|umsatzsteuerbefreit|nicht umsatzsteuerpflichtig|§\s*19\s*ustg\s*\(de\)/i;

function findTreatment(text: string, country: string | undefined, uid: string | undefined, taxLines: TaxLineSuggestion[]) {
  const hasTax = taxLines.some((l) => l.taxCents > 0);
  if (IG_RE.test(text) && country && country !== "AT") return rules<VatTreatment>("ig_acquisition", 0.75);
  if (REVERSE_CHARGE_RE.test(text)) return rules<VatTreatment>("reverse_charge", 0.8);
  if (NO_VAT_RE.test(text) && !hasTax) return rules<VatTreatment>("none", 0.7);
  if (!country || country === "AT") return rules<VatTreatment>("domestic", hasTax ? 0.75 : 0.55);
  return rules(defaultVatTreatment(country, uid), 0.5);
}

// Unambiguous trade / supplier terms: checked first, and at 0.7 they override the model's category unless the
// model reports ≥ 0.9 (see mergeFields).
// KFZ comes before the trades so "KFZ-Werkstätte Reparatur" stays KFZ.
const STRONG_CATEGORY_KEYWORDS: [ExpenseCategoryKey, RegExp][] = [
  ["kfz", /tankstelle|kfz[\s-]?(werkst|reparatur|service)|autowerkst|autohaus|reifen(wechsel|service|händler)|pickerl|§\s*57a|vignette/i],
  ["beratung", /steuerberat|wirtschaftstreuhand|rechtsanw|notariat|bilanzbuchhalt|lohnverrechnung/i],
  [
    "instandhaltung",
    /elektriker|elektroinstall|elektrotechni|elektromeister|elektro-?(betrieb|arbeiten|service)|installateur|installationsbetrieb|sanitär|haustechnik|heizungs?(technik|bau|service|wartung|tausch)|klima(technik|service|anlage)|tischlerei|schlosserei|malermeister|maler(betrieb|arbeiten)|anstreicher|glaserei|spenglerei|dachdecker|fliesenleger|bodenleger|reparatur|(?<!software-?)wartung|instandhaltung|instandsetzung|störungsbehebung|service-?techniker|service techniker|monteur|montagearbeiten|regiestunde|regiebericht/i,
  ],
  ["svs", /\bsvs\b|sozialversicherung der selbständigen/i],
];

// Leasing: a car has its own category (no input VAT), anything else is rent. An instalment is checked before the other
// terms (the receipt may also say KFZ-Service or Notebook); a contract number alone isn't, workshops print it too.
const LEASING_RATE = /leasing[\s-]?(raten?|entgelt|gebühr|zahlung|rechnung)|\b(monats)?rate\s[^\n]{0,30}leasing/i;
const LEASING = /leasing[\s-]?vertrag|(kfz|auto|pkw|fahrzeug|firmenwagen)[\s-]?leasing/i;
const CAR = /\b(kfz|pkw|lkw|autos?|autobank|autohaus|autoleasing|motorrad|kombi|firmenwagen|e-auto|kennzeichen|fahrgestell\p{L}*)(?!\p{L})|fahrzeug|volkswagen|[sš]koda|porsche|mercedes|toyota|\b(bmw|audi|tesla|vw|kia|hyundai|renault|dacia|opel|ford|peugeot|cupra|volvo|mazda|nissan|leaseplan|arval|ayvens)\b|kilometer(leistung|stand)/iu;
// Without a word for a car it may still be one ("Leasingrate Mai"): too weak to override the model.
const leasing = (text: string) => (CAR.test(text) ? rules<ExpenseCategoryKey>("kfz_leasing", 0.7) : rules<ExpenseCategoryKey>("miete", 0.45));

const CATEGORY_KEYWORDS: [ExpenseCategoryKey, RegExp][] = [
  ["bewirtung", /gasthaus|gasthof|restaurant|wirtshaus|café|cafe|kaffeehaus|pizzeria|bistro|heuriger|trattoria|tisch\s*\d|bewirtung|speisen|getränke/i],
  ["software_abos", /software|saas|subscription|abonnement|\babo\b|hosting|cloud|domain|license|lizenz|pro plan|monthly plan|github|google workspace|microsoft 365|adobe|notion|slack|figma/i],
  ["beratung", /steuerberat|wirtschaftstreuhand|rechtsanwalt|notar|kanzlei|buchhaltung|lohnverrechnung/i],
  ["telefon_internet", /\b(a1|magenta|drei|hot|yesss|spusu)\b|mobilfunk|internet|breitband|telefon/i],
  ["kfz", /tankstelle|diesel|super\s?95|benzin|\b(omv|bp|shell|eni|jet|turmöl)\b|vignette|parkgarage|parken|kfz|werkstätte|reifen/i],
  ["reise", /hotel|übernachtung|nächtigung|öbb|\b(oebb|westbahn|flug|flughafen|airline|ryanair|taxi|uber|bolt|bahn|zugticket)\b/i],
  ["instandhaltung", /elektro|tischler|maler|handwerk|arbeitszeit|arbeitsstunde|anfahrt/i],
  ["buero", /büro|buero|papier|druckerpapier|toner|kuvert|ordner|kugelschreiber|libro|pagro|thalia|post\.at|porto|briefmarke/i],
  ["hardware_gwg", /notebook|laptop|monitor|bildschirm|tastatur|maus|smartphone|iphone|ipad|macbook|ssd|festplatte|mediamarkt|saturn|cyberport|apple store/i],
  ["fortbildung", /seminar|schulung|kurs|workshop|konferenz|conference|fachbuch|buch|weiterbildung|ticket.*(konferenz|conference)/i],
  ["werbung", /werbung|inserat|google ads|facebook ads|meta ads|linkedin ads|flyer|visitenkarten|druckerei|marketing/i],
  ["versicherung", /versicherung|polizze|prämie|uniqa|generali|allianz|wiener städtische|zurich|grawe/i],
  ["svs", /\bsvs\b|sozialversicherung der selbständigen/i],
  ["bankgebuehren", /kontoführung|kontofuehrung|bankgebühr|spesen|paypal fee|stripe fee|transaktionsgebühr/i],
  ["provisionen", /provisions?(abrechnung|rechnung|gutschrift)|vermittlungs(provision|gebühr|entgelt)|\bprovision\b/i],
  ["miete", /miete|coworking|büroraum/i], // before the next one: rent usually includes Betriebskosten
  ["betriebskosten", /betriebskosten|hausverwaltung|stromrechnung|energiekosten|fernwärme|erdgas/i],
  ["wareneinkauf", /wareneinkauf|großhandel|metro|material|lieferung von waren/i],
];

const LEGAL_FORM_END = /[\s,]+(?:e\.?\s?u\.?|gmbh(?: & co\.? kg)?|ges\.?\s?m\.?\s?b\.?\s?h\.?|flexco|og|kg|ag)$/i;

/** The text without our own name: "… Softwareentwicklung" in the recipient block says nothing about the purchase. */
function withoutOwnName(text: string, ownName: string): string {
  const name = ownName.trim();
  const short = name.replace(LEGAL_FORM_END, "");
  // often printed without the legal form; a single word ("Hotel GmbH") is too general for that
  const words = (/\s/.test(short) ? short : name).split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  return words[0] ? text.replace(new RegExp(`(?<!\\p{L})${words.join("\\s+")}(?!\\p{L})`, "giu"), " ") : text;
}

export function findCategory(receipt: string, ownName = ""): FieldSuggestion<ExpenseCategoryKey> | undefined {
  const text = withoutOwnName(receipt, ownName);
  if (LEASING_RATE.test(text)) return leasing(text);
  for (const [key, re] of STRONG_CATEGORY_KEYWORDS) if (re.test(text)) return rules(key, 0.7);
  if (LEASING.test(text)) return leasing(text);
  for (const [key, re] of CATEGORY_KEYWORDS) if (re.test(text)) return rules(key, 0.45);
  return undefined;
}

/**
 * Hardware above the GWG limit (§ 13 EStG: Anschaffungskosten > 1.000 € net, gross for Kleinunternehmer) can't be
 * expensed at once: suggest "anlagen" (capitalized, AfA) instead of "hardware_gwg". The receipt's largest
 * tax-table row stands in for the item (without a table: the total, which is net when there is no VAT).
 */
export function gwgOrAsset(
  category: FieldSuggestion<ExpenseCategoryKey> | undefined,
  rows: { netCents: number; grossCents: number }[],
  grossCents: number | undefined,
  smallBusiness: boolean,
): FieldSuggestion<ExpenseCategoryKey> | undefined {
  if (category?.value !== "hardware_gwg") return category;
  const cost = rows.length ? Math.max(...rows.map((r) => (smallBusiness ? r.grossCents : r.netCents))) : (grossCents ?? 0);
  if (cost <= GWG_LIMIT_CENTS) return category;
  return { ...category, value: "anlagen", note: "über der GWG-Grenze (1.000 €): Anlagegut, AfA über die Nutzungsdauer" };
}

/** Rule-based extraction from receipt text. */
export function extractWithRules(text: string, ctx: RulesContext = {}): { fields: ReceiptFields; warnings: string[] } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const ownUid = ctx.ownUid ? normalizeUid(ctx.ownUid) : "";
  const ownIban = ctx.ownIban ? normalizeIban(ctx.ownIban) : "";
  const fields: ReceiptFields = {};
  const warnings: string[] = [];

  fields.supplierName = findSupplierName(lines, ctx.ownName ?? "");
  fields.supplierUid = findUid(lines, ownUid);
  fields.iban = findIban(text, ownIban);
  fields.supplierCountry = findCountry(text, fields.supplierUid?.value, fields.iban?.value);
  fields.supplierInvoiceNumber = findInvoiceNumber(lines);
  Object.assign(fields, findDates(lines));
  fields.currency = findCurrency(text);
  fields.grossCents = findGross(lines);

  const { rows, derived } = findTaxLines(lines, fields.grossCents?.value, findNetTotal(lines));
  if (rows.length) fields.taxLines = rules(rows, derived ? 0.45 : 0.7);
  // without an explicit total, the tax table's sum is the best guess
  if (!fields.grossCents && rows.length) fields.grossCents = rules(rows.reduce((s, r) => s + r.grossCents, 0), 0.5);
  fields.vatTreatment = findTreatment(text, fields.supplierCountry?.value, fields.supplierUid?.value, rows);
  fields.category = gwgOrAsset(findCategory(text, ctx.ownName), rows, fields.grossCents?.value, ctx.smallBusiness ?? false);

  for (const k of Object.keys(fields) as (keyof ReceiptFields)[]) if (!fields[k]) delete fields[k];
  return { fields, warnings };
}

// --- amount basis (gross or net entry) ----------------------------------------------------------------

const DATE_ON_LINE = /\b\d{1,2}\.\d{1,2}\.\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/;
const RATE_TABLE_RE = /\b(ust|mwst|vat|ust\.?|steuer)\b.*\d\s?%|\d\s?%.*\b(ust|mwst|vat)\b/i;
const NET_CUE_RE = /\b(zzgl|zuzüglich|zuzueglich|exkl|excl|excluding|plus\s+(?:\d+\s?%\s+)?(?:ust|mwst|vat))\b/i;
const GROSS_CUE_RE = /\b(inkl|incl|inklusive|including|enthalten|enthaltene|darin|davon\s+(?:ust|mwst))\b/i;
const TILL_CUE_RE = /\b(registrierkasse|kassenbon|kassa|bankomat|kartenzahlung|rückgeld|rueckgeld|gegeben|bar\b|beleg-?nr|kassen-?id)/i;

/**
 * Whether the receipt's amounts are best entered gross (till receipts: item prices include VAT) or net
 * (invoices: net items plus VAT). Arithmetic first: the item lines above the first total/tax line add up to
 * either the net or the gross total. Otherwise wording ("zzgl." / "inkl.", cash-register terms). Only for
 * receipts with VAT; reverse charge, ig. Erwerb and receipts without VAT have no difference.
 */
export function detectAmountBasis(text: string, fields: ReceiptFields): FieldSuggestion<AmountBasis> | undefined {
  const treatment = fields.vatTreatment?.value;
  if (treatment && treatment !== "domestic" && treatment !== "import") return undefined;
  const rows = fields.taxLines?.value ?? [];
  const net = rows.reduce((s, r) => s + r.netCents, 0);
  const gross = fields.grossCents?.value ?? rows.reduce((s, r) => s + r.grossCents, 0);
  if (!rows.length || net <= 0 || gross <= net) return undefined;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // the first total or tax line with an amount (not a column header like "Menge Einzelpreis Gesamt"), or a bare
  // total without a label (till receipts often print "91.10" alone and "Summe" elsewhere)
  const isTotal = (l: string) => {
    const amounts = amountsIn(l);
    if (!amounts.length) return false;
    if (NET_TOTAL_RE.test(l) || GROSS_STRONG_RE.test(l) || GROSS_WEAK_RE.test(l) || RATE_TABLE_RE.test(l)) return true;
    return amounts.length === 1 && !/\p{L}/u.test(l) && (amounts[0] === gross || amounts[0] === net);
  };
  const end = lines.findIndex(isTotal);
  const items = (end < 0 ? [] : lines.slice(0, end))
    .filter((l) => !DATE_ON_LINE.test(l))
    .map((l) => amountsIn(l).at(-1))
    .filter((a): a is number => a != null && a > 0);
  if (items.length) {
    const sum = items.reduce((s, a) => s + a, 0);
    const tolerance = Math.max(2, items.length);
    if (Math.abs(sum - net) <= tolerance) return { ...rules<AmountBasis>("net", 0.85), note: "Positionen ergeben die Nettosumme" };
    if (Math.abs(sum - gross) <= tolerance) return { ...rules<AmountBasis>("gross", 0.85), note: "Positionen ergeben die Bruttosumme" };
  }
  const netCue = NET_CUE_RE.test(text);
  const grossCue = GROSS_CUE_RE.test(text);
  if (netCue && !grossCue) return { ...rules<AmountBasis>("net", 0.65), note: "„zuzüglich USt“ auf dem Beleg" };
  if (grossCue && !netCue) return { ...rules<AmountBasis>("gross", 0.65), note: "„inklusive USt“ auf dem Beleg" };
  if (TILL_CUE_RE.test(text)) return { ...rules<AmountBasis>("gross", 0.55), note: "Kassenbon" };
  return undefined;
}

// --- repairing a misread tax table on gross receipts ---------------------------------------------------

/** Rows add up (net + tax = gross, tax fits the rate) and their gross sum is the total. */
export function taxLinesConsistent(rows: TaxLineSuggestion[], grossCents: number | undefined): boolean {
  const rowsOk = rows.every(
    (r) =>
      near(r.netCents + r.taxCents, r.grossCents) &&
      near(taxOf(r.netCents, r.taxRateBp), r.taxCents, Math.max(2, Math.abs(r.netCents) / 500)),
  );
  const sum = rows.reduce((s, r) => s + r.grossCents, 0);
  return rowsOk && (grossCents == null || near(sum, grossCents, 2 * rows.length));
}

/**
 * A till receipt (gross basis) whose tax lines don't add up – typically the model mixed up the Brutto/Netto/USt
 * columns of the tax table or OCR garbled them. Looks for exactly one gross amount per rate, among the amounts on
 * the table rows of that rate and the model's own values for it, that together make the receipt total; net and tax
 * then follow from the rate. Returns nothing unless that combination is unique.
 */
export function repairGrossTaxLines(text: string, fields: ReceiptFields): TaxLineSuggestion[] | undefined {
  const rows = fields.taxLines?.value ?? [];
  const total = fields.grossCents?.value;
  const rates = [...new Set(rows.map((r) => r.taxRateBp))].filter((bp) => bp > 0);
  if (!total || !rates.length || rates.length > 3 || rates.length !== rows.length || taxLinesConsistent(rows, total)) {
    return undefined;
  }

  const candidates = new Map<number, Set<number>>(rates.map((bp) => [bp, new Set<number>()]));
  for (const r of rows) for (const v of [r.grossCents, r.netCents]) if (v > 0) candidates.get(r.taxRateBp)!.add(v);
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.includes("%")) continue;
    // the rate of a table row: its first whole number that is one of the rates ("10 1% 69.60 …", "B 20% 8,73 …")
    const rate = [...raw.matchAll(/(?<![\d.,])(\d{1,2})(?![\d.,])/g)].map((m) => Number(m[1]) * 100).find((bp) => candidates.has(bp));
    if (rate == null) continue;
    for (const a of amountsIn(raw)) if (a > 0) candidates.get(rate)!.add(a);
  }

  const solutions = new Map<string, number[]>();
  const search = (i: number, picked: number[], sum: number) => {
    if (solutions.size > 1) return;
    if (i === rates.length) {
      if (near(sum, total, rates.length)) solutions.set(picked.join(","), picked);
      return;
    }
    for (const g of candidates.get(rates[i]!)!) if (sum + g <= total + rates.length) search(i + 1, [...picked, g], sum + g);
  };
  search(0, [], 0);
  if (solutions.size !== 1) return undefined;
  const [gross] = [...solutions.values()];
  return rates.map((taxRateBp, i) => ({ taxRateBp, grossCents: gross![i]!, ...netFromGross(gross![i]!, taxRateBp) }));
}

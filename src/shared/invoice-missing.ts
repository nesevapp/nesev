// Mails that only confirm an order or a payment, or announce an invoice that has to be fetched from the supplier's website.
// The text comes from strangers: every quantifier is bounded and every sentence has a maximum length.

// --- amounts ------------------------------------------------------------------------------------------

/** dates, versions, IP addresses: "05.10.2026", "2026.10.05", "1.12.3" */
const DOTTED = /(?<![\d.])\d{1,4}(?:\.\d{1,4}){2,4}(?![\d,])/g;
const DAY_MONTH = String.raw`(?:0?[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.(?!\d)`;
/** "05.10.", "am 20.10.", "01.10. – 31.10.", "20.10. 2026", but "Summe 20.10." is an amount (as isDatePart in receipt-heuristics.ts) */
const SHORT_DATE = new RegExp(
  String.raw`(?<![\d.])(?:(?=0)${DAY_MONTH}|(?<=\b(?:am|ab|vom|bis|seit|und)\s|\.\s?[-–—]\s?)${DAY_MONTH}|${DAY_MONTH}(?=\s(?:19|20)\d{2}(?![\d.,])|\s?(?:[-–—]|bis|und)\s?\d{1,2}\.\d{1,2}\.))`,
  "gi",
);
const CURRENCY = String.raw`(?:€|\$|£|\b(?:EUR|Euro|USD|GBP|CHF)\b)`;
/** "€ 24", "24,00 EUR", "$1,299.00" */
const MONEY = new RegExp(String.raw`${CURRENCY}\s?\d|\d(?:,-)?\s?${CURRENCY}`, "i");
/** Without a currency only with two decimals, and not as a version, time, size or rate: "Summe 49,90". */
const DECIMAL = /(?<![\d.,:/-]|\bv|version )\d{1,7}(?:[.,]\d{3}){0,3}[.,]\d{2}(?![\d%]|[.,:/-]\d|\s?(?:%|(?:uhr|am|pm|h|[kmg]b)\b))/i;

export function hasAmount(text: string): boolean {
  return MONEY.test(text) || DECIMAL.test(text.replace(DOTTED, " ").replace(SHORT_DATE, " "));
}

// --- the mail is the invoice --------------------------------------------------------------------------

/** "Zahlung zur Rechnung RE-2026-17" only refers to one */
const NO_REFERENCE = String.raw`(?<!\b(?:zur|zu|für|for|paying|paid)\s(?:(?:ihre|ihrer|deine|deiner|die|der|your|the)\s)?)`;
const INVOICE_NUMBER = new RegExp(
  [
    // "Rechnungsnummer: RE-12", "Re.-Nr. 12", "Invoice #12"
    String.raw`${NO_REFERENCE}(?:(?:invoice|receipt|document|rechnungs?|beleg|dokument(?:en)?)[\s-]{0,3}(?:number|no\b|nr\b|num\b|nummer|id\b|#)|\b(?:re|rg|rechn)\.?[\s-]{0,2}nr\b)[\s.:#]{0,10}[a-z/_.-]{0,15}\d`,
    // "Rechnung: RE-2026-17", "Invoice 48812345", but not a year ("Rechnung 2026")
    String.raw`${NO_REFERENCE}(?:\b(?:invoice|receipt)|rechnung|beleg)(?:\s|:\s?)[a-z]{0,5}-?(?!20\d\d(?![\d/-]))\d{4,}`,
  ].join("|"),
  "iu",
);
const VAT = String.raw`(?:ust|mwst|umsatzsteuer|mehrwertsteuer|vat)`;
const RATE = String.raw`\d{1,2}(?:[.,]\d{1,2})?\s?%`;
const ANY_RATE = new RegExp(RATE, "g");
/** a line of its own for the VAT: "20 % USt. 0,40 €" */
const VAT_LINE = new RegExp(String.raw`^(?:(?:davon|inkl\.?|zzgl\.?|incl\.?|plus)\s)?(?:${RATE}\s)?${VAT}\b`, "i");
/** anywhere: "inkl. 10 % USt.", "0,83 € MwSt." */
const VAT_SHOWN = new RegExp(String.raw`(?:${RATE}|\d[.,]\d{2}\s?€?)\s?${VAT}\b|\b${VAT}\.?\s?(?:${RATE}|\d{1,6}[.,]\d{2})`, "i");
const UID = /\b(?:ATU\d{8}|(?:UID|USt-?Id|VAT\s(?:ID|No|number|reg))\b[^\n\d]{0,25}\d{6})/i;
const SAYS_INVOICE = /\b(?:gilt|dient)\s(?:(?:auch|zugleich|gleichzeitig)\s)?als\srechnung\b|\b(?:serves\sas|this\sis)\s(?:your|an|the)\s(?:tax\s)?invoice\b/i;

/** a VAT line alone is enough, but not in the confirmation of an order: shops show the VAT there too */
function isComplete(text: string, lines: string[], order: boolean): boolean {
  if (!hasAmount(text)) return false;
  return INVOICE_NUMBER.test(text) || (VAT_SHOWN.test(text) && UID.test(text)) || (!order && hasVatLine(lines));
}

const hasVatLine = (lines: string[]) => lines.some((l) => VAT_LINE.test(l) && hasAmount(l.replace(ANY_RATE, " ")));

/** number, VAT and the supplier's UID: the invoice itself, whatever its footer says about the account */
const hasEverything = (text: string, lines: string[]) =>
  hasAmount(text) && INVOICE_NUMBER.test(text) && UID.test(text) && (VAT_SHOWN.test(text) || hasVatLine(lines));

/** "Dies ist keine Rechnung", "This is not a VAT invoice" */
const NO_INVOICE =
  /\b(?:das|dies|mail|bestätigung|beleg|schreiben|dokument)\s(?:ist|gilt|dient)\s(?:noch\s)?(?:keine\s(?:gültige\s)?|nicht\sals\s)rechnung\b|\b(?:is|as)\snot\s(?:an?|your|the)\s(?:\w{1,10}\s)?invoice\b/i;
/** "Die Rechnung senden wir Ihnen mit der Lieferung", "Rechnung folgt", "the invoice will be sent separately" */
const INVOICE_FOLLOWS =
  /\brechnung\s(?:(?:senden|schicken|übermitteln)\swir|(?:erhalten|bekommen)\ssie|erhältst\sdu|bekommst\sdu|folgt)\b|\binvoice\s(?:will\s(?:follow|be\s(?:sent|emailed|issued))|follows)\b/i;

// --- the invoice is somewhere else --------------------------------------------------------------------

// Compounds count too ("Stromrechnung", "Zahlungsbeleg"), but not "Berechnung".
const RECHNUNG = String.raw`(?<!be|an|auf|ver|hoch)rechnung`;
/** "Our new invoice editor is available" */
const PRODUCT = String.raw`(?:apps?|editor|templates?|generator|software|tools?|features?|management|maker|builder|api|automation|scanner|processing)\b`;
const ONE_INVOICE = new RegExp(String.raw`(?:${RECHNUNG}|beleg|quittung)(?!\p{L})|\b(?:invoice(?!\s${PRODUCT})|receipt(?!\sof\b|\s${PRODUCT})|billing\sstatement)\b`, "iu");
const INVOICES = new RegExp(String.raw`(?:${RECHNUNG}en|belege|quittungen)(?!\p{L})|\b(?:invoices|receipts|billing\shistory)\b`, "iu");
/** about the very invoice of this mail, not any: "Ihre aktuelle Rechnung", "your October invoice" */
const MY_INVOICE = new RegExp(
  String.raw`\b(?:ihre[nr]?|deine[nr]?|die|der|your|the)\s(?:[\p{L}\d-]{1,20}\s){0,3}?(?:[\p{L}-]{0,20}${RECHNUNG}|beleg|quittung|invoice|receipt|billing\sstatement)(?!\p{L})`,
  "iu",
);
/** where the supplier keeps it */
const PLACE =
  /\b(?:your|the|our|my)\s(?:[\w-]{1,20}\s){0,3}(?:accounts?|dashboard|profile|portal|website|billing|console|orders|(?:billing|order|purchase|payment)\s(?:history|page|settings|section))\b|\b(?:online|log\s?in|sign\s?in|einloggen|anmelden|website|webseite|bestellübersicht|meine\sbestellungen)\b|(?:konto|account|portal|profil|postfach|dashboard|kundencenter|(?:kunden|benutzer|nutzer|online|service|login)[-\s]?(?:bereich|center|zone))(?!\p{L})|\b(?:in\sder|in\sunserer|in\sthe|in\sour)\s(?:[\p{L}-]{1,20}\s){0,2}app\b/iu;
const FETCH =
  /\b(?:view|see|find|get|access|download(?:ed)?|print|retrieve|available|ready|herunterladen|downloaden|abrufen|einsehen|ansehen|anzeigen|finden|findest|ausdrucken|verfügbar|bereit|abrufbar)\b/i;
/** in the sentence after the one with the invoice; "find new features" isn't about it */
const FETCH_IT = /\b(?:view|see|download|herunterladen|downloaden|abrufen|einsehen|ansehen|anzeigen)\b/i;
/** "Ihre Rechnung ist da", "liegt im Kundenportal bereit": it isn't in the mail then */
const READY =
  /\b(?:is|are)\s(?:now\s)?(?:available|ready|online)\b|\b(?:ist|sind)\s(?:(?:jetzt|ab\sjetzt|nun|schon)\s)?(?:da|online|verfügbar|bereit|abrufbar|eingelangt)\b|\b(?:steht|liegt)\s[^\n]{0,120}\b(?:bereit|verfügbar|online)\b|\bwurde\s[^\n]{0,80}\b(?:abgelegt|bereitgestellt|hinterlegt|hochgeladen)\b|\byou\shave\sa\snew\b/i;
/** a further copy, next to this one, or the attached one */
const COPY = /\b(?:im\sanhang|anbei|attached|auch|jederzeit|zusätzlich|also|any\s?time)\b/i;
/** how it will be, how it works in general, whom to ask, or writing one's own invoices */
const GENERAL =
  /\bab\ssofort\s(?:können|erhalten|finden|bekommen|gibt|stellen)\b|\b(?:künftig|zukünftig|in\szukunft|sobald|wenn|falls|from\snow\son|going\sforward|in\s(?:the\s)?future|once|when|if|as\ssoon\sas)\b|\b(?:die|der|zur|the)\se-?(?:rechnung|invoice)|\b(?:fragen\szu[mr]?|questions\s(?:about|regarding))\b|(?<!\bwir\s)\b(?:erstellen|schreiben|ausstellen|versenden|verschicken)\b(?!\swir)|\b(?:create|issue|send|write)\s(?:(?:an|your|professional|unlimited|first)\s){0,2}invoices?\b/i;

/** a payment or an order of this mail, not a price in an advertisement */
const PAYMENT =
  /zahl(?:ung|t\b)|betrag|verlängert|\brenew(?:ed|al|s)\b|abgebucht|abbuchung|bestellung|bestellnummer|\b(?:summe|gesamt(?:preis|summe)?|total|amount|balance|paid|payment|charged?|due|order)\b/i;

// --- the subject ----------------------------------------------------------------------------------------

/** the mail says itself that it is no invoice */
const CONFIRMATION = new RegExp(
  [
    String.raw`\b(?:payment|order|purchase|subscription)\s(?:(?:was|is|has\sbeen)\s)?(?:confirmation|confirmed|received|successful|completed?|processed)\b`,
    String.raw`\b(?:confirmation\sof|received)\syour\s(?:\w{1,15}\s)?(?:payment|order|purchase)\b`,
    String.raw`\bthank(?:s|\syou)\sfor\s(?:your\s(?:\w{1,15}\s)?(?:order|purchase|payment)|(?:ordering|paying|subscribing))\b`,
    String.raw`(?:zahlungs|bestell|auftrags|kauf|abo)bestätigung\b`,
    String.raw`\bzahlungseingang\b`,
    String.raw`\bbestätigung\s(?:ihrer|deiner|der)\s(?:zahlung|bestellung|abbuchung)\b`,
    String.raw`\b(?:danke?|bedanken\suns)\sfür\s(?:ihre|deine|die)\s(?:zahlung|bestellung)\b|\b(?:danke?|bedanken\suns)\sfür\s(?:ihren|deinen|den)\s(?:ein)?kauf\b`,
    String.raw`\bzahlung\s(?:(?:ist|war|wurde)\s)?(?:erhalten|eingegangen|erfolgreich|bestätigt)\b`,
    String.raw`\bbestellung\s(?:(?:ist|wurde)\s)?(?:erhalten|eingegangen|bestätigt)\b`,
  ].join("|"),
  "i",
);
const ORDER = /\border(?:ing)?\b|bestell|auftrag/i;
/** Money for the user: then they wrote the invoice. */
const INCOMING =
  /\bzahlungseingang\s(?:auf|von)\b|\b(?:sie\shaben|du\shast)\s(?:eine\s|[^\n]{0,20}€\s)?(?:zahlung\s|geld\s)?(?:erhalten|bekommen)\b|\bhat\s[^\n]{0,60}\s(?:überwiesen|gesendet|bezahlt)\b|\byou(?:'ve|’ve|\shave)?\s(?:just\s)?(?:received|got)\s(?:a\s(?:new\s)?)?(?:payment|paid|money)\b|\bpayment\sreceived\sfrom\b|\bpayout\b|\bauszahlung\b/i;
/** nothing was paid, or a mail to all customers */
const OTHER_TOPIC =
  /\b(?:failed|declined|unsuccessful|fehlgeschlagen|abgelehnt|newsletter|webinar|agb|nutzungsbedingungen|datenschutz\w{0,12}|terms|privacy|tipps|tips)\b|\bnicht\s(?:erfolgreich|abgebucht|möglich)\b|\be-?(?:rechnungen|rechnungspflicht|invoicing)\b/i;

/** How long a sentence may be. */
const MAX_SENTENCE = 500;
/** what mailReceiptText() puts before the text */
const HEADER = /^(?:Von|Betreff|Mail vom): /;

/** Plain text mails break their lines anywhere: a full line, or one that goes on in lower case, is no end. */
function sentencesOf(lines: string[]): string[] {
  return lines
    .join("\n")
    .replace(/(?<=[^\n]{55}[^\n.!?:])\n|(?<=[\p{L},])\n(?=\p{Ll})/gu, " ")
    .split(/[\n!?]+|(?<!\d|\b(?:nr|no|inc|ltd))\.\s/i)
    .filter((s) => s.length <= MAX_SENTENCE);
}

/**
 * Is a mail without attachment only a confirmation or a notice, with the invoice elsewhere? Its subject says so, or the text
 * says the invoice is ready or sends the reader to an account for it. A mail that has what an invoice needs (number or
 * VAT, and amounts) is the invoice itself, unless it says that this very invoice is elsewhere. Only a hint, the user has
 * the last word: when unsure, none.
 */
export function isInvoiceElsewhere(subject: string, text: string): boolean {
  if (OTHER_TOPIC.test(subject) || INCOMING.test(subject) || SAYS_INVOICE.test(text)) return false;
  const lines = text.split("\n").filter((l) => !HEADER.test(l));
  const body = lines.join("\n");
  if (INCOMING.test(body)) return false;

  const sentences = sentencesOf(lines);
  const concrete = sentences.filter((s) => !GENERAL.test(s));
  const sentToAccount = (s: string) => PLACE.test(s) && FETCH.test(s);

  const confirmation = CONFIRMATION.test(subject);
  if (hasAmount(body) && (sentences.some((s) => NO_INVOICE.test(s)) || (confirmation && concrete.some((s) => INVOICE_FOLLOWS.test(s))))) return true;
  if (hasEverything(body, lines)) return false;
  // "Invoice #12 over 24,00 € is available in your account"
  if (concrete.some((s) => ONE_INVOICE.test(s) && PLACE.test(s) && !COPY.test(s) && (READY.test(s) || (MY_INVOICE.test(s) && FETCH.test(s))))) return true;
  if (isComplete(body, lines, confirmation && ORDER.test(subject))) return false;
  if (confirmation) return true;
  const all = [subject, ...sentences];
  if (all.some((s) => ONE_INVOICE.test(s) && !GENERAL.test(s) && (READY.test(s) || sentToAccount(s)))) return true;
  // "Here is your invoice for October. Log in to your account to download it."
  if (all.some((s, i) => ONE_INVOICE.test(s) && !GENERAL.test(s) && all.slice(i + 1, i + 3).some((n) => PLACE.test(n) && FETCH_IT.test(n) && !GENERAL.test(n)))) return true;
  // about invoices in general: only next to a payment
  return concrete.some((s) => INVOICES.test(s) && sentToAccount(s)) && sentences.some((s) => PAYMENT.test(s) && hasAmount(s));
}

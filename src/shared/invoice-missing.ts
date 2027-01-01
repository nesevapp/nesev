// Mails that only confirm an order or a payment, while the invoice has to be fetched from the supplier's website.

/** "Rechnungsnummer: RE-12", "Invoice no. 12", "Document No. 12", "Invoice #12", "Rechnung 100200300400" */
const INVOICE_NUMBER =
  /\b(?:invoice|receipt|document|rechnungs?|beleg|dokument(?:en)?)[\s-]*(?:number|no\b|nr\b|num\b|nummer|id\b|#)[\s.:#]{0,10}[a-z/_.-]{0,15}\d|\b(?:invoice|receipt|rechnung|beleg)\s+[a-z]{0,5}-?\d{4,}/i;
const AMOUNT = /\d[.,]\d{2}(?!\d)/;

const INVOICE = /\b(?:invoices?|receipts?|rechnung(?:en)?|belege?)\b/i;
/** where the supplier keeps it */
const PLACE =
  /\b(?:your|the|our|my)\s+(?:[\w-]+\s+){0,3}(?:accounts?|dashboard|profile|portal|website|billing|(?:billing|order|purchase|payment)\s+(?:history|page|settings|section))\b|\b(?:online|log\s?in|sign\s?in)\b|(?:kunden|benutzer|online|nutzer)[-\s]?(?:konto|bereich|portal|center)|\b(?:konto|account|profil|dashboard|bestellübersicht|website|webseite|einloggen|anmelden)\b/i;
const FETCH =
  /\b(?:view|see|find|get|access|download|generate|print|retrieve|available|ready|herunterladen|downloaden|abrufen|einsehen|ansehen|finden|findest|erstellen|ausdrucken|verfügbar|bereit|abrufbar)\b/i;
/** in the subject: the mail says itself that it is no invoice */
const CONFIRMATION =
  /\b(?:payment|order|purchase|subscription)\s+(?:confirmation|confirmed|received|successful)\b|\b(?:zahlungs|bestell|auftrags|kauf|abo)bestätigung\b|\bzahlungseingang\b|\bthank(?:s| you) for your (?:order|purchase|payment)\b/i;

/** How long a sentence may be: the text comes from strangers. */
const MAX_SENTENCE = 500;

/**
 * Is a mail without attachment only a confirmation, with the invoice elsewhere? Its subject says so, or the text sends the
 * reader to an account or website for the invoice. A mail with an invoice number and amounts is the invoice itself. Only a
 * hint, the user has the last word.
 */
export function isInvoiceElsewhere(subject: string, text: string): boolean {
  if (INVOICE_NUMBER.test(text) && AMOUNT.test(text)) return false;
  if (CONFIRMATION.test(subject)) return true;
  return text
    .split(/[\n!?]+|\.\s+/)
    .some((s) => s.length <= MAX_SENTENCE && INVOICE.test(s) && PLACE.test(s) && FETCH.test(s));
}

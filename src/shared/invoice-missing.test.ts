import { expect, test } from "bun:test";
import { mailReceiptText } from "../server/lib/mail-text";
import { hasAmount, isInvoiceElsewhere } from "./invoice-missing";

/** As in the mail inbox: the text starts with sender, subject and the date of the mail. */
async function elsewhere(subject: string, text: string, date = "Mon, 05 Oct 2026 10:00:00 +0000"): Promise<boolean> {
  const head = ["From: Muster <billing@muster.example>", `Subject: =?utf-8?B?${Buffer.from(subject).toString("base64")}?=`, `Date: ${date}`];
  const raw = [...head, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", text].join("\r\n");
  return isInvoiceElsewhere(subject, (await mailReceiptText(new TextEncoder().encode(raw))).text);
}
const check = async (mails: [string, string][], want: boolean) => {
  for (const [subject, text] of mails) expect([subject, await elsewhere(subject, text)]).toEqual([subject, want]);
};

test("only a confirmation: the invoice is in the account", () => {
  const yes: [string, string][] = [
    ["Your payment confirmation and receipt", "Total: 24.00 EUR\nYou can view your billing history and manually generate the receipts and invoices for our services at any time in your account."],
    ["Thanks!", "Total 12.00 USD\nYour invoice is available in your customer account."],
    ["Danke", "Gesamt 12,00 €\nDeine Rechnung findest du in deinem Kundenkonto."],
    ["Neue Rechnung", "Ihre Rechnung steht im Online-Portal zum Herunterladen bereit."],
    ["Bestellbestätigung", "Summe 49,90 €"],
    ["Zahlungsbestätigung", "Wir haben deine Zahlung über 9,99 € erhalten."],
  ];
  for (const [subject, text] of yes) expect([subject, isInvoiceElsewhere(subject, text)]).toEqual([subject, true]);
});

test("the mail is the invoice, or says nothing about one", () => {
  const no: [string, string][] = [
    ["Your invoice", "Document No. 123456\nTotal € 9,99\nView your receipts at any time in your account."],
    ["Zahlungsbestätigung", "Rechnungsnummer: RE-2026-17\nGesamt 24,00 €"],
    ["Your receipt #1234-5678", "Receipt #1234-5678\nAmount paid €12.00\nDownload invoice in your account"],
    ["Rechnung 100200300400", "Rechnung 100200300400\nBetrag 12,00 €, im Kundenkonto findest du alle Rechnungen."],
    ["Dein Beleg", "Parken 2,40 €, 20 % USt. 0,40 €"],
    ["Newsletter", "Log in to your account to find new features."],
  ];
  for (const [subject, text] of no) expect([subject, isInvoiceElsewhere(subject, text)]).toEqual([subject, false]);
});

test("a date is no amount", async () => {
  for (const date of ["Mon, 05 Oct 2026", "Thu, 01 Jan 2026", "Thu, 31 Dec 2026", "Sat, 29 Feb 2028", "Wed, 11 Nov 2026"]) {
    const at = `${date} 10:00:00 +0000`;
    expect([date, await elsewhere("INV-20261005", "Your invoice INV-20261005 is available in your account.", at)]).toEqual([date, true]);
    expect([date, await elsewhere("Zahlungsbestätigung", "Danke! Rechnung 20261234 ist bezahlt.", at)]).toEqual([date, true]);
  }
  const no = ["05.10.2026", "5.10.26", "am 05.10. um 10.30 Uhr", "am 20.10.", "11.10. – 31.10.", "20.10. 2026", "2026-10-05", "2026.10.05", "10/05/2026", "5. Oktober 2026", "October 5, 2026", "Oct 5, 2026 10:15", "Version 2.10", "v1.12.30", "192.168.10.11", "19,00 %", "1.50 GB"];
  for (const text of no) expect([text, hasAmount(text)]).toEqual([text, false]);
  const yes = ["24,00", "Summe 24.00.", "Summe 20.10.", "1.234,56 €", "1,234.56", "€ 24", "$9", "12 EUR", "24,- €", "am 05.10.2026: 12,50", "Total 12.10 EUR", "1.234.567,89"];
  for (const text of yes) expect([text, hasAmount(text)]).toEqual([text, true]);
});

test("notices: the invoice is ready in an account, also with its number and amount", () =>
  check(
    [
      ["Ihre neue Rechnung", "Ihre Rechnung R0012345678 über 12,90 EUR steht im Kundencenter zum Download bereit."],
      ["Ihre Stromrechnung", "Ihre Stromrechnung ist da. Rechnungsbetrag: 64,90 €.\nJetzt im Serviceportal ansehen."],
      ["Deine Handyrechnung", "Die Rechnung wurde in deinem Postfach abgelegt. Jetzt anmelden und ansehen."],
      ["Your invoice is ready", "Invoice #48812345 is ready to view in your billing dashboard.\nAmount due: $29.00"],
      ["October", "Your invoice for October is now available.\nTo view it, visit the billing console."],
      ["Internet", "Sehr geehrter Kunde,\nIhre Rechnung für den Zeitraum 01.10.2026 bis 31.10.2026 steht ab sofort in Ihrem\nKundenkonto bereit."],
      ["Domain verlängert", "Die Rechnung über 14,40 € kannst du in der App herunterladen."],
    ],
    true,
  ));

test("subjects that confirm a payment or an order", () =>
  check(
    [
      ["Your payment was successful", "We have charged $9.99 to your card."],
      ["Wir haben Ihre Zahlung erhalten", "Ihre Zahlung über 24,00 € zur Rechnung RE-2026-17 ist eingegangen."],
      ["Danke für Ihre Bestellung", "Bestellnummer 123-4567890\nSumme 49,90 €"],
      ["Bestätigung Ihrer Zahlung", "12,00 EUR"],
      ["Your order is confirmed", "Total: $44.10"],
    ],
    true,
  ));

test("the mail has what an invoice needs", () =>
  check(
    [
      ["Zahlungsbestätigung", "Muster Parken GmbH, UID ATU12345678\nParken 05.10.2026, 2,40 € inkl. 20 % USt."],
      ["Zahlungsbestätigung", "Netto 2,00 €\n20 % USt. 0,40 €\nGesamt 2,40 €"],
      ["Bestellbestätigung", "Ticket 29,90 €\nDiese Bestätigung gilt als Rechnung im Sinne des UStG."],
      ["Zahlungsbestätigung", "Rechnung: RE-2026-17\nWartung 120,00 €"],
      ["Buchung", "Re.-Nr. 2026-77\nHotel 198,00 €\nRechnungen finden Sie auch in Ihrem Konto."],
      ["Your invoice", "Invoice number: 2026-118\nTotal 12.00 EUR\nYou can also download this invoice in your account."],
    ],
    false,
  ));

test("a complete invoice stays one, whatever its footer says about the account", () => {
  const invoice = "Muster GmbH, Ring 1, 1010 Wien, ATU12345678\nRechnungsnummer: 2026-00412\nHosting  10,00 €\n20 % USt.  2,00 €\nGesamt  12,00 €\n";
  return check(
    [
      "Ihre Rechnung können Sie in Ihrem Kundenkonto ansehen.",
      "View your invoice online",
      "Log in to your account to view your invoice or to update your payment details.",
      "Fragen zu Ihrer Rechnung beantworten wir gern, Kontakt finden Sie auf unserer Website.",
    ].map((footer) => ["Ihre Rechnung 2026-00412", invoice + footer]),
    false,
  );
});

test("a confirmation with the VAT shown is no invoice, least of all if it says so", () =>
  check(
    [
      ["Bestellbestätigung 5512", "Artikel A  16,67 €\nMwSt.  3,33 €\nGesamt  20,00 €\nDies ist keine Rechnung."],
      ["Bestellbestätigung 5512", "20 % MwSt.  3,33 €\nGesamt  20,00 €\nDie Rechnung senden wir Ihnen mit der Lieferung."],
      ["Your order confirmation", "VAT: $2.00\nTotal $12.00"],
      ["Payment confirmation", "Invoice number: 2026-0012\nAmount paid $20.00\nThis email is not an invoice."],
      ["Ihr Einkauf", "Gesamt 20,00 €\nDiese E-Mail gilt nicht als Rechnung."],
    ],
    true,
  ));

test("no receipt at all: advertising, terms, money for the user, reminders", () =>
  check(
    [
      ["Neu: E-Rechnungen im Kundenportal", "Ab sofort können Sie Ihre Rechnungen online erstellen und versenden."],
      ["Get paid faster", "Create an invoice in your account in seconds and get paid online. Plans from $9.00."],
      ["Our new invoice editor", "The invoice editor is now available in your dashboard."],
      ["Herbstaktion", "Laptop nur 499,00 €\nMein Konto, Bestellungen, Rechnungen ansehen"],
      ["Änderung unserer AGB", "Künftig stellen wir Rechnungen nur noch online in Ihrem Konto zum Abrufen bereit."],
      ["Zahlungseingang auf Ihrem Konto", "Kunde Muster hat 1.200,00 € überwiesen."],
      ["Zahlung erhalten", "Muster GmbH hat Ihre Rechnung RE-2026-17 bezahlt und 1.200,00 € überwiesen."],
      ["You received a payment", "View the invoice in your dashboard: €1,200.00"],
      ["Payment failed", "We could not charge your card. Update your account to keep access to your invoices."],
      ["Zahlungserinnerung", "Ihre Rechnung 2026-118 über 24,00 € ist noch offen. Bitte auf unser Konto überweisen."],
    ],
    false,
  ));

test("\"no longer\" is no invoice number; long texts stay fast", () => {
  expect(isInvoiceElsewhere("Hi", "1,00 €\nWe send the receipt no longer by mail, find your invoices in your account")).toBe(true);
  const units = ["your ", "invoice ", "a", "receipt #", "1.", "1,000", "12.12.", " ", ".\n", "steht ", "hat ", "sie haben ", "ihre neue rechnung ", "in der app ", "20 % ust ", "uid "];
  const start = performance.now();
  for (const u of units) {
    const s = u.repeat(50_000 / u.length);
    isInvoiceElsewhere(s.slice(0, 1000), s);
    isInvoiceElsewhere("", s.replace(/[^]{400}/g, "$&\n"));
  }
  expect(performance.now() - start).toBeLessThan(1000);
});

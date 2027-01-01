import { expect, test } from "bun:test";
import { isInvoiceElsewhere } from "./invoice-missing";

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

test("\"no longer\" is no invoice number; long texts stay fast", () => {
  expect(isInvoiceElsewhere("Hi", "1,00 €\nWe send the receipt no longer by mail, find your invoices in your account")).toBe(true);
  const start = performance.now();
  for (const s of ["your ".repeat(10_000), "invoice ".repeat(6000), "a".repeat(50_000), "receipt #".repeat(5000)]) isInvoiceElsewhere(s.slice(0, 300), s);
  expect(performance.now() - start).toBeLessThan(500);
});

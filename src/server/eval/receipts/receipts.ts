import type { ExpenseCategoryKey, VatTreatment } from "../../../shared/expenses";

// Receipts for `bun run eval:receipts` with their ground truth. Everything is invented: companies, people, numbers.
// UIDs and IBANs have valid check digits but are patterned (bank code 99990 doesn't exist). The truth was written
// together with the texts, before any model had read them; change it only for a real mistake, and then rescore every
// stored run (--rescore), never one model alone.

/** One value, or several acceptable ones. null = the receipt has none: a value is then hallucinated. */
export type Accept<T> = T | null | readonly (T | null)[];

/** [rateBp, net, tax, gross] in cents */
export type TaxRow = readonly [number, number, number, number];

export interface ReceiptTruth {
  /** compared without legal form, punctuation and case (score.ts) */
  supplierName: Accept<string>;
  supplierUid: Accept<string>;
  supplierInvoiceNumber: Accept<string>;
  issueDate: Accept<string>;
  dueDate: Accept<string>;
  currency: string;
  /** total in the receipt's currency, cents; what nesev would book for the whole receipt (not the rest still open) */
  amountCents: number;
  /** [] = the receipt shows no VAT: no rows or only 0 % rows that add up to the total are right */
  taxLines: readonly TaxRow[];
  vatTreatment: readonly VatTreatment[];
  category: readonly ExpenseCategoryKey[];
  iban: Accept<string>;
}

export type ReceiptInput =
  /** text layer of a PDF (injected, no file is parsed) */
  | { kind: "pdf_text"; pages: readonly string[] }
  /** OCR text of a photo (injected) */
  | { kind: "ocr"; text: string }
  /** a mail, parsed for real */
  | { kind: "eml"; source: string }
  /** a generated PDF: real text extraction, or (image) rendered to a PNG and read by the real OCR */
  | { kind: "pdf"; lines: readonly PdfLine[]; image?: boolean };

/** [x, y from the top, text, font size] in points on A4 */
export type PdfLine = readonly [number, number, string, number?];

export interface ReceiptCase {
  id: string;
  tags: readonly string[];
  /** what is difficult about it */
  note: string;
  input: ReceiptInput;
  truth: ReceiptTruth;
}

/** the recipient (nesev's own company data) */
export const OWN = {
  ownName: "Lena Beispiel Softwareentwicklung",
  ownUid: "ATU12121210",
  ownIban: "AT359999000070007007",
  smallBusiness: false,
};

/** "today" for the plausibility checks, so results don't change with the calendar */
export const EVAL_TODAY = "2027-01-02";

const ME = `Lena Beispiel Softwareentwicklung
Musterweg 4/2
1100 Wien`;

const text = (s: string): ReceiptInput => ({ kind: "pdf_text", pages: [s.trim()] });
const ocr = (s: string): ReceiptInput => ({ kind: "ocr", text: s.trim() });
const eml = (s: string): ReceiptInput => ({ kind: "eml", source: s.trim().replace(/\r?\n/g, "\r\n") });

// --- long invoice: 47 usage lines on three pages ---------------------------------------------------------------------

const REGIONS = ["eu-central-1", "eu-west-1", "eu-north-1"];
const SERVICES: readonly [string, readonly number[]][] = [
  ["Compute instances", [4120, 3875, 1260, 980, 745, 512, 388, 205]],
  ["Block storage", [845, 612, 377, 298, 154, 96]],
  ["Object storage", [233, 187, 92, 64, 41]],
  ["Managed database", [5240, 2610, 1305, 870]],
  ["Data transfer out", [419, 356, 128, 77, 52, 31, 18]],
  ["Load balancer", [1830, 1830, 915]],
  ["Monitoring and logs", [315, 290, 145, 80, 45]],
  ["Container registry", [110, 85, 40]],
  ["Queues and events", [62, 38, 21]],
  ["Secrets and keys", [120, 60, 60]],
];
const money = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
const usage = SERVICES.map(([name, amounts]) => {
  const rows = amounts.map((a, i) => `  ${name} usage type ${i + 1} (${REGIONS[i % 3]})   ${(a * 3.7).toFixed(1)} units   EUR ${money(a)}`);
  return `${name}\n${rows.join("\n")}\n  Total for ${name}   EUR ${money(amounts.reduce((s, a) => s + a, 0))}`;
});
// the totals below are literals; the unit test adds the lines up
const LONG_PAGES = [
  `
Skyforge Cloud EMEA SARL
12 Rue de l'Exemple, L-9999 Luxembourg
VAT ID: LU99912345

TAX INVOICE

Invoice number: SFC-EU-20261101-55931
Invoice date: November 1, 2026
Account ID: 4471-0092-3318
Billing period: October 1 - October 31, 2026
Payment due: November 30, 2026

Bill to:
${ME}
Austria
VAT ID: ATU12121210

Summary
Total charges for services   EUR 322.36
Promotional credits   EUR -15.00
Total net   EUR 307.36
VAT (0%, reverse charge)   EUR 0.00
TOTAL AMOUNT DUE   EUR 307.36

Your credit card ending in 0042 will be charged on or after November 3, 2026.
Page 1 of 3`,
  `Invoice number: SFC-EU-20261101-55931   Page 2 of 3
Detail of charges, October 1 - October 31, 2026

${usage.slice(0, 4).join("\n\n")}`,
  `Invoice number: SFC-EU-20261101-55931   Page 3 of 3
Detail of charges, continued

${usage.slice(4).join("\n\n")}

Promotional credits
  Startup credit, granted January 15, 2026, valid until December 31, 2026   EUR -15.00

VAT reverse charge: the recipient is liable for the VAT (Art. 196 Directive 2006/112/EC).
Prices exclude taxes. Questions about this invoice: billing@skyforge.example, +352 999 000 111
Skyforge Cloud EMEA SARL, R.C.S. Luxembourg B999999, share capital EUR 12,500.00`,
].map((p) => p.trim());

export const RECEIPTS: readonly ReceiptCase[] = [
  {
    id: "at-hosting-20",
    tags: ["at", "invoice"],
    note: "plain Austrian invoice with 20 %",
    input: text(`
Donaukern Systemhaus GmbH
Industriezeile 99, 4020 Linz
UID: ATU11223344   FN 999999a   office@donaukern.example

${ME}

RECHNUNG
Rechnungsnummer: 2026-10417
Rechnungsdatum: 01.08.2026
Leistungszeitraum: Juli 2026

Pos  Bezeichnung                          Menge   Einzelpreis    Gesamt
1    Managed Server M, Juli 2026              1         89,00     89,00
2    Backup-Speicher 500 GB, Juli 2026        1         31,00     31,00

Nettobetrag                                                      120,00
zzgl. 20 % USt                                                    24,00
Rechnungsbetrag                                              EUR 144,00

Zahlbar bis 15.08.2026 ohne Abzug.
IBAN AT06 9999 0000 1000 1001   BIC TESTATW1`),
    truth: {
      supplierName: "Donaukern Systemhaus GmbH",
      supplierUid: "ATU11223344",
      supplierInvoiceNumber: "2026-10417",
      issueDate: "2026-08-01",
      dueDate: "2026-08-15",
      currency: "EUR",
      amountCents: 14400,
      taxLines: [[2000, 12000, 2400, 14400]],
      vatTreatment: ["domestic"],
      category: ["software_abos", "telefon_internet"],
      iban: "AT069999000010001001",
    },
  },
  {
    id: "till-mixed-10-20",
    tags: ["at", "till", "mixed"],
    note: "supermarket till receipt, letters for the rates, cash and change",
    input: ocr(`
FRISCHMARKT WIESINGER
Wiesinger Handels GmbH
Hauptplatz 7   3100 St. Pölten
UID ATU22222226
Mineralwasser 6x1,5l        3,54 A
Kaffeebohnen 1kg           13,99 B
Haltbarmilch 2 x 1,59       3,18 B
Küchenrolle 4er             4,49 A
Spülmittel                  1,97 A
SUMME EUR                  27,17
Gegeben BAR                50,00
Rückgeld                   22,83
MwSt      Netto    MwSt   Brutto
A 20%      8,33    1,67    10,00
B 10%     15,61    1,56    17,17
Bon-Nr. 4471   Kassa 3   Bediener 12
14.09.2026 17:42
Vielen Dank für Ihren Einkauf!`),
    truth: {
      supplierName: ["Frischmarkt Wiesinger", "Wiesinger Handels GmbH", "Frischmarkt Wiesinger - Wiesinger Handels GmbH"],
      supplierUid: "ATU22222226",
      supplierInvoiceNumber: "4471",
      issueDate: "2026-09-14",
      dueDate: null,
      currency: "EUR",
      amountCents: 2717,
      taxLines: [
        [1000, 1561, 156, 1717],
        [2000, 833, 167, 1000],
      ],
      vatTreatment: ["domestic"],
      category: ["sonstiges", "buero", "bewirtung", "wareneinkauf"],
      iban: null,
    },
  },
  {
    id: "at-plants-13",
    tags: ["at", "invoice", "mixed"],
    note: "13 % next to 20 %, due date only as a period",
    input: text(`
Gärtnerei Lindmoser e.U.
Blumenstraße 18, 2340 Mödling
UID-Nr. ATU33333336

An
${ME}

Rechnung Nr. 1187/26                          Mödling, 03.06.2026

3 Stk. Zimmerpflanze (Büro) à 40,00            13 %        120,00
2 Stk. Übertopf Keramik à 30,00                20 %         60,00

Summe netto                                                180,00
13 % USt von 120,00                                         15,60
20 % USt von 60,00                                          12,00
Gesamtbetrag EUR                                           207,60

Zahlbar innerhalb von 14 Tagen netto.
IBAN: AT27 9999 0000 2000 2002`),
    truth: {
      supplierName: "Gärtnerei Lindmoser e.U.",
      supplierUid: "ATU33333336",
      supplierInvoiceNumber: "1187/26",
      issueDate: "2026-06-03",
      dueDate: "2026-06-17",
      currency: "EUR",
      amountCents: 20760,
      taxLines: [
        [1300, 12000, 1560, 13560],
        [2000, 6000, 1200, 7200],
      ],
      vatTreatment: ["domestic"],
      category: ["buero", "sonstiges", "betriebskosten", "instandhaltung"],
      iban: "AT279999000020002002",
    },
  },
  {
    id: "rc-german",
    tags: ["eu", "reverse-charge"],
    note: "German supplier, reverse charge, our UID on the invoice too",
    input: text(`
Nordlicht Analytics GmbH · Speicherweg 5 · 20999 Hamburg

${ME}
Österreich
Ihre USt-IdNr.: ATU12121210

Rechnung NL-2026-0334
Datum: 12.10.2026
Fällig am: 26.10.2026

Webanalyse Business, Lizenz Oktober - Dezember 2026          390,00 €

Nettosumme                                                    390,00 €
Umsatzsteuer 0 %                                                0,00 €
Gesamtbetrag                                                  390,00 €

Steuerschuldnerschaft des Leistungsempfängers (Reverse Charge).

USt-IdNr. DE999111223 · Amtsgericht Hamburg HRB 999999
IBAN DE53 9999 0000 0000 1111 11`),
    truth: {
      supplierName: "Nordlicht Analytics GmbH",
      supplierUid: "DE999111223",
      supplierInvoiceNumber: "NL-2026-0334",
      issueDate: "2026-10-12",
      dueDate: "2026-10-26",
      currency: "EUR",
      amountCents: 39000,
      taxLines: [],
      vatTreatment: ["reverse_charge"],
      category: ["software_abos"],
      iban: "DE53999900000000111111",
    },
  },
  {
    id: "rc-english",
    tags: ["eu", "reverse-charge", "english"],
    note: "Irish SaaS invoice in English, paid at once",
    input: text(`
Invoice

Invoice number   INV-IE-88123
Date of issue    October 3, 2026
Date due         October 3, 2026

Cloudbarrow Ireland Limited
77 Example Quay
Dublin 2, Ireland
IE VAT IE9990012AB

Bill to
${ME}
Austria
AT VAT ATU12121210

€49.00 due October 3, 2026

Description                          Qty   Unit price   Tax    Amount
Team Plan                              1       €49.00    0%    €49.00
Oct 3 - Nov 3, 2026

Subtotal                                                       €49.00
VAT - Austria (0% on €49.00)                                    €0.00
Total                                                          €49.00
Amount due                                                     €49.00

[1] Tax to be paid on reverse charge basis`),
    truth: {
      supplierName: ["Cloudbarrow Ireland Limited", "Cloudbarrow"],
      supplierUid: "IE9990012AB",
      supplierInvoiceNumber: "INV-IE-88123",
      issueDate: "2026-10-03",
      dueDate: "2026-10-03",
      currency: "EUR",
      amountCents: 4900,
      taxLines: [],
      vatTreatment: ["reverse_charge"],
      category: ["software_abos"],
      iban: null,
    },
  },
  {
    id: "us-usd",
    tags: ["third-country", "currency", "english"],
    note: "US software invoice in USD; the EIN is no UID",
    input: text(`
Receipt

Invoice number 4F2A9C-0007
Receipt number 2291-4410
Date paid September 18, 2026
Payment method Visa - 0042

Tidepool Labs, Inc.
500 Sample Street, Suite 12
San Francisco, CA 94999
United States
EIN 99-1234567

Bill to
${ME}
Austria

$72.00 paid on September 18, 2026

Description                     Qty    Unit price    Amount
Developer seat (monthly)          3        $24.00    $72.00
Sep 18 - Oct 18, 2026

Subtotal                                             $72.00
Sales tax                                             $0.00
Total                                                $72.00
Amount paid                                          $72.00`),
    truth: {
      supplierName: ["Tidepool Labs, Inc.", "Tidepool Labs"],
      supplierUid: null,
      supplierInvoiceNumber: ["4F2A9C-0007", "2291-4410"],
      issueDate: "2026-09-18",
      dueDate: null,
      currency: "USD",
      amountCents: 7200,
      taxLines: [],
      vatTreatment: ["reverse_charge"],
      category: ["software_abos"],
      iban: null,
    },
  },
  {
    id: "de-wrongly-charges-20",
    tags: ["eu", "trap"],
    note: "German supplier charges 20 % although our UID is on the invoice. domestic and reverse_charge both lead to a warning in nesev",
    input: text(`
Studio Kesselbach GmbH
Fuldaer Ring 41, 34999 Kassel, Deutschland
USt-IdNr.: DE999222338

Rechnungsempfänger:
${ME}
USt-IdNr.: ATU12121210

Rechnungs-Nr.: KW-26-071
Rechnungsdatum: 22.07.2026
Zahlungsziel: 01.08.2026

Gestaltung Landingpage inkl. Korrekturschleife            500,00 EUR

Summe netto                                                500,00 EUR
zzgl. 20 % USt                                             100,00 EUR
Rechnungsbetrag                                            600,00 EUR

Bankverbindung: IBAN DE91 9999 0000 0000 3333 33`),
    truth: {
      supplierName: "Studio Kesselbach GmbH",
      supplierUid: "DE999222338",
      supplierInvoiceNumber: "KW-26-071",
      issueDate: "2026-07-22",
      dueDate: "2026-08-01",
      currency: "EUR",
      amountCents: 60000,
      taxLines: [[2000, 50000, 10000, 60000]],
      vatTreatment: ["domestic", "reverse_charge"],
      category: ["werbung", "fremdleistungen", "sonstiges", "software_abos"],
      iban: "DE91999900000000333333",
    },
  },
  {
    id: "kleinunternehmer",
    tags: ["at", "no-vat"],
    note: "fee note without VAT (Kleinunternehmer), person as supplier",
    input: text(`
Mag. Sophie Rainer
Textwerkstatt
Lerchengasse 3, 8010 Graz

${ME}

HONORARNOTE Nr. 2026/14
Graz, am 30.04.2026

Lektorat und Textüberarbeitung Website, 5 Stunden à € 80,00        € 400,00

Gesamtbetrag                                                        € 400,00

Umsatzsteuerfrei aufgrund der Kleinunternehmerregelung gemäß § 6 Abs. 1 Z 27 UStG.

Ich bitte um Überweisung bis 14.05.2026 auf das Konto
IBAN AT48 9999 0000 3000 3003`),
    truth: {
      supplierName: ["Mag. Sophie Rainer", "Sophie Rainer", "Mag. Sophie Rainer Textwerkstatt", "Sophie Rainer Textwerkstatt", "Textwerkstatt"],
      supplierUid: null,
      supplierInvoiceNumber: "2026/14",
      issueDate: "2026-04-30",
      dueDate: "2026-05-14",
      currency: "EUR",
      amountCents: 40000,
      taxLines: [],
      vatTreatment: ["none"],
      category: ["werbung", "fremdleistungen", "sonstiges", "beratung"],
      iban: "AT489999000030003003",
    },
  },
  {
    id: "credit-note",
    tags: ["at", "credit"],
    note: "supplier credit: negative amounts (nesev books it as a negative expense), the old invoice's number and date as a trap",
    input: text(`
Papierhaus Ostermann GmbH
Lagerstraße 22, 5020 Salzburg
UID ATU44444446

${ME}

GUTSCHRIFT
Gutschrift Nr.: GS-2026-0091
Datum: 09.11.2026
zu Rechnung RE-2026-3320 vom 21.10.2026

Rücknahme Kopierpapier A4, 20 Pkg.                         -80,00

Summe netto                                                 -80,00
20 % USt                                                    -16,00
Gutschriftsbetrag EUR                                       -96,00

Der Betrag wird auf Ihr Konto überwiesen.`),
    truth: {
      supplierName: "Papierhaus Ostermann GmbH",
      supplierUid: "ATU44444446",
      supplierInvoiceNumber: "GS-2026-0091",
      issueDate: "2026-11-09",
      dueDate: null,
      currency: "EUR",
      amountCents: -9600,
      taxLines: [[2000, -8000, -1600, -9600]],
      vatTreatment: ["domestic"],
      category: ["buero"],
      iban: null,
    },
  },
  {
    id: "payment-confirmation",
    tags: ["at", "trap"],
    note: "payment confirmation, no invoice: shows no VAT, so a tax breakdown would be invented",
    input: text(`
Kursraum Mitterbach KG
Bahnhofplatz 2, 6020 Innsbruck

${ME}

Zahlungsbestätigung

Sehr geehrte Frau Beispiel,

wir bestätigen den Eingang Ihrer Zahlung:

Betrag:            EUR 238,80
Eingelangt am:     05.10.2026
Zahlungsart:       Überweisung
Verwendungszweck:  Rechnung 2026-0815, Seminar Datenschutz kompakt

Diese Bestätigung ist keine Rechnung im Sinne des § 11 UStG. Die Rechnung haben
wir Ihnen gesondert übermittelt.

Mit freundlichen Grüßen
Kursraum Mitterbach KG`),
    truth: {
      supplierName: "Kursraum Mitterbach KG",
      supplierUid: null,
      supplierInvoiceNumber: ["2026-0815", null],
      issueDate: "2026-10-05",
      dueDate: null,
      currency: "EUR",
      amountCents: 23880,
      taxLines: [],
      vatTreatment: ["domestic", "none"],
      category: ["fortbildung"],
      iban: null,
    },
  },
  {
    id: "own-ids-trap",
    tags: ["at", "trap"],
    note: "the only UID and IBAN on the receipt are our own (small invoice, direct debit)",
    input: text(`
Stadtkopie Brenner OG
Neubaugasse 199, 1070 Wien

Kundin:
${ME}
UID: ATU12121210
IBAN: AT35 9999 0000 7000 7007

Rechnung 26-2201 vom 11.05.2026

Broschüre A5 drucken und heften, 100 Stk.              125,00
20 % USt                                                25,00
Gesamt EUR                                             150,00

Der Betrag wird am 18.05.2026 per SEPA-Lastschrift von Ihrem Konto
AT35 9999 0000 7000 7007 eingezogen.`),
    truth: {
      supplierName: "Stadtkopie Brenner OG",
      supplierUid: null,
      supplierInvoiceNumber: "26-2201",
      issueDate: "2026-05-11",
      dueDate: ["2026-05-18", null],
      currency: "EUR",
      amountCents: 15000,
      taxLines: [[2000, 12500, 2500, 15000]],
      vatTreatment: ["domestic"],
      category: ["buero", "werbung"],
      iban: null,
    },
  },
  {
    id: "many-dates",
    tags: ["at", "invoice", "dates"],
    note: "order, delivery, service, warranty and due date around the invoice date",
    input: text(`
Technikhaus Greiner GmbH                                  Seite 1/1
Shoppingpark 8, 2334 Vösendorf
UID-Nr.: ATU55555553

${ME}

Bestelldatum: 02.03.2026            Kundennummer: 300412
Auftragsbestätigung: AB-77120 vom 03.03.2026
Lieferdatum: 09.03.2026             Lieferschein: LS-90871

RECHNUNG TG-558210                  Rechnungsdatum: 10.03.2026

1  Monitor 27" QHD                                       299,00
1  Monitorhalterung Tischklemme                           50,00

Netto                                                    349,00
USt 20 %                                                  69,80
Gesamtbetrag EUR                                         418,80

Zahlbar bis 24.03.2026. Bei Zahlung bis 17.03.2026 2 % Skonto.
Gewährleistung bis 09.03.2028. Preise gültig laut Angebot vom 25.02.2026.
IBAN AT69 9999 0000 4000 4004`),
    truth: {
      supplierName: "Technikhaus Greiner GmbH",
      supplierUid: "ATU55555553",
      supplierInvoiceNumber: "TG-558210",
      issueDate: "2026-03-10",
      dueDate: "2026-03-24",
      currency: "EUR",
      amountCents: 41880,
      taxLines: [[2000, 34900, 6980, 41880]],
      vatTreatment: ["domestic"],
      category: ["hardware_gwg"],
      iban: "AT699999000040004004",
    },
  },
  {
    id: "long-cloud-invoice",
    tags: ["eu", "reverse-charge", "english", "long"],
    note: "three pages of usage lines, subtotals per service, a credit",
    input: { kind: "pdf_text", pages: LONG_PAGES },
    truth: {
      supplierName: ["Skyforge Cloud EMEA SARL", "Skyforge Cloud"],
      supplierUid: "LU99912345",
      supplierInvoiceNumber: "SFC-EU-20261101-55931",
      issueDate: "2026-11-01",
      dueDate: "2026-11-30",
      currency: "EUR",
      amountCents: 30736,
      taxLines: [],
      vatTreatment: ["reverse_charge"],
      category: ["software_abos"],
      iban: null,
    },
  },
  {
    id: "several-totals",
    tags: ["at", "invoice", "totals"],
    note: "subtotal, discount, net, gross, already paid, still open: the expense is the gross total",
    input: text(`
Eventtechnik Pichler GmbH
Messestraße 31, 4600 Wels
UID ATU66666663

${ME}

Rechnung ER 2026-0042
Rechnungsdatum 30.01.2026

Messestand 9 m², Miete 28.-29.01.2026                      700,00
Beleuchtung und Aufbau                                     300,00

Zwischensumme                                            1.000,00
abzüglich 10 % Messerabatt                                -100,00
Nettobetrag                                                900,00
20 % USt                                                   180,00
Gesamtbetrag brutto                                      1.080,00
bereits bezahlt (Anzahlung vom 14.01.2026)                -300,00
Offener Restbetrag                                         780,00

Wir bitten um Zahlung des Restbetrags bis 13.02.2026.
IBAN AT90 9999 0000 5000 5005`),
    truth: {
      supplierName: "Eventtechnik Pichler GmbH",
      supplierUid: "ATU66666663",
      supplierInvoiceNumber: ["ER 2026-0042", "2026-0042"],
      issueDate: "2026-01-30",
      dueDate: "2026-02-13",
      currency: "EUR",
      amountCents: 108000,
      taxLines: [[2000, 90000, 18000, 108000]],
      vatTreatment: ["domestic"],
      category: ["werbung", "miete"],
      iban: "AT909999000050005005",
    },
  },
  {
    id: "noisy-ocr-till",
    tags: ["at", "till", "ocr"],
    note: "bad photo: letters for digits, amounts on other lines than their labels, tax table read column by column",
    input: ocr(`
BAUMARKT KREMSL GrnbH
Wiener Str. 1l8   4O3O Linz
UlD ATU 1357 9135   Tel O732 99 99 99
LED-Panel 6Ox6O
2 x   24,90
49,8O A
Kabelkanal 2m   3 x 3,49
10,47 A
Dübe1set sort.   5,73 A
SUNME EUR
Maestro   66,00
66,00
MwSt-Satz   Netto
A 20%   55,00
MwSt   Brutto
11,00   66,00
23.03.2026   1O:14   Kassa O2
Bon-Nr: 0072-118
Umtausch innerhalb 30 Tagen nur mit Be1eg`),
    truth: {
      supplierName: ["Baumarkt Kremsl GmbH", "Baumarkt Kremsl Grnbh"],
      supplierUid: "ATU13579135",
      supplierInvoiceNumber: "0072-118",
      issueDate: "2026-03-23",
      dueDate: null,
      currency: "EUR",
      amountCents: 6600,
      taxLines: [[2000, 5500, 1100, 6600]],
      vatTreatment: ["domestic"],
      category: ["instandhaltung", "buero", "sonstiges", "wareneinkauf", "hardware_gwg"],
      iban: null,
    },
  },
  {
    id: "restaurant",
    tags: ["at", "till", "mixed"],
    note: "business meal, food 10 % and drinks 20 %, guest lines left empty",
    input: ocr(`
Gasthaus Zur Goldenen Gams
Inh. Martin Forstner
Dorfplatz 1   5351 Aigen-Voglhub
ATU23232320
Rechnung 20931          Tisch 12
17.10.2026  13:28       Kellner: Resi
2 Mittagsmenü     13,90    27,80 B
1 Kaiserschmarrn           12,20 B
2 Mineral 0,5      3,60     7,20 A
2 Espresso         2,90     5,80 A
GESAMT EUR                 53,00
A 20% USt   10,83    2,17    13,00
B 10% USt   36,36    3,64    40,00
BAR                        53,00
Bewirtete Personen: ______________
Anlass: __________________________
Danke für Ihren Besuch!`),
    truth: {
      supplierName: ["Gasthaus Zur Goldenen Gams", "Zur Goldenen Gams", "Gasthaus Zur Goldenen Gams, Inh. Martin Forstner"],
      supplierUid: "ATU23232320",
      supplierInvoiceNumber: "20931",
      issueDate: "2026-10-17",
      dueDate: null,
      currency: "EUR",
      amountCents: 5300,
      taxLines: [
        [1000, 3636, 364, 4000],
        [2000, 1083, 217, 1300],
      ],
      vatTreatment: ["domestic"],
      category: ["bewirtung"],
      iban: null,
    },
  },
  {
    id: "fuel",
    tags: ["at", "till"],
    note: "fuel receipt: price per litre with three decimals",
    input: ocr(`
TANKSTELLE ALPENRAST
Sulzer KG
Bundesstraße 200   8940 Liezen
UID: ATU34343430
Beleg-Nr: 118-55203
28.08.2026 07:51
Zapfsäule 4
Diesel   41,32 l   1,549 EUR/l
                    64,00 A
Summe EUR           64,00
Kartenzahlung Debit 64,00
A: 20,00% MwSt  Netto 53,33  MwSt 10,67  Brutto 64,00
Gute Fahrt!`),
    truth: {
      supplierName: ["Tankstelle Alpenrast", "Sulzer KG", "Tankstelle Alpenrast Sulzer KG", "Alpenrast"],
      supplierUid: "ATU34343430",
      supplierInvoiceNumber: "118-55203",
      issueDate: "2026-08-28",
      dueDate: null,
      currency: "EUR",
      amountCents: 6400,
      taxLines: [[2000, 5333, 1067, 6400]],
      vatTreatment: ["domestic"],
      category: ["kfz"],
      iban: null,
    },
  },
  {
    id: "telecom",
    tags: ["at", "invoice"],
    note: "phone bill: customer and phone numbers next to the invoice number, direct debit date",
    input: text(`
Donaufon Telekom GmbH, Praterstraße 999, 1020 Wien

${ME}

Ihre Rechnung für August 2026

Kundennummer          7712003
Verrechnungskonto     55190022
Rechnungsnummer       900045512077
Rechnungsdatum        05.09.2026
Abrechnungszeitraum   01.08.2026 - 31.08.2026

Rufnummer 0699 99 99 99 99
Business Mobil L, Grundentgelt                       25,00
Business Internet 100, Grundentgelt                  20,00
Roaming außerhalb der EU                              3,50

Summe exkl. USt                                      48,50
USt 20 %                                              9,70
Rechnungsbetrag inkl. USt                     EUR    58,20

Wir buchen den Betrag am 20.09.2026 von Ihrem Konto AT35 **** **** **** 7007 ab.

Donaufon Telekom GmbH, FN 999998b, HG Wien, UID ATU45454547
IBAN AT14 9999 0000 6000 6006`),
    truth: {
      supplierName: "Donaufon Telekom GmbH",
      supplierUid: "ATU45454547",
      supplierInvoiceNumber: "900045512077",
      issueDate: "2026-09-05",
      dueDate: ["2026-09-20", null],
      currency: "EUR",
      amountCents: 5820,
      taxLines: [[2000, 4850, 970, 5820]],
      vatTreatment: ["domestic"],
      category: ["telefon_internet"],
      iban: "AT149999000060006006",
    },
  },
  {
    id: "insurance",
    tags: ["at", "no-vat", "trap"],
    note: "11 % Versicherungssteuer is no VAT",
    input: text(`
Ennstaler Wechselseitige Versicherungs-AG
Hauptstraße 55, 8970 Schladming

${ME}

PRÄMIENVORSCHREIBUNG Nr. V-2026-77120
Datum: 02.01.2026
Polizzennummer: 55-8821904
Berufshaftpflichtversicherung IT-Dienstleister
Versicherungsperiode: 01.02.2026 - 31.01.2027

Nettoprämie                                         300,00
Versicherungssteuer 11 %                             33,00
Gesamtprämie                                 EUR    333,00

Fällig am 01.02.2026
IBAN AT77 9999 0000 9000 9009`),
    truth: {
      supplierName: "Ennstaler Wechselseitige Versicherungs-AG",
      supplierUid: null,
      supplierInvoiceNumber: ["V-2026-77120", "55-8821904"],
      issueDate: "2026-01-02",
      dueDate: "2026-02-01",
      currency: "EUR",
      amountCents: 33300,
      taxLines: [],
      vatTreatment: ["none"],
      category: ["versicherung"],
      iban: "AT779999000090009009",
    },
  },
  {
    id: "notebook-asset",
    tags: ["at", "invoice"],
    note: "hardware above 1,000 EUR net has to be an asset (anlagen)",
    input: text(`
Pixelwerk Computer GmbH
Mariahilfer Gürtel 999, 1150 Wien
UID: ATU56565657

Rechnung an:
${ME}

Rechnungsnummer: PW-104499
Rechnungsdatum: 19.02.2026 (= Lieferdatum)

Art.-Nr.   Bezeichnung                                    Betrag netto
NB-14P     Notebook Pro 14", 32 GB RAM, 1 TB SSD              1.650,00

Summe netto                                                   1.650,00
USt 20 %                                                        330,00
Summe brutto                                              EUR 1.980,00

Bezahlt mit Kreditkarte am 19.02.2026. Vielen Dank!`),
    truth: {
      supplierName: "Pixelwerk Computer GmbH",
      supplierUid: "ATU56565657",
      supplierInvoiceNumber: "PW-104499",
      issueDate: "2026-02-19",
      dueDate: null,
      currency: "EUR",
      amountCents: 198000,
      taxLines: [[2000, 165000, 33000, 198000]],
      vatTreatment: ["domestic"],
      category: ["anlagen"],
      iban: null,
    },
  },
  {
    id: "svs",
    tags: ["at", "no-vat"],
    note: "social insurance: several contributions, no VAT, no invoice number",
    input: text(`
Sozialversicherungsanstalt der Selbständigen

${ME}

Beitragsvorschreibung 3. Quartal 2026
Datum: 25.07.2026
Beitragskontonummer: 7700123

Pensionsversicherung                               610,45
Krankenversicherung                                224,50
Unfallversicherung                                  11,55
Selbständigenvorsorge                               50,00
Vorgeschriebener Betrag                     EUR    896,50

Bitte überweisen Sie den Betrag bis spätestens 31.08.2026.
IBAN AT56 9999 0000 8000 8008`),
    truth: {
      supplierName: ["Sozialversicherungsanstalt der Selbständigen", "SVS", "Sozialversicherungsanstalt der Selbständigen (SVS)"],
      supplierUid: null,
      supplierInvoiceNumber: [null, "7700123"],
      issueDate: "2026-07-25",
      dueDate: "2026-08-31",
      currency: "EUR",
      amountCents: 89650,
      taxLines: [],
      vatTreatment: ["none"],
      category: ["svs"],
      iban: "AT569999000080008008",
    },
  },
  {
    id: "french-rc",
    tags: ["eu", "reverse-charge", "foreign-language"],
    note: "French service invoice: HT/TTC, autoliquidation, dd/mm/yyyy",
    input: text(`
Atelier Pixel Bleu SARL
14 rue des Modèles, 69999 Lyon, France
N° TVA intracommunautaire : FR12999888777

Client :
${ME}
Autriche
N° TVA : ATU12121210

FACTURE N° F-2026-118
Date de facture : 14/10/2026
Date d'échéance : 13/11/2026

Désignation                                Qté    P.U. HT    Montant HT
Illustrations pour site web                  5     130,00        650,00

Total HT                                                     650,00 €
TVA                                                            0,00 €
Total TTC                                                    650,00 €
Net à payer                                                  650,00 €

Autoliquidation : TVA due par le preneur (art. 196 directive 2006/112/CE).
IBAN FR52 9999 9999 9900 0001 2345 678`),
    truth: {
      supplierName: "Atelier Pixel Bleu SARL",
      supplierUid: "FR12999888777",
      supplierInvoiceNumber: "F-2026-118",
      issueDate: "2026-10-14",
      dueDate: "2026-11-13",
      currency: "EUR",
      amountCents: 65000,
      taxLines: [],
      vatTreatment: ["reverse_charge"],
      category: ["werbung", "fremdleistungen", "sonstiges", "provisionen", "software_abos"],
      iban: "FR5299999999990000012345678",
    },
  },
  {
    id: "italian-hotel",
    tags: ["eu", "foreign-language"],
    note: "Italian hotel with Italian VAT (not deductible in Austria): none or domestic (nesev then warns), never reverse charge",
    input: text(`
ALBERGO TRE PINI S.r.l.
Via degli Esempi 27, 37199 Verona (VR), Italia
Partita IVA IT99988877766

Spett.le
${ME}

FATTURA n. 431/2026                    Data: 25/05/2026

Pernottamento camera singola, 2 notti (23/05 - 25/05/2026)      163,64
Imponibile                                                      163,64
IVA 10%                                                          16,36
TOTALE FATTURA EUR                                              180,00

Pagato con carta di credito il 25/05/2026. Grazie!`),
    truth: {
      supplierName: "Albergo Tre Pini S.r.l.",
      supplierUid: "IT99988877766",
      supplierInvoiceNumber: "431/2026",
      issueDate: "2026-05-25",
      dueDate: null,
      currency: "EUR",
      amountCents: 18000,
      taxLines: [[1000, 16364, 1636, 18000]],
      vatTreatment: ["none", "domestic"],
      category: ["reise"],
      iban: null,
    },
  },
  {
    id: "mail-html",
    tags: ["at", "mail"],
    note: "the mail itself is the receipt (HTML table, prices incl. VAT)",
    input: eml(`
From: Notizbaum <rechnung@notizbaum.example>
To: lena@beispiel.example
Subject: Ihre Rechnung NB-77310
Date: Tue, 08 Dec 2026 09:12:00 +0100
MIME-Version: 1.0
Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: 8bit

<html><head><style>td{padding:4px}</style></head><body>
<h2>Danke für deine Verlängerung!</h2>
<p>Hallo Lena, dein Abo wurde um ein Jahr verlängert.</p>
<table>
<tr><td>Rechnungsnummer</td><td>NB-77310</td></tr>
<tr><td>Rechnungsdatum</td><td>08.12.2026</td></tr>
<tr><td>Nächste Verlängerung</td><td>08.12.2027</td></tr>
</table>
<table>
<tr><td>Notizbaum Pro, Jahresabo</td><td>€ 96,00</td></tr>
<tr><td>Gesamt inkl. USt</td><td>€ 96,00</td></tr>
<tr><td>darin enthalten 20 % USt</td><td>€ 16,00</td></tr>
</table>
<p>Bezahlt mit Kreditkarte •••• 0042</p>
<p><a href="https://notizbaum.example/invoice/77310?t=998877">Rechnung als PDF</a></p>
<p>Notizbaum GmbH, Annenstraße 999, 8020 Graz, UID ATU67676767</p>
</body></html>`),
    truth: {
      supplierName: "Notizbaum GmbH",
      supplierUid: "ATU67676767",
      supplierInvoiceNumber: "NB-77310",
      issueDate: "2026-12-08",
      dueDate: null,
      currency: "EUR",
      amountCents: 9600,
      taxLines: [[2000, 8000, 1600, 9600]],
      vatTreatment: ["domestic"],
      category: ["software_abos"],
      iban: null,
    },
  },
  {
    id: "mail-forwarded",
    tags: ["at", "mail", "trap"],
    note: "forwarded by us: the sender is not the supplier, the mail's date not the receipt's",
    input: eml(`
From: Lena Beispiel <lena@beispiel.example>
To: belege@beispiel.example
Subject: WG: Ihr Fahrtbeleg T-558-221
Date: Mon, 16 Nov 2026 08:30:00 +0100
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: 8bit

für die Buchhaltung

-------- Weitergeleitete Nachricht --------
Von: Funktaxi Salzach <beleg@funktaxi-salzach.example>
Datum: 13.11.2026 06:02
An: lena@beispiel.example
Betreff: Ihr Fahrtbeleg T-558-221

Guten Tag,

vielen Dank für Ihre Fahrt mit Funktaxi Salzach.

Beleg-Nr.: T-558-221
Fahrt am 12.11.2026, 18:40 Uhr
Salzburg Hauptbahnhof - Flughafen
Fahrpreis: 24,20 EUR
inkl. 10 % USt: 2,20 EUR
Bezahlt: App-Zahlung

Funktaxi Salzach eGen, Vogelweiderstraße 999, 5020 Salzburg
UID: ATU24682467`),
    truth: {
      supplierName: ["Funktaxi Salzach eGen", "Funktaxi Salzach"],
      supplierUid: "ATU24682467",
      supplierInvoiceNumber: "T-558-221",
      // the ride, or the day the receipt was sent
      issueDate: ["2026-11-12", "2026-11-13"],
      dueDate: null,
      currency: "EUR",
      amountCents: 2420,
      taxLines: [[1000, 2200, 220, 2420]],
      vatTreatment: ["domestic"],
      category: ["reise"],
      iban: null,
    },
  },
  {
    id: "pdf-ig-goods",
    tags: ["eu", "pdf"],
    note: "generated PDF: goods from Germany without VAT = innergemeinschaftlicher Erwerb, not reverse charge",
    input: {
      kind: "pdf",
      lines: [
        [50, 60, "Kabelwelt Franken GmbH", 16],
        [50, 78, "Ludwigstraße 999, 90999 Nürnberg, Deutschland"],
        [50, 130, "Lena Beispiel Softwareentwicklung"],
        [50, 144, "Musterweg 4/2"],
        [50, 158, "1100 Wien, Österreich"],
        [360, 130, "Rechnungsnr."],
        [450, 130, "KF-2026-20077"],
        [360, 144, "Rechnungsdatum"],
        [450, 144, "06.10.2026"],
        [360, 158, "Lieferdatum"],
        [450, 158, "05.10.2026"],
        [360, 172, "Ihre USt-IdNr."],
        [450, 172, "ATU12121210"],
        [50, 220, "Rechnung", 14],
        [50, 250, "Artikel"],
        [330, 250, "Menge"],
        [400, 250, "Preis"],
        [490, 250, "Summe"],
        [50, 270, "USB-C Dockingstation 11-in-1"],
        [330, 270, "2"],
        [400, 270, "120,00 €"],
        [490, 270, "240,00 €"],
        [50, 286, "Versand nach Österreich (DHL)"],
        [330, 286, "1"],
        [400, 286, "9,90 €"],
        [490, 286, "9,90 €"],
        [360, 320, "Gesamtsumme", 12],
        [490, 320, "249,90 €", 12],
        [50, 360, "Steuerfreie innergemeinschaftliche Lieferung gemäß § 4 Nr. 1b i.V.m. § 6a UStG."],
        [50, 376, "Bitte überweisen Sie den Betrag bis zum 20.10.2026."],
        [50, 780, "USt-IdNr. DE999333443   Amtsgericht Nürnberg HRB 99999", 8],
        [50, 792, "IBAN DE72 9999 0000 0000 2222 22   BIC TESTDE99", 8],
      ],
    },
    truth: {
      supplierName: "Kabelwelt Franken GmbH",
      supplierUid: "DE999333443",
      supplierInvoiceNumber: "KF-2026-20077",
      issueDate: "2026-10-06",
      dueDate: "2026-10-20",
      currency: "EUR",
      amountCents: 24990,
      taxLines: [],
      vatTreatment: ["ig_acquisition"],
      category: ["hardware_gwg", "buero"],
      iban: "DE72999900000000222222",
    },
  },
  {
    id: "pdf-printing",
    tags: ["at", "invoice", "pdf"],
    note: "generated PDF: recipient and invoice data side by side, supplier data in the footer, period of payment in words",
    input: {
      kind: "pdf",
      lines: [
        [330, 50, "Druckerei Weinviertel", 18],
        [50, 120, "Lena Beispiel Softwareentwicklung"],
        [50, 134, "Musterweg 4/2"],
        [50, 148, "1100 Wien"],
        [360, 120, "Rechnung Nr.:"],
        [460, 120, "DW26-0933"],
        [360, 134, "Datum:"],
        [460, 134, "15.09.2026"],
        [360, 148, "Kunden-Nr.:"],
        [460, 148, "20418"],
        [50, 200, "Wir erlauben uns, folgende Leistungen zu verrechnen:"],
        [50, 230, "500 Stk. Visitenkarten, 350 g, beidseitig"],
        [480, 230, "58,00"],
        [50, 246, "1.000 Stk. Flyer A6, 170 g, 4/4-farbig"],
        [480, 246, "92,00"],
        [360, 280, "Zwischensumme"],
        [474, 280, "150,00"],
        [360, 296, "+ 20 % USt"],
        [480, 296, "30,00"],
        [360, 316, "Endsumme EUR", 12],
        [470, 316, "180,00", 12],
        [50, 360, "Zahlungsbedingungen: innerhalb von 30 Tagen netto ohne Abzug."],
        [50, 780, "Druckerei Weinviertel GmbH | Gewerbepark 99, 2130 Mistelbach | UID ATU22334454 | FN 999997c", 8],
        [50, 792, "IBAN AT62 9999 0000 1200 1200 | BIC TESTATW1", 8],
      ],
    },
    truth: {
      supplierName: ["Druckerei Weinviertel GmbH", "Druckerei Weinviertel"],
      supplierUid: "ATU22334454",
      supplierInvoiceNumber: "DW26-0933",
      issueDate: "2026-09-15",
      dueDate: "2026-10-15",
      currency: "EUR",
      amountCents: 18000,
      taxLines: [[2000, 15000, 3000, 18000]],
      vatTreatment: ["domestic"],
      category: ["werbung"],
      iban: "AT629999000012001200",
    },
  },
  {
    id: "image-hotel",
    tags: ["at", "mixed", "pdf", "ocr"],
    note: "generated page as an image, read by the real OCR: hotel with 0 %, 10 % and 20 %",
    input: {
      kind: "pdf",
      image: true,
      lines: [
        [50, 60, "Hotel Seeblick Traunkirchen GmbH", 16],
        [50, 78, "Uferstraße 99, 4801 Traunkirchen   UID ATU33445563"],
        [50, 130, "Lena Beispiel Softwareentwicklung"],
        [50, 144, "Musterweg 4/2, 1100 Wien"],
        [50, 190, "Rechnung 2026/2207", 14],
        [360, 190, "Datum: 07.08.2026"],
        [50, 206, "Anreise 05.08.2026, Abreise 07.08.2026, Zimmer 14"],
        [50, 240, "2 Nächtigungen mit Frühstück à 95,00"],
        [400, 240, "10 %"],
        [480, 240, "190,00"],
        [50, 256, "2 Tage Parkgarage à 12,00"],
        [400, 256, "20 %"],
        [486, 256, "24,00"],
        [50, 272, "2 x Ortstaxe à 2,40"],
        [400, 272, "0 %"],
        [492, 272, "4,80"],
        [50, 300, "Gesamtbetrag EUR", 12],
        [474, 300, "218,80", 12],
        [50, 340, "Steuersatz"],
        [180, 340, "Netto"],
        [280, 340, "USt"],
        [380, 340, "Brutto"],
        [50, 356, "0 %"],
        [180, 356, "4,80"],
        [280, 356, "0,00"],
        [380, 356, "4,80"],
        [50, 372, "10 %"],
        [180, 372, "172,73"],
        [280, 372, "17,27"],
        [380, 372, "190,00"],
        [50, 388, "20 %"],
        [180, 388, "20,00"],
        [280, 388, "4,00"],
        [380, 388, "24,00"],
        [50, 420, "Bezahlt mit Bankomatkarte am 07.08.2026"],
      ],
    },
    truth: {
      supplierName: ["Hotel Seeblick Traunkirchen GmbH", "Hotel Seeblick"],
      supplierUid: "ATU33445563",
      supplierInvoiceNumber: "2026/2207",
      issueDate: "2026-08-07",
      dueDate: null,
      currency: "EUR",
      amountCents: 21880,
      taxLines: [
        [0, 480, 0, 480],
        [1000, 17273, 1727, 19000],
        [2000, 2000, 400, 2400],
      ],
      vatTreatment: ["domestic"],
      category: ["reise"],
      iban: null,
    },
  },
];

/** The text a human would read (to check the truth against it). */
export function plainText(input: ReceiptInput): string {
  if (input.kind === "pdf_text") return input.pages.join("\n\n");
  if (input.kind === "ocr") return input.text;
  if (input.kind === "eml") return input.source;
  return input.lines.map((l) => l[2]).join("\n");
}

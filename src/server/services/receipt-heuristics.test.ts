import { describe, expect, test } from "bun:test";
import { observationsToText } from "../lib/ocr/layout";
import { shortDescription } from "../../shared/receipts";
import { amountsIn, detectAmountBasis, extractWithRules, findCategory, gwgOrAsset, repairGrossTaxLines } from "./receipt-heuristics";
import { groundIdentifiers, mapLlmOutput } from "./receipt-llm";
import { mergeFields } from "./receipt-validate";
import { checkUid, ibanValid, parseAmountCents, parseDate, uidCountry } from "./receipt-parse";

// Texts as produced by the pipeline (Apple Vision OCR after line grouping / PDF text layer).

const SUPERMARKET = `BILLA AG
Filiale 1234 Wien
Mariahilfer Str. 77
UID: ATU14697808
Milch 3,5% 11   1,49 A
Vollkornbrot   2,99 A
Bananen 1,2kg   2,15 A
Druckerpapier A4   6,99 B
Kugelschreiber 3er   3,49 B
SUMME EUR   17,11
BAR
20,00
RUECKGELD   2,89
MwSt   Netto   Steuer   Brutto
A 10%   6,03   0,60   6,63
B 20%   8,73   1,75   10,48
09.10.2026 14:32 Bon 4711
Kassa 03   Danke fuer Ihren Einkauf`;

const SAAS_IE = `Cloudhost Software Ltd.
1 Grand Canal Square, Dublin 2, D02 X576, Ireland
VAT: IE6388047V
INVOICE
Invoice number: INV-2026-0042
Invoice date: 03 Oct 2026
Due date: 17 Oct 2026
Bill to: Mustermann Consulting, Wien, Austria
VAT ATU12345675
Description Qty Amount
Pro plan (monthly) October 2026 1 49.00 EUR
Subtotal 49.00 EUR
VAT 0% (Reverse charge) 0.00 EUR
Total 49.00 EUR
Reverse charge: VAT to be accounted for by the recipient (Art. 196 Directive 2006/112/EC).`;

const SERVICE_AT = `Elektro Gruber GmbH
Hauptstraße 12, 4020 Linz
UID: ATU24681351
Tel. 0732 123456 office@elektro-gruber.at
RECHNUNG
Rechnungsnr.: R-2026/0815
Rechnungsdatum: 12.09.2026
Leistungszeitraum: 08.09.2026 - 10.09.2026
Pos Bezeichnung Menge Einzelpreis Gesamt
1 Arbeitszeit Elektriker 4 Std 85,00 340,00
2 Installationsmaterial 1 Psch 60,00 60,00
Summe netto 400,00
zzgl. 20% USt 80,00
Gesamtbetrag EUR 480,00
Zahlbar innerhalb von 14 Tagen ohne Abzug bis 26.09.2026.
Bankverbindung: Raiffeisenbank Linz IBAN: AT48 3200 0000 1234 5864 BIC: RLNWATWW`;

const RESTAURANT = `Gasthaus Zum Goldenen Hirschen
Hirschengasse 5, 1060 Wien
ATU55512341
Rechnung Nr. 2026-3381
Tisch 7   11.10.2026   20:14
2 Wiener Schnitzel   31,80
1 Tafelspitz   19,90
2 Gruener Veltliner   11,00
1 Mineral 0,51   3,90
1 Espresso   3,20
Gesamt EUR   69,80
USt   Netto   USt   Brutto
10%   46,36   4,64   51,00
20%   15,67   3,13   18,80
Bezahlt Bankomat   69,80`;

/** A hut's till receipt as Apple Vision read it: total without a label, garbled tax table (Brutto Netto USt). */
const HUT = `Almhütte Beispiel
Dorfstraße 81, 8992 Altaussee
Rechnung Nr. 15366 Orderman 1
2 Schweinsbraten 21.90 43.80
1 Steirerkasnockn 16.90 16.90
1 Schokogugl V. Eis Schl 8.90 . 90
2 Kleiner Brauner 3.50 7.00
10,5 Apfelsaft gespr. 5.50 5.50
2 0,5 Schiwasser 4.50 9.00
91.10
Barzahlung
Satz Brutto Netto USt
10 1% 69.60 01.27 3.58
20 % 21.50 T1.92
91.10
Summe Euro`;

const OWN = { ownUid: "ATU12345675", ownName: "Mustermann Consulting" };

describe("parsing helpers", () => {
  test("amounts in German and English notation", () => {
    expect(parseAmountCents("1.234,56")).toBe(123456);
    expect(parseAmountCents("1,234.56")).toBe(123456);
    expect(parseAmountCents("49.00")).toBe(4900);
    expect(parseAmountCents("17,11")).toBe(1711);
    expect(parseAmountCents("€ 3,20-")).toBe(-320);
    expect(parseAmountCents("1.234")).toBe(123400);
    expect(parseAmountCents("abc")).toBeNull();
  });

  test("amountsIn skips percentages and quantities", () => {
    expect(amountsIn("Milch 3,5% 1l 1,49 A")).toEqual([149]);
    expect(amountsIn("A 10% 6,03 0,60 6,63")).toEqual([603, 60, 663]);
    expect(amountsIn("Bananen 1,2kg 2,15")).toEqual([215]);
  });

  test("amountsIn skips dates, not the amounts next to them", () => {
    expect(amountsIn("Zahlbar bis 20.10.2026")).toEqual([]);
    expect(amountsIn("20.10.26 Parkschein 4,50")).toEqual([450]);
    expect(amountsIn("20.10. 2026 Parkschein 4.50 EUR")).toEqual([450]);
    expect(amountsIn("Miete 01.10. - 31.10.2026 1.234,56")).toEqual([123456]);
    expect(amountsIn("Strom 01.10.–31.10. 48,20")).toEqual([4820]);
    expect(amountsIn("Abbuchung am 15.11. 33,00")).toEqual([3300]);
    expect(amountsIn("Kurs vom 03.11. bis 05.11. 99.00")).toEqual([9900]);
  });

  test("amountsIn keeps amounts that look like a day and month", () => {
    expect(amountsIn("Summe 20.10")).toEqual([2010]);
    expect(amountsIn("Summe 20.10 EUR")).toEqual([2010]);
    expect(amountsIn("Der Betrag ist 20.10.")).toEqual([2010]);
    expect(amountsIn("Abo 19.10 Mai 2026")).toEqual([1910]);
    expect(amountsIn("12.50 EUR am 20.10.2026")).toEqual([1250]);
    expect(amountsIn("2 x 12.10 24.20")).toEqual([1210, 2420]);
    expect(amountsIn("Guthaben -3.20, Rest 1.234,56. Danke")).toEqual([-320, 123456]);
    expect(amountsIn("Preise ab 20.10 EUR")).toEqual([2010]);
    expect(amountsIn("Betrag: 12.10. 1234 Wien")).toEqual([1210]);
  });

  test("dates", () => {
    expect(parseDate("12.09.2026")).toBe("2026-09-12");
    expect(parseDate("1.2.26")).toBe("2026-02-01");
    expect(parseDate("03 Oct 2026")).toBe("2026-10-03");
    expect(parseDate("3. Oktober 2026")).toBe("2026-10-03");
    expect(parseDate("October 3, 2026")).toBe("2026-10-03");
    expect(parseDate("20260921")).toBe("2026-09-21");
    expect(parseDate("31.02.2026")).toBeNull();
  });

  test("UID check digits and formats", () => {
    expect(checkUid("ATU12345675")).toBe("valid");
    expect(checkUid("ATU 2468 1351")).toBe("valid");
    expect(checkUid("ATU12345678")).toBe("invalid");
    expect(checkUid("DE246813573")).toBe("valid");
    expect(checkUid("DE246813574")).toBe("invalid");
    expect(checkUid("IE6388047V")).toBe("format_ok");
    expect(checkUid("IE63880")).toBe("invalid");
    expect(uidCountry("EL123456789")).toBe("GR");
    expect(uidCountry("IE6388047V")).toBe("IE");
  });

  test("IBAN mod-97", () => {
    expect(ibanValid("AT48 3200 0000 1234 5864")).toBe(true);
    expect(ibanValid("AT611904300234573201")).toBe(true);
    expect(ibanValid("AT611904300234573202")).toBe(false);
    expect(ibanValid("DE89370400440532013000")).toBe(true);
    expect(ibanValid("AT6119043002345732")).toBe(false); // wrong length
  });
});

describe("extractWithRules", () => {
  test("supermarket receipt with 10 % / 20 % table", () => {
    const { fields } = extractWithRules(SUPERMARKET, OWN);
    expect(fields.supplierName?.value).toBe("BILLA AG");
    expect(fields.supplierUid?.value).toBe("ATU14697808");
    expect(fields.supplierCountry?.value).toBe("AT");
    expect(fields.issueDate?.value).toBe("2026-10-09");
    expect(fields.grossCents?.value).toBe(1711);
    expect(fields.taxLines?.value).toEqual([
      { taxRateBp: 1000, netCents: 603, taxCents: 60, grossCents: 663 },
      { taxRateBp: 2000, netCents: 873, taxCents: 175, grossCents: 1048 },
    ]);
    expect(fields.vatTreatment?.value).toBe("domestic");
    expect(fields.currency?.value).toBe("EUR");
  });

  test("SaaS invoice from Ireland with reverse charge", () => {
    const { fields } = extractWithRules(SAAS_IE, OWN);
    expect(fields.supplierName?.value).toBe("Cloudhost Software Ltd.");
    // our own UID in the "Bill to" block is ignored
    expect(fields.supplierUid?.value).toBe("IE6388047V");
    expect(fields.supplierCountry?.value).toBe("IE");
    expect(fields.supplierInvoiceNumber?.value).toBe("INV-2026-0042");
    expect(fields.issueDate?.value).toBe("2026-10-03");
    expect(fields.dueDate?.value).toBe("2026-10-17");
    expect(fields.grossCents?.value).toBe(4900);
    expect(fields.taxLines?.value).toEqual([{ taxRateBp: 0, netCents: 4900, taxCents: 0, grossCents: 4900 }]);
    expect(fields.vatTreatment?.value).toBe("reverse_charge");
    expect(fields.category?.value).toBe("software_abos");
  });

  test("Austrian service invoice with 20 %", () => {
    const { fields } = extractWithRules(SERVICE_AT, OWN);
    expect(fields.supplierName?.value).toBe("Elektro Gruber GmbH");
    expect(fields.supplierUid?.value).toBe("ATU24681351");
    expect(fields.supplierInvoiceNumber?.value).toBe("R-2026/0815");
    // not the service period
    expect(fields.issueDate?.value).toBe("2026-09-12");
    expect(fields.dueDate?.value).toBe("2026-09-26");
    expect(fields.grossCents?.value).toBe(48000);
    expect(fields.taxLines?.value).toEqual([{ taxRateBp: 2000, netCents: 40000, taxCents: 8000, grossCents: 48000 }]);
    expect(fields.iban?.value).toBe("AT483200000012345864");
    expect(fields.vatTreatment?.value).toBe("domestic");
    expect(fields.category?.value).toBe("instandhaltung");
  });

  test("restaurant bill with mixed 10 / 20 %", () => {
    const { fields } = extractWithRules(RESTAURANT, OWN);
    expect(fields.supplierName?.value).toBe("Gasthaus Zum Goldenen Hirschen");
    expect(fields.supplierUid?.value).toBe("ATU55512341");
    expect(fields.supplierInvoiceNumber?.value).toBe("2026-3381");
    expect(fields.issueDate?.value).toBe("2026-10-11");
    expect(fields.grossCents?.value).toBe(6980);
    expect(fields.taxLines?.value.map((r) => [r.taxRateBp, r.netCents, r.taxCents])).toEqual([
      [1000, 4636, 464],
      [2000, 1567, 313],
    ]);
    expect(fields.category?.value).toBe("bewirtung");
  });

  test("due date from payment terms, gross derived from 'inkl. 20 % MwSt.'", () => {
    const { fields } = extractWithRules("Druckerei Huber e.U.\nRechnungsdatum 01.10.2026\nGesamtbetrag 120,00 EUR inkl. 20% MwSt.\nZahlbar innerhalb von 30 Tagen", OWN);
    expect(fields.dueDate?.value).toBe("2026-10-31");
    expect(fields.taxLines?.value).toEqual([{ taxRateBp: 2000, netCents: 10000, taxCents: 2000, grossCents: 12000 }]);
  });
});

test("a period for a refund is no payment term", () => {
  const { fields } = extractWithRules("Muster Ltd\nInvoice date 01.10.2026\nTotal 9,99 EUR\nYou may ask for a full refund within 15 days.", OWN);
  expect(fields.issueDate?.value).toBe("2026-10-01");
  expect(fields.dueDate).toBeUndefined();
});

test("a date after a total's label is not the total", () => {
  const { fields } = extractWithRules("Muster GmbH\nRechnungsdatum 05.10.2026\nRechnungsbetrag fällig am 20.10.2026\nGesamt 84,00 EUR", OWN);
  expect(fields.grossCents?.value).toBe(8400);
});

describe("periods for exchange, return and guarantee are no payment term", () => {
  const due = (line: string) => extractWithRules(`Sport Muster GmbH\nRechnungsdatum 01.10.2026\nSumme 59,90 EUR\n${line}`, OWN).fields.dueDate?.value;

  for (const line of [
    "Umtausch innerhalb von 30 Tagen mit Kassenbon",
    "Waren können binnen 14 Tagen umgetauscht werden",
    "Rückgabe innerhalb 14 Tagen",
    "Rueckgaberecht: innerhalb von 14 Tagen",
    "Widerrufsrecht innerhalb von 14 Tagen",
    "Retouren innerhalb von 30 Tagen",
    "Garantie: Meldung innerhalb 10 Tagen",
    "Gewährleistungsansprüche innerhalb von 8 Tagen melden",
    "Beanstandungen innerhalb von 8 Tagen",
    "Exchange within 30 days",
    "Umtausch bis 31.10.2026",
    "Garantie bis 01.10.2028",
    "Umtausch nur mit Kassenbon\ninnerhalb von 14 Tagen",
    "Rückgabe nur mit Kassenbon, innerhalb von 14 Tagen",
    "Full refund policy. Within 15 days of purchase",
  ])
    test(line, () => expect(due(line)).toBeUndefined());

  test("payment terms stay, also next to such a period", () => {
    expect(due("zahlbar innerhalb 30 Tagen")).toBe("2026-10-31");
    expect(due("Umtausch innerhalb 14 Tagen\nZahlbar innerhalb von 30 Tagen")).toBe("2026-10-31");
    expect(due("Umtausch innerhalb 14 Tagen. Zahlbar innerhalb von 30 Tagen.")).toBe("2026-10-31");
    expect(due("Zahlbar innerhalb von 30 Tagen, 24 Monate Garantie")).toBe("2026-10-31");
    expect(due("Fällig am 15.10.2026, Rückgabe bis 31.10.2026")).toBe("2026-10-15");
  });

  for (const [line, date] of [
    ["Zahlung innerhalb von 14 Tagen, Beanstandungen innerhalb von 8 Tagen", "2026-10-15"],
    ["Netto innerhalb 30 Tagen. Garantie 24 Monate.", "2026-10-31"],
    ["Garantie 24 Monate, innerhalb 30 Tagen netto", "2026-10-31"],
    ["Bitte begleichen Sie den Betrag innerhalb von 14 Tagen. Einwendungen sind schriftlich zu erheben.", "2026-10-15"],
    ["Zahlungsfrist: innerhalb 14 Tagen, Gewährleistung 2 Jahre", "2026-10-15"],
    ["Bitte bezahlen Sie bis 15.10.2026, Garantie 2 Jahre", "2026-10-15"],
    ["Bitte bezahlen Sie bis 15.10.26. Garantie 2 Jahre", "2026-10-15"],
    ["Bis 15.10.2026 ohne Abzug, Reklamationen innerhalb 8 Tagen", "2026-10-15"],
    ["Umtausch bis 31.10.2026, Zahlung bis 15.10.2026", "2026-10-15"],
    ["Payment within 30 days. Warranty 12 months.", "2026-10-31"],
    ["Umtausch innerhalb 14 Tagen • zahlbar innerhalb 30 Tagen", "2026-10-31"],
    ["Fällig 15.10.2026 (Garantie bis 01.10.2028)", "2026-10-15"],
    ["Payment due October 15, 2026 (refunds until October 31, 2026)", "2026-10-15"],
    ["Keine Rückgabe.\nInnerhalb von 14 Tagen auf unser Konto", "2026-10-15"],
  ] as const)
    test(`${line} → ${date}`, () => expect(due(line)).toBe(date));
});

describe("supplier UID below a reverse-charge note", () => {
  const uid = (...lines: string[]) => extractWithRules(["Werbung Muster GmbH", "Rechnung 77", "Gesamt 500,00 EUR", ...lines].join("\n"), OWN).fields.supplierUid?.value;
  const own = "UID: DE246813573";

  for (const note of [
    "Steuerschuldnerschaft des Leistungsempfängers",
    "Übergang der Steuerschuld auf den Leistungsempfänger",
    "Die Steuerschuld geht gem. § 19 Abs. 1 UStG auf den Leistungsempfänger über.",
    "Die Steuerschuld geht gem. § 19 Abs. 1 UStG auf den\nLeistungsempfänger über.",
    "Der Leistungsempfänger schuldet die Umsatzsteuer",
    "Die Umsatzsteuer ist vom Leistungsempfänger abzuführen",
    "Reverse charge: VAT to be accounted for by the customer",
    "Reverse charge: customer to account for VAT",
  ])
    test(note, () => {
      expect(uid(note, own)).toBe("DE246813573");
      expect(uid(`${note} ${own}`)).toBe("DE246813573");
    });

  test("customer blocks are still left out", () => {
    for (const label of ["Rechnungsempfänger", "Leistungsempfänger:", "Kunde: Berta Beispiel", "Customer"]) expect(uid(label, own)).toBeUndefined();
    expect(uid("UID des Leistungsempfängers: DE246813573")).toBeUndefined();
    expect(uid("Steuerschuldnerschaft des Leistungsempfängers, UID des Kunden: DE246813573")).toBeUndefined();
    expect(uid("Übergang der Steuerschuld", "Kunde: Berta Beispiel", own)).toBeUndefined();
    expect(uid("Übergang der Steuerschuld. Umsatzsteuer-ID des Leistungsempfängers DE246813573")).toBeUndefined();
    expect(uid("Übergang der Steuerschuld, Steuernummer des Kunden DE246813573")).toBeUndefined();
    expect(uid("Übergang der Steuerschuld nach § 19 UStG. Unternehmen des Kunden DE246813573")).toBeUndefined();
  });

  test("a UID right after the customer in the note is the customer's", () => {
    const note = "Übergang der Steuerschuld auf den Kunden ATU24681351";
    expect(uid(note)).toBeUndefined();
    expect(uid(note, own)).toBe("DE246813573");
  });
});

describe("supplier name", () => {
  const name = (...lines: string[]) => extractWithRules([...lines, "Rechnung 12", "Summe 10,00 EUR"].join("\n"), OWN).fields.supplierName?.value;

  test("words that only contain tel, fax, uid or iban", () => {
    for (const n of ["Hotel Muster GmbH", "Muster Telekom AG", "Guido Muster e.U.", "Halifax Trading Ltd.", "Pension Kastell"]) expect(name(n)).toBe(n);
  });

  test("contact lines are still no name", () => {
    for (const l of ["Tel. 01 234 56", "Tel 01/234 56 78", "Telefon 01 234 56", "TELEFAX 01 234 57", "Telefonnr. 01 23", "Fax 01 234 57", "UID ATU 246", "IBAN AT48", "IBANAT48", "Telephone 01 234 56", "Telefonisch erreichbar Mo-Fr", "Telekopie 01 234", "Telef. 01 234"])
      expect(name(l, "Muster Handel")).toBe("Muster Handel");
  });
});

// receipt text comes from strangers: no pattern may take quadratic time (limits are generous, the real time is some ms)
describe("long hostile text", () => {
  const cases: Record<string, string> = {
    dates: `Summe ${"20.10. ".repeat(30_000)}`,
    customers: "kunde".repeat(40_000),
    notes: "steuerschuld den kunde ".repeat(9_000),
    periods: "Umtausch, innerhalb ( • ".repeat(9_000),
    own: "Mustermann ".repeat(18_000),
  };
  for (const [name, text] of Object.entries(cases))
    test(name, () => {
      const start = performance.now();
      extractWithRules(text, OWN);
      expect(performance.now() - start).toBeLessThan(1_000);
    });
});

describe("observationsToText", () => {
  test("joins label and amount on the same baseline, in reading order", () => {
    const text = observationsToText([
      { text: "17,11", confidence: 1, box: [0.57, 0.508, 0.12, 0.039] },
      { text: "SUMME EUR", confidence: 1, box: [0.06, 0.497, 0.23, 0.031] },
      { text: "BILLA AG", confidence: 1, box: [0.27, 0.047, 0.2, 0.031] },
    ]);
    expect(text).toBe("BILLA AG\nSUMME EUR   17,11");
  });
});

describe("category rules", () => {
  const cases: [string, string][] = [
    ["Elektrotechnik Huber GmbH\nElektroinstallation Büro, Austausch FI-Schalter\nArbeitszeit 2,5 Std.", "instandhaltung"],
    ["Installateur Meier\nHeizungswartung Therme, Dichtungen", "instandhaltung"],
    ["Rechnung Nr. 42\nReparatur Bürotür, Schloss getauscht", "instandhaltung"],
    ["Klimaservice Wien\nWartung Klimaanlage Büro", "instandhaltung"],
    ["Malermeister Gruber\nMalerarbeiten Besprechungsraum", "instandhaltung"],
    ["Autohaus Wiesinger\nKFZ-Werkstätte: Reparatur Bremsen, Pickerl §57a", "kfz"],
    ["Softwarewartung Jahreslizenz ERP", "software_abos"],
    ["Mustermann Steuerberatung GmbH\nJahresabschluss 2025", "beratung"],
    ["Gasthaus Zur Post\n2x Getränke", "bewirtung"],
    ["Freelancer-Plattform\nVermittlungsprovision Oktober", "provisionen"],
    ["Autobank\nLeasingrate November", "kfz_leasing"],
    ["Raiffeisen Leasing\nLeasingentgelt KFZ, Kennzeichen W-12345X", "kfz_leasing"],
    ["Porsche Bank\nLeasingrate Jänner inkl. KFZ-Service und Versicherung", "kfz_leasing"],
    ["Mobility GmbH\nFahrzeugleasing Dezember", "kfz_leasing"],
    ["Autohaus Wiesinger\nKFZ-Service, Leasingvertrag 4711", "kfz"],
    ["Autohaus Wiesinger\nReparatur Bremsen\nKauf, Leasing, Versicherung", "kfz"],
    ["LeasePlan\nLeasingrate Mai", "kfz_leasing"],
    ["Arval Austria\nFull-Service-Leasing Rate Mai, Kia EV6", "kfz_leasing"],
    ["Technikleasing GmbH\nLeasingrate Notebook 3/36, automatische Abbuchung", "miete"],
    ["Bürotechnik Huber\nLeasingvertrag Kopierer", "miete"],
    ["Hausverwaltung Berger\nMiete Lokal 3 inkl. Betriebskosten", "miete"],
    ["Hausverwaltung Berger\nAbrechnung der Betriebskosten 2025", "betriebskosten"],
  ];
  for (const [text, key] of cases) {
    test(`${text.split("\n")[0]} → ${key}`, () => expect(findCategory(text)?.value).toBe(key as never));
  }

  test("our own name on the receipt says nothing about the category", () => {
    const ctx = { ownName: "Berta Muster Softwareentwicklung" };
    const category = (...lines: string[]) => extractWithRules(["Blumen Beispiel", ...lines, "Strauß 35,00", "Summe 35,00 EUR"].join("\n"), ctx).fields.category?.value;
    expect(category("Berta Muster Softwareentwicklung")).toBeUndefined();
    expect(category("An: BERTA MUSTER   SOFTWAREENTWICKLUNG, Wien")).toBeUndefined();
    expect(category("Berta Muster", "Softwareentwicklung")).toBeUndefined();
    // the receipt's own words still count
    expect(category("Berta Muster Softwareentwicklung", "Hosting Oktober")).toBe("software_abos");
    // printed without the legal form; a single word is too general for that
    expect(findCategory("Berta Muster Softwareentwicklung", "Berta Muster Softwareentwicklung e.U.")).toBeUndefined();
    expect(findCategory("Muster Software", "Muster Software GmbH")).toBeUndefined();
    expect(findCategory("Hotel Beispiel", "Hotel GmbH")?.value).toBe("reise");
    expect(findCategory("Mustermann Softwareentwicklung", "Mustermann")?.value).toBe("software_abos");
    expect(findCategory("Hosting", "")?.value).toBe("software_abos");
  });

  test("trade keywords override the model category unless it is very sure", () => {
    const text = "Elektro Gruber GmbH\nElektroinstallation, Störungsbehebung\nArbeitszeit 2 Std.";
    const rules = extractWithRules(text).fields;
    expect(rules.category).toMatchObject({ value: "instandhaltung", confidence: 0.7 });
    const unsure = mapLlmOutput({ category: "hardware_gwg", confidence: { category: 0.4 } });
    expect(mergeFields(unsure, rules).category?.value).toBe("instandhaltung");
    const fairlySure = mapLlmOutput({ category: "wareneinkauf", confidence: { category: 0.72 } });
    expect(mergeFields(fairlySure, rules).category?.value).toBe("instandhaltung");
    const fuel = extractWithRules("GUTMANN GMBH\nDISK TANKSTELLE\n*ZP01 EURO SUPER 10,19L 18,59*B").fields;
    expect(mergeFields(fairlySure, fuel).category?.value).toBe("kfz");
    const sure = mapLlmOutput({ category: "wareneinkauf", confidence: { category: 0.9 } });
    expect(mergeFields(sure, rules).category?.value).toBe("wareneinkauf");
    // generic keywords stay a weak hint
    expect(findCategory("Lieferung Papier und Toner")?.confidence).toBe(0.45);
  });
});

describe("GWG limit", () => {
  const receipt = (net: string, tax: string, gross: string) =>
    `Apple Store Wien\nRechnung Nr. 4711\nRechnungsdatum 01.10.2026\nMacBook Pro 14\nNetto ${net} EUR\n20% USt ${tax} EUR\nGesamtbetrag ${gross} EUR`;

  test("a laptop above 1.000 € net is an Anlagegut, up to the limit GWG", () => {
    const big = extractWithRules(receipt("1.999,00", "399,80", "2.398,80")).fields;
    expect(big.category?.value).toBe("anlagen");
    expect(big.category?.note).toContain("GWG");
    const small = extractWithRules(receipt("1.000,00", "200,00", "1.200,00")).fields;
    expect(small.category?.value).toBe("hardware_gwg");
  });

  test("Kleinunternehmer compare the gross amount; other categories untouched", () => {
    const row = [{ netCents: 90000, grossCents: 108000 }];
    const gwg = { value: "hardware_gwg" as const, confidence: 0.45, source: "rules" as const };
    expect(gwgOrAsset(gwg, row, 108000, false)?.value).toBe("hardware_gwg");
    expect(gwgOrAsset(gwg, row, 108000, true)?.value).toBe("anlagen");
    expect(gwgOrAsset(gwg, [], 150000, false)?.value).toBe("anlagen"); // no tax table: the total
    const buero = { ...gwg, value: "buero" as const };
    expect(gwgOrAsset(buero, row, 500000, true)).toBe(buero);
    expect(gwgOrAsset(undefined, row, 500000, true)).toBeUndefined();
  });
});

describe("shortDescription", () => {
  const cases: [string, string][] = [
    ["Hosting Oktober 2026", "Hosting Oktober 2026"],
    ["Elektroinstallationsarbeiten im Büro inkl. Material und Anfahrt laut Regiebericht", "Elektroinstallationsarbeiten im Büro inkl. Material"],
    ["Monatliches Abonnement für Google Workspace Business Starter (5 Benutzer)", "Monatliches Abonnement für Google Workspace Business"],
    ["Reparatur der Heizungsanlage. Austausch des Ventils und Entlüftung", "Reparatur der Heizungsanlage"],
    ["Beratungsleistung für die Erstellung der Steuererklärung und Beilagen", "Beratungsleistung für die Erstellung der Steuererklärung"],
    ["Wartung - Klimaanlage Büro", "Wartung - Klimaanlage Büro"],
    ["Toner,\nPapier", "Toner"],
  ];
  for (const [input, expected] of cases) {
    test(input, () => {
      const out = shortDescription(input);
      expect(out).toBe(expected);
      expect(out.length).toBeLessThanOrEqual(60);
      expect(out.split(" ").length).toBeLessThanOrEqual(6);
    });
  }

  test("model descriptions are shortened", () => {
    const fields = mapLlmOutput({ description: "Lieferung und Montage einer neuen Beleuchtung im Büro inklusive Material" });
    expect(fields.description?.value).toBe("Lieferung und Montage einer neuen Beleuchtung");
  });
});

describe("groundIdentifiers", () => {
  const text = "Papierwerk Graz KG\nUID: ATU 1469 7808\nIBAN AT61 1904 3002 3457 3201\nGesamt € 104,88";
  const own = { ownUid: "ATU12345678", ownIban: "AT47 9999 9000 1234 5678" };

  test("keeps identifiers printed on the receipt, in any spacing", () => {
    const fields = groundIdentifiers(mapLlmOutput({ supplierUid: "ATU14697808", iban: "AT611904300234573201" }), text, own);
    expect(fields.supplierUid?.value).toBe("ATU14697808");
    expect(fields.iban?.value).toBe("AT611904300234573201");
  });

  test("drops identifiers the model made up or took from the prompt", () => {
    const noUid = "Papierwerk Graz KG\nRechnung PW-1093\nGesamt € 104,88";
    const fields = groundIdentifiers(mapLlmOutput({ supplierUid: "ATU12345678", iban: "AT479999900012345678", supplierName: "Papierwerk Graz KG" }), noUid, own);
    expect(fields.supplierUid).toBeUndefined();
    expect(fields.iban).toBeUndefined();
    expect(fields.supplierName?.value).toBe("Papierwerk Graz KG");
  });

  test("drops our own UID even when it is printed (we are the recipient)", () => {
    const fields = groundIdentifiers(mapLlmOutput({ supplierUid: "ATU12345678" }), `${text}\nKunde UID: ATU12345678`, own);
    expect(fields.supplierUid).toBeUndefined();
  });

  test("without receipt text (image only) nothing can be checked", () => {
    const fields = groundIdentifiers(mapLlmOutput({ supplierUid: "ATU14697808" }), "", own);
    expect(fields.supplierUid?.value).toBe("ATU14697808");
  });
});

describe("detectAmountBasis", () => {
  const basis = (text: string) => detectAmountBasis(text, extractWithRules(text, OWN).fields);
  const PAPIERWERK = `Papierwerk Graz KG
Kornmarkt 3, 8010 Graz
Rechnung PW-1093 21.05.2026
Druckerpapier A4, 5×500 Blatt € 24,90
Notizbücher (3 Stk.) € 19,50
Toner schwarz € 43,00
Netto € 87,40
USt 20 % € 17,48
Gesamt € 104,88
Vielen Dank für Ihren Auftrag!`;

  test("item lines adding up to the net total → net", () => {
    expect(basis(PAPIERWERK)).toMatchObject({ value: "net", confidence: 0.85 });
    expect(basis(SERVICE_AT)).toMatchObject({ value: "net", confidence: 0.85 });
  });

  test("item lines adding up to the gross total → gross", () => {
    expect(basis(SUPERMARKET)).toMatchObject({ value: "gross", confidence: 0.85 });
    expect(basis(RESTAURANT)).toMatchObject({ value: "gross", confidence: 0.85 });
  });

  test("a bare total line without a label ends the items (garbled OCR of a hut's till receipt)", () => {
    const text = HUT;
    // the model's broken tax lines (net/gross mixed up) still give the right gross total
    const fields = mapLlmOutput({
      grossTotal: 91.1,
      vatTreatment: "domestic",
      taxLines: [
        { ratePercent: 10, net: 69.6, tax: 3.58, gross: 73.18 },
        { ratePercent: 20, net: 17.5, tax: 1.92, gross: 19.42 },
      ],
    });
    expect(detectAmountBasis(text, fields)).toMatchObject({ value: "gross", confidence: 0.85 });
  });

  test("without item amounts the wording decides", () => {
    const fields = extractWithRules(SERVICE_AT, OWN).fields;
    expect(detectAmountBasis("Beratung laut Angebot\nzzgl. 20 % USt", fields)?.value).toBe("net");
    expect(detectAmountBasis("Beratung laut Angebot\nBetrag inkl. 20 % USt", fields)?.value).toBe("gross");
    expect(detectAmountBasis("Beratung laut Angebot\nBankomat", fields)).toMatchObject({ value: "gross", confidence: 0.55 });
    expect(detectAmountBasis("Beratung laut Angebot", fields)).toBeUndefined();
  });

  test("no VAT, no difference: reverse charge gets no basis", () => {
    expect(basis(SAAS_IE)).toBeUndefined();
  });
});

describe("repairGrossTaxLines", () => {
  const brokenModel = () =>
    mapLlmOutput({
      grossTotal: 91.1,
      vatTreatment: "domestic",
      taxLines: [
        { ratePercent: 10, net: 69.6, tax: 3.58, gross: 73.18 },
        { ratePercent: 20, net: 17.5, tax: 1.92, gross: 19.42 },
      ],
    });

  test("recomputes the rows from the one gross amount per rate that makes the total", () => {
    expect(repairGrossTaxLines(HUT, brokenModel())).toEqual([
      { taxRateBp: 1000, grossCents: 6960, netCents: 6327, taxCents: 633 },
      { taxRateBp: 2000, grossCents: 2150, netCents: 1792, taxCents: 358 },
    ]);
  });

  test("leaves consistent tax lines alone", () => {
    expect(repairGrossTaxLines(SUPERMARKET, extractWithRules(SUPERMARKET, OWN).fields)).toBeUndefined();
  });

  test("no repair when more than one combination makes the total", () => {
    const text = "10% 50,00 40,00\n20% 50,00 60,00";
    const fields = mapLlmOutput({
      grossTotal: 100,
      taxLines: [
        { ratePercent: 10, net: 50, tax: 1, gross: 51 },
        { ratePercent: 20, net: 50, tax: 1, gross: 51 },
      ],
    });
    expect(repairGrossTaxLines(text, fields)).toBeUndefined();
  });
});

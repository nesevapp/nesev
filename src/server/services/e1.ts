import { CITY_MAX, STREET_RE } from "../../shared/e1a-report";
import { buildE1, E1A_XML_BLOCKS, type E1Report, type E1Result } from "../../shared/e1";
import { annualDueDate } from "../../shared/tax-report";
import type { DbOrTx } from "../db/client";
import { annualXml, annualXmlErrors, blockElement, kzElement, textElement, type XmlElement } from "./annual-xml";
import { computeE1a } from "./e1a";
import { computeEar, type EarReport, TaxData } from "./tax";
import { getAnswers } from "./tax-answers";
import { type SteuernummerResult, type XmlMeta } from "./tax-xml";
import { computeYearEnd } from "./tax-years";

// Einkommensteuererklärung (E 1) with the Beilage E 1a in it: view and FinanzOnline file. What it covers and the checks
// on the figures are in src/shared/e1.ts; the envelope is annual-xml.ts. There is no file for the E 1a alone (the schema
// has no such ANBRINGEN). Name, address and family status aren't in the schema: FinanzOnline has them.

export type E1View = E1Result & {
  /** § 134 Abs 1 BAO, filed electronically */
  dueDate: string;
  /** warnings of the EAR and the year-end result; the page shows them at the top, the pre-check of the file repeats them */
  recordWarnings: string[];
};

/** No income, no expense, nothing unpaid or incomplete dated in the year. */
const nothingRecorded = (ear: EarReport) => !ear.incomeCents && !ear.expensesCents && !ear.income.some((i) => i.sources.length) && !ear.unpaid.length && !ear.warnings.length;

export function computeE1(db: DbOrTx, year: number, today: string): E1View {
  return db.transaction((tx) => {
    const data = new TaxData(tx);
    const ear = computeEar(data, year, { sources: true });
    const report = computeYearEnd(data, year, { ear });
    const e1 = buildE1({
      e1a: computeE1a(tx, year, today, { ear, report }),
      answers: getAnswers(tx, year),
      taxAdvice: report.supported ? report.taxAdvice : null,
      empty: nothingRecorded(ear),
    });
    // errors of the E 1a already
    const known = new Set([...ear.incompleteSales, ...ear.deductedTwice.filter((e) => e.kind === "all")].map((x) => x.warning));
    const earWarnings = ear.warnings.filter((w) => !known.has(w));
    return { ...e1, dueDate: annualDueDate(year), recordWarnings: [...earWarnings, ...(report.supported ? report.warnings : [])] };
  });
}

/** What to look at before the file is sent (German), each once. */
export function e1FileWarnings(r: E1View): string[] {
  return r.supported ? [...new Set([...r.warnings, ...r.e1a.warnings, ...r.recordWarnings])] : [];
}

/** Printable characters of ISO-8859-1, the encoding of the file. */
const LATIN1_RE = /^[\x20-\x7e\xa0-\xff]*$/;

/** Everything that blocks the file (German): questions, unsupported income, the E 1a, and what the schema refuses. */
export function e1XmlErrors(r: E1Report, fastnr: SteuernummerResult, today: string): string[] {
  const errors = annualXmlErrors("E1", r.year, fastnr, today);
  const open = r.errors.filter((e) => e.kind === "open");
  if (open.length) errors.push(`${open.length === 1 ? "Eine Frage" : `${open.length} Fragen`} zur E 1 noch offen: ${open.map((e) => e.text).join(" ")}`);
  for (const e of r.errors) {
    if (e.kind === "open") continue;
    if (e.kind === "unsupported") errors.push(`${e.text} Trag die E 1 in FinanzOnline von Hand ein, die Werte der Beilage E 1a stehen auf dieser Seite.`);
    else errors.push(e.kind === "e1a" ? `Beilage E 1a: ${e.text}` : e.text);
  }
  // Betriebsanschrift: only warnings in the E 1a view, because the form in FinanzOnline can be filled in differently
  const settings = "Bitte in den Einstellungen unter „Unternehmen“ anpassen.";
  const { street, city, country } = r.e1a.header.address;
  if (street.trim() && !STREET_RE.test(street.trim())) errors.push(`Straße der Betriebsanschrift: höchstens 37 Zeichen, nur Buchstaben, Ziffern und einfache Satzzeichen. ${settings}`);
  if (city.trim().length > CITY_MAX) errors.push(`Ort der Betriebsanschrift: höchstens ${CITY_MAX} Zeichen. ${settings}`);
  if (!LATIN1_RE.test(city.trim())) errors.push(`Der Ort der Betriebsanschrift enthält Zeichen, die in der Datei nicht möglich sind. ${settings}`);
  if (country !== "AT") errors.push("Die Betriebsanschrift liegt nicht in Österreich: Dafür erstellt nesev keine Datei. Trag die E 1 in FinanzOnline von Hand ein.");
  return errors;
}

/** E 1 upload file. Call e1XmlErrors first; this function doesn't validate. Send it as ISO-8859-1. */
export function e1Xml(r: E1Report, meta: XmlMeta): string {
  const { header: h, lines } = r.e1a;
  const yes = (tag: string, on: boolean) => textElement(tag, on ? "J" : "");
  const kz = (k: string): XmlElement | null => {
    const line = lines.find((l) => l.kz === k);
    return line ? kzElement(k, line.amountCents, { zero: line.mandatory }) : null;
  };
  const e1a = blockElement("EINZELUNTERNEHMER", [
    blockElement("ALLGEMEIN", [
      textElement("ADR_BETR", h.address.street.trim()),
      textElement("PLZ_BETR", h.address.zip.trim()),
      textElement("ORT_BETR", h.address.city.trim()),
      // BMF code list "Staaten", not ISO; "A" is mandatory for Austria too ("Prüfungen" p. 33)
      textElement("STAAT_BETR", "A"),
      textElement("BRKZ", h.branchCode ?? ""),
      yes("MIBETR", h.mixedBusiness),
      yes("GWA43", h.method === "GWA43"),
      yes("GWA171", h.method === "GWA171"),
      textElement("WJ_A", h.businessFrom, "datum"),
      textElement("WJ_E", h.businessTo, "datum"),
      yes("GWAUSTB", h.vatSystem === "gross"),
      yes("GWAUSTN", h.vatSystem === "net"),
    ]),
    blockElement("ERTRAEGE_EINNAHMEN", E1A_XML_BLOCKS.ERTRAEGE_EINNAHMEN.map(kz)),
    blockElement("AUFWENDUNGEN_AUSGABEN", E1A_XML_BLOCKS.AUFWENDUNGEN_AUSGABEN.map(kz)),
    blockElement(
      "GEWINN_VERLUST",
      E1A_XML_BLOCKS.GEWINN_VERLUST.flatMap((k) => (k === "9227" ? [yes("GRUNDFB", h.basicAllowanceWaived), kz(k)] : [kz(k)])),
    ),
  ]);
  const profit = r.profit!;
  return annualXml({
    form: "E1",
    year: r.year,
    meta,
    body: [
      blockElement("BETRIEBLICHE_EINKUNFTSARTEN", [
        blockElement(profit.kz === "320" ? "EINKUENFTE_SELBST_ARBEIT" : "EINKUENFTE_GEWERBEBETRIEB", [
          e1a,
          blockElement("EINKUNFTSVERTEILUNG", [kzElement(profit.kz, profit.amountCents, { zero: true })]),
        ]),
      ]),
      blockElement("AUSSERBETRIEBLICHE_EINKUNFTSARTEN", [
        blockElement("EINKUENFTE_NICHTSELBST_ARBEIT", [blockElement("LOHNSTEUERPFLICHTIGE", [textElement("ANZBEZ", String(r.employers))])]),
      ]),
    ],
  });
}

export const e1FileName = (year: number) => `e1-${year}-finanzonline.xml`;

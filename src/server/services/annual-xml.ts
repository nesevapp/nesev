import { type SteuernummerResult, type XmlMeta, infoDaten, escapeXml, xmlAmount } from "./tax-xml";

// Envelope of the BMF upload file "Jahreserklärungen" (JAHR_ERKL), shared by the annual returns (U1, E1).
// Sources: bmf.gv.at → FinanzOnline → Informationen für Softwarehersteller → Jahreserklärungen, per year:
// XSD (2025: Stand 21.11.2025, 2026: Stand 04.11.2026), "XML-Struktur" and "Allgemeines" (element order, "VORZEICHEN sind
// bei den Kennzahlen NUR dann anzuführen, wenn es sich tatsächlich um negative Beträge handelt").
// The element order is fixed by the schema (xs:sequence), so callers list the elements in that order.

/** Years whose schema was checked. A new year needs its XSD in test-annual-xsd.ts and a look at the changes. */
export const ANNUAL_XML_YEARS: readonly number[] = [2025, 2026];

export type AnnualForm = "U1" | "E1";

export interface XmlElement {
  tag: string;
  type?: "kz" | "datum" | "jahrmonat";
  content: string | XmlElement[];
}

/** An element with text, or null for an empty text (left out). */
export const textElement = (tag: string, value: string, type?: XmlElement["type"]): XmlElement | null => (value ? { tag, type, content: escapeXml(value) } : null);

/** A Kennzahl; zero is left out unless `zero` (mandatory or meaningful 0). `tag` for amounts without a number (e.g. KUE). */
export function kzElement(kz: string, cents: number, { zero = false, tag = `KZ${kz}` }: { zero?: boolean; tag?: string } = {}): XmlElement | null {
  return cents === 0 && !zero ? null : { tag, type: "kz", content: xmlAmount(cents) };
}

/** A block; left out when nothing in it is filled. */
export function blockElement(tag: string, children: readonly (XmlElement | null)[]): XmlElement | null {
  const content = children.filter((c) => c !== null);
  return content.length ? { tag, content } : null;
}

function render(e: XmlElement, depth: number): string {
  const indent = "\t".repeat(depth);
  const open = `${indent}<${e.tag}${e.type ? ` type="${e.type}"` : ""}>`;
  if (typeof e.content === "string") return `${open}${e.content}</${e.tag}>`;
  return [open, ...e.content.map((c) => render(c, depth + 1)), `${indent}</${e.tag}>`].join("\n");
}

export interface AnnualReturn {
  form: AnnualForm;
  year: number;
  meta: XmlMeta;
  /** further elements of ALLGEMEINE_DATEN, after KUNDENINFO */
  general?: readonly (XmlElement | null)[];
  /** the blocks after ALLGEMEINE_DATEN */
  body: readonly (XmlElement | null)[];
}

/** One return per file. Text of callers may hold umlauts: send it as the declared ISO-8859-1 (Buffer.from(xml, "latin1")). */
export function annualXml({ form, year, meta, general = [], body }: AnnualReturn): string {
  const generalData = blockElement("ALLGEMEINE_DATEN", [
    textElement("ANBRINGEN", form),
    textElement("ZR", String(year)),
    textElement("FASTNR", meta.fastnr),
    textElement("KUNDENINFO", `nesev ${form} ${year}`),
    ...general,
  ]);
  return [
    '<?xml version="1.0" encoding="iso-8859-1"?>',
    "<ERKLAERUNGS_UEBERMITTLUNG>",
    infoDaten(meta),
    '\t<JAHRESERKLAERUNG art="JAHR_ERKL">',
    `\t\t<ERKLAERUNG art="${form}">`,
    "\t\t\t<SATZNR>1</SATZNR>",
    ...[generalData, ...body].filter((e) => e !== null).map((e) => render(e, 3)),
    "\t\t</ERKLAERUNG>",
    "\t</JAHRESERKLAERUNG>",
    "</ERKLAERUNGS_UEBERMITTLUNG>",
    "",
  ].join("\n");
}

/** Errors every annual return shares (German). `today` = "YYYY-MM-DD". */
export function annualXmlErrors(form: AnnualForm, year: number, fastnr: SteuernummerResult, today: string): string[] {
  const errors: string[] = [];
  const name = form === "U1" ? "U 1" : "E 1";
  if (!fastnr.ok) errors.push(fastnr.error);
  // the annual schemas start at 02 000 0010 (the UVA one at 01 …)
  else if (Number(fastnr.fastnr) < 20_000_010) errors.push(`Steuernummer: unbekannte Finanzamtsnummer „${fastnr.fastnr.slice(0, 2)}“.`);
  if (!ANNUAL_XML_YEARS.includes(year)) {
    errors.push(`Die ${name}-Datei gibt es in nesev nur für ${ANNUAL_XML_YEARS.join(" und ")}: Das Format ändert sich jedes Jahr. Für ${year} die Werte in FinanzOnline direkt eintragen.`);
  }
  if (`${year}-12-31` >= today) errors.push(`Das Jahr ${year} ist noch nicht abgeschlossen: Die ${name} umfasst das ganze Kalenderjahr.`);
  return errors;
}

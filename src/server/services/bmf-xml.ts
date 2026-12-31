import { centsToDecimal } from "../../shared/money";

// Building blocks of the FinanzOnline upload files (UVA/ZM: tax-xml.ts, annual returns: annual-xml.ts, the VAT form both
// UVA and U 1 fill: vat-form.ts). The element order is fixed by the schemas (xs:sequence), so callers list the elements in
// that order.

export interface XmlMeta {
  fastnr: string;
  /** creation time (local) */
  now: Date;
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const pad = (n: number) => String(n).padStart(2, "0");

export function infoDaten(meta: XmlMeta): string {
  const d = meta.now;
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return [
    "\t<INFO_DATEN>",
    "\t\t<ART_IDENTIFIKATIONSBEGRIFF>FASTNR</ART_IDENTIFIKATIONSBEGRIFF>",
    `\t\t<IDENTIFIKATIONSBEGRIFF>${meta.fastnr}</IDENTIFIKATIONSBEGRIFF>`,
    "\t\t<PAKET_NR>1</PAKET_NR>",
    `\t\t<DATUM_ERSTELLUNG type="datum">${date}</DATUM_ERSTELLUNG>`,
    `\t\t<UHRZEIT_ERSTELLUNG type="uhrzeit">${time}</UHRZEIT_ERSTELLUNG>`,
    "\t\t<ANZAHL_ERKLAERUNGEN>1</ANZAHL_ERKLAERUNGEN>",
    "\t</INFO_DATEN>",
  ].join("\n");
}

export interface XmlElement {
  tag: string;
  type?: "kz" | "datum" | "jahrmonat";
  content: string | XmlElement[];
}

/** An element with text, or null for an empty text (left out). */
export const textElement = (tag: string, value: string, type?: XmlElement["type"]): XmlElement | null => (value ? { tag, type, content: escapeXml(value) } : null);

/** A Kennzahl; zero is left out unless `zero` (mandatory or meaningful 0). `tag` for amounts without a number (e.g. KUE). */
export function kzElement(kz: string, cents: number, { zero = false, tag = `KZ${kz}` }: { zero?: boolean; tag?: string } = {}): XmlElement | null {
  return cents === 0 && !zero ? null : { tag, type: "kz", content: centsToDecimal(cents) };
}

/** A block; left out when nothing in it is filled. */
export function blockElement(tag: string, children: readonly (XmlElement | null)[]): XmlElement | null {
  const content = children.filter((c) => c !== null);
  return content.length ? { tag, content } : null;
}

export function renderXml(e: XmlElement, depth: number): string {
  const indent = "\t".repeat(depth);
  const open = `${indent}<${e.tag}${e.type ? ` type="${e.type}"` : ""}>`;
  if (typeof e.content === "string") return `${open}${e.content}</${e.tag}>`;
  return [open, ...e.content.map((c) => renderXml(c, depth + 1)), `${indent}</${e.tag}>`].join("\n");
}

/** The filled ones of a list of elements, one string each. */
export const renderAll = (elements: readonly (XmlElement | null)[], depth: number): string[] => elements.filter((e) => e !== null).map((e) => renderXml(e, depth));

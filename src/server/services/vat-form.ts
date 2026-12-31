import { centsToDecimal } from "../../shared/money";
import type { IncompleteSale } from "./asset-sales";
import { blockElement, kzElement, type XmlElement } from "./bmf-xml";

// What the UVA (U 30) and the annual return (U 1) share in FinanzOnline: the same Kennzahlen in the same blocks and order,
// and the same sum checks on upload (BMF "Prüfungen Umsatzsteuervoranmeldung ab 7/2026" and "Prüfungen Jahreserklärung").

type VatLines = readonly { kz: string; amountCents: number }[];

/** KZ 066 > KZ 057 is refused by the BMF rules; how to correct it isn't settled (docs/tax-notes.md 36). */
const RC_INPUT_VAT_ADVICE =
  "Meist hat die Gutschrift eines ausländischen Lieferanten einen anderen betrieblichen oder abziehbaren Anteil als die Rechnung dazu: Vergleiche beide Anteile bei deinen Reverse-Charge-Ausgaben. Stimmen sie, kläre mit dem Finanzamt, wo die Differenz einzutragen ist (z. B. als Berichtigung in KZ 067, mit Minus, weil sie die Zahllast senkt), und gib die Werte direkt in FinanzOnline ein.";

/** Sums FinanzOnline checks on upload, German. */
export function vatSumErrors(lines: VatLines): string[] {
  const errors: string[] = [];
  const v = (kz: string) => lines.find((l) => l.kz === kz)?.amountCents ?? 0;
  const sum = (...ks: string[]) => ks.reduce((s, k) => s + v(k), 0);
  const taxable = v("000") - v("021");
  const exempt = sum("011", "017", "016");
  const rated = sum("022", "029", "006", "037");
  if (exempt > taxable) errors.push("Die steuerfreien Umsätze (KZ 011/016/017) sind größer als KZ 000 abzüglich KZ 021.");
  else if (rated !== taxable - exempt) {
    errors.push(`KZ 022 + 029 + 006 + 037 (${centsToDecimal(rated)}) ≠ KZ 000 − 021 − steuerfreie Umsätze (${centsToDecimal(taxable - exempt)}): FinanzOnline würde die Datei ablehnen.`);
  }
  if ((v("065") || v("071")) && !v("070")) errors.push("KZ 065 bzw. 071 ohne innergemeinschaftliche Erwerbe in KZ 070.");
  if (v("071") > v("070")) errors.push("KZ 071 ist größer als KZ 070.");
  const acquisitions = sum("072", "073", "008", "088");
  if (acquisitions !== v("070") - v("071")) errors.push(`KZ 072 + 073 + 008 + 088 (${centsToDecimal(acquisitions)}) ≠ KZ 070 − 071 (${centsToDecimal(v("070") - v("071"))}).`);
  if (v("066") && !v("057")) errors.push(`KZ 066 (Vorsteuer Reverse Charge) ohne Steuerschuld in KZ 057. ${RC_INPUT_VAT_ADVICE}`);
  else if (v("066") > v("057")) errors.push(`KZ 066 (Vorsteuer Reverse Charge) ist größer als die Steuerschuld in KZ 057. ${RC_INPUT_VAT_ADVICE}`);
  return errors;
}

/** Blocks a return while an asset sale lacks the data its turnover needs: the figures are known to be too low. */
export const incompleteSaleErrors = (sales: readonly IncompleteSale[], form: string): string[] =>
  sales.map((s) => `Anlagenverkauf ${s.number} ${s.name} ist unvollständig: Ohne USt-Satz und Zahlungsdatum fehlt der Erlös in der ${form}. In der Anlage unter „Ausscheiden bearbeiten“ ergänzen.`);

/** The blocks with the Kennzahlen, in schema order (only those nesev can fill). KZ 000 is mandatory, also as 0. */
export function vatBlocks(lines: VatLines): (XmlElement | null)[] {
  const values = new Map(lines.map((l) => [l.kz, l.amountCents]));
  const kz = (k: string) => kzElement(k, values.get(k) ?? 0, { zero: k === "000" });
  return [
    blockElement("LIEFERUNGEN_LEISTUNGEN_EIGENVERBRAUCH", [
      ...["000", "021"].map(kz),
      blockElement("STEUERFREI", ["011", "017", "016"].map(kz)),
      blockElement("VERSTEUERT", ["022", "029", "006", "037", "056", "057"].map(kz)),
    ]),
    blockElement("INNERGEMEINSCHAFTLICHE_ERWERBE", [...["070", "071"].map(kz), blockElement("VERSTEUERT_IGE", ["072", "073", "008", "088"].map(kz))]),
    blockElement("VORSTEUER", ["060", "061", "065", "066", "067", "090"].map(kz)),
  ];
}

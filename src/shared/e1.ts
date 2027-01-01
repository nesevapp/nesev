// Einkommensteuererklärung (E 1) for the simple case: one business (Beilage E 1a) and, if employed, the number of
// employers. Pure; the file for FinanzOnline is built in src/server/services/e1.ts. Everything else an E 1 can hold is
// not supported: a question per topic, and only „Nein“ to all of them allows a file. No tax is calculated.
//
// Sources: form E 1 2025, BMF "Prüfungen Jahreserklärung" 2025 (24.04.2026) pp. 1–12, "Prüfungen Einkünfte" 2025
// (23.12.2025) and 2026 (04.11.2026), "XML-Struktur" and XSD 2025 (21.11.2025) and 2026 (04.11.2026). The rules for the
// E 1 itself that concern a Kennzahl nesev fills: KZ 320/330 equal the result of the E 1a (bmfE1aResult), KZ 330 is sent
// with its sign, and 0 is a valid value. The rules for the E 1a are in e1a-report.ts.

import { businessClosedText, type E1aReport, type E1aResult } from "./e1a-report";
import { formatCents } from "./money";
import type { TaxYearAnswers } from "./schemas/tax-year";
import type { TaxAdvice } from "./year-end";

// ── Questions: is it the simple case? ───────────────────────────────────────────

/** `help`: one paragraph per line. `yes`: why there is no file then. */
export const E1_GATES = [
  { field: "hasSeveralBusinesses", label: "Mehrere Betriebe?", help: "Auch Beteiligungen an Personengesellschaften. nesev rechnet mit einem einzigen Betrieb.", yes: "Für jeden weiteren Betrieb ist eine eigene Beilage nötig, nesev kennt nur diesen einen." },
  { field: "hasRentalIncome", label: "Einkünfte aus Vermietung?", help: undefined, yes: "Einkünfte aus Vermietung (Beilage E 1b) erfasst nesev nicht." },
  { field: "hasForeignIncome", label: "Einkünfte aus dem Ausland?", help: "Zum Beispiel ausländischer Arbeitslohn oder Kapitalerträge. Auch „Ja“, wenn du im Ausland wohnst. Kunden im Ausland zählen nicht dazu.", yes: "Einkünfte aus dem Ausland oder einen Wohnsitz im Ausland erfasst nesev nicht." },
  { field: "hasCapitalIncome", label: "Kapitalerträge oder Kryptowährungen zu erklären?", help: "Nein, wenn deine Bank oder dein Broker die Steuer schon abgezogen hat und du nichts zurückholen willst.", yes: "Kapitalerträge (Beilage E 1kv) erfasst nesev nicht." },
  { field: "hasOtherIncome", label: "Andere Einkünfte?", help: "Zum Beispiel Privatverkäufe von Grundstücken, Funktionsgebühren oder Land- und Forstwirtschaft.", yes: "Andere Einkünfte erfasst nesev nicht." },
  { field: "hasLossCarryforward", label: "Offene Verluste aus Vorjahren?", help: "Verluste, die in früheren Jahren noch nicht mit anderen Einkünften verrechnet wurden.", yes: "Den Verlustabzug (KZ 462) füllt nesev nicht aus." },
  {
    field: "hasDeductionsOrCredits",
    label: "Absetzbeträge, Sonderausgaben, außergewöhnliche Belastungen oder Werbungskosten zu beantragen?",
    // form E 1 2025. To be claimed: points 4–6, 14, 15, 24 (L 1d), 25; p. 9: Familienbonus and the three Absetzbeträge
    // again even if the employer considered them. Automatic: point 24 (domestic Kirchenbeitrag and Spenden,
    // Öko-Sonderausgabenpauschale), 15.1 (Telearbeitspauschale); point 14 only if the employer didn't or got it wrong.
    help:
      "Ja zum Beispiel bei Familienbonus Plus, Alleinverdiener-, Alleinerzieher- oder erhöhtem Pensionistenabsetzbetrag, Mehrkindzuschlag, Kindermehrbetrag, Krankheitskosten, Steuerberatung bei einer Pauschalierung oder Ausgaben für deine Anstellung. Den Familienbonus und die drei Absetzbeträge musst du auch dann beantragen, wenn dein Arbeitgeber sie schon berücksichtigt hat, sonst kommt es zu einer Nachforderung.\n" +
      "Nein, wenn es nur um Kirchenbeitrag oder Spenden in Österreich, das Öko-Sonderausgabenpauschale oder das Telearbeitspauschale geht: Das Finanzamt berücksichtigt sie automatisch. Auch für das Pendlerpauschale ist nichts zu tun, wenn es dein Arbeitgeber schon in richtiger Höhe berücksichtigt hat.",
    yes: "Absetzbeträge, Sonderausgaben, außergewöhnliche Belastungen und Werbungskosten füllt nesev nicht aus.",
  },
] as const satisfies readonly { field: keyof TaxYearAnswers; label: string; help: string | undefined; yes: string }[];

export type E1Gate = (typeof E1_GATES)[number];

/** Unanswered is open, never „Nein“. */
export const openE1Gates = (a: TaxYearAnswers): E1Gate[] => E1_GATES.filter((g) => a[g.field] === undefined);

// ── E 1a inside the E 1 ─────────────────────────────────────────────────────────

/** Blocks of the E 1a and their Kennzahlen in the order of the BMF schema (xs:sequence), as far as nesev knows them. */
export const E1A_XML_BLOCKS = {
  ERTRAEGE_EINNAHMEN: ["9040", "9050", "9060"],
  AUFWENDUNGEN_AUSGABEN: ["9100", "9110", "9120", "9130", "9150", "9160", "9165", "9170", "9180", "9190", "9200", "9210", "9215", "9216", "9217", "9220", "9225", "9230", "9259"],
  // GRUNDFB (waiver) stands between 9221 and 9227
  GEWINN_VERLUST: ["9276", "9277", "9344", "9345", "9337", "9280", "9290", "9221", "9227", "9234"],
} as const;

/** "Prüfungen Einkünfte", formula for KZ 320 and KZ 330, reduced to the Kennzahlen above. */
const PLUS = ["9040", "9050", "9060", "9337", "9280", "9290", "9234"];
const MINUS = ["9100", "9110", "9120", "9130", "9150", "9160", "9165", "9170", "9180", "9190", "9200", "9210", "9215", "9216", "9217", "9220", "9225", "9230", "9259", "9221", "9227"];
/** Investitionsfreibetrag: Abs() in the formula, deducted whatever its sign */
const MINUS_ABS = ["9276", "9277", "9344", "9345"];

/** What FinanzOnline computes from the Kennzahlen; null = one of them is unknown here. */
export function bmfE1aResult(lines: readonly { kz: string; amountCents: number }[]): number | null {
  let sum = 0;
  for (const { kz, amountCents } of lines) {
    if (PLUS.includes(kz)) sum += amountCents;
    else if (MINUS.includes(kz)) sum -= amountCents;
    else if (MINUS_ABS.includes(kz)) sum -= Math.abs(amountCents);
    else return null;
  }
  return sum;
}

// ── Report ──────────────────────────────────────────────────────────────────────

/** Year of the form the wording comes from. */
export const E1_FORM_YEAR = 2025;

export const E1_PROFIT_KZ = {
  selbstaendig: { kz: "320", label: "Einkünfte aus selbständiger Arbeit" },
  gewerbe: { kz: "330", label: "Einkünfte aus Gewerbebetrieb" },
} as const;

/** `open`: not answered · `unsupported`: not the simple case · `e1a`: the Beilage isn't ready · `form`: would be refused. */
export interface E1Problem {
  kind: "open" | "unsupported" | "e1a" | "form";
  text: string;
  field?: keyof TaxYearAnswers;
}

export interface E1Report {
  supported: true;
  year: number;
  /** null = Art der Tätigkeit not answered */
  profit: { kz: "320" | "330"; label: string; amountCents: number; source: string } | null;
  /** point 13.1: Austrian employers and pension payers, 0 = none; null = not answered */
  employers: number | null;
  /** anything here: no file */
  errors: E1Problem[];
  /** those of the E 1a are not repeated here */
  warnings: string[];
  e1a: E1aReport;
}
export type E1Result = E1Report | { supported: false; year: number; reason: string };

export interface E1Input {
  e1a: E1aResult;
  answers: TaxYearAnswers;
  taxAdvice: TaxAdvice | null;
  /** nothing is recorded for the year */
  empty: boolean;
}

export function buildE1({ e1a, answers: a, taxAdvice, empty }: E1Input): E1Result {
  if (!e1a.supported) return e1a;
  const type = e1a.header.incomeType;
  const amountCents = e1a.totals.taxProfitCents;
  const out: E1Report = {
    supported: true,
    year: e1a.year,
    profit: type && { ...E1_PROFIT_KZ[type], amountCents, source: `Steuerlicher ${amountCents < 0 ? "Verlust" : "Gewinn"} laut Beilage E 1a` },
    employers: a.employers ?? null,
    errors: [],
    warnings: [],
    e1a,
  };
  if (a.employers === undefined) out.errors.push({ kind: "open", text: "Von wie vielen österreichischen Arbeitgebern hast du Lohn bekommen?", field: "employers" });
  for (const g of E1_GATES) {
    if (a[g.field] === undefined) out.errors.push({ kind: "open", text: g.label, field: g.field });
    else if (a[g.field]) out.errors.push({ kind: "unsupported", text: g.yes, field: g.field });
  }
  const closed = businessClosedText(e1a.header, e1a.year);
  if (closed) out.errors.push({ kind: "unsupported", text: closed });
  out.errors.push(...e1a.errors.map((e) => ({ kind: "e1a" as const, text: e.text, field: e.field })));
  const computed = bmfE1aResult(e1a.lines);
  if (computed !== amountCents)
    out.errors.push({
      kind: "form",
      text: computed === null ? "Die Beilage E 1a enthält eine Kennzahl, die nesev in der Datei nicht unterbringt. Bitte als Fehler in nesev melden." : `Die Kennzahlen der Beilage E 1a ergeben ${formatCents(computed)}, eingetragen wären ${formatCents(amountCents)}. Bitte als Fehler in nesev melden.`,
    });
  if (empty) out.warnings.push(`Für ${e1a.year} ist nichts erfasst. Prüf, ob das stimmt, bevor du die Erklärung abgibst.`);
  if (a.employers === 0 && a.otherJobIncomeCents)
    out.warnings.push(`Du hast Einkünfte aus einer anderen Arbeit angegeben (${formatCents(a.otherJobIncomeCents)}), aber 0 Arbeitgeber. War das eine Anstellung in Österreich, trag die Anzahl der Arbeitgeber ein.`);
  // § 18 Abs 1 Z 6 EStG, form L 1d 2025
  if (taxAdvice?.specialExpense && taxAdvice.amountCents !== 0)
    out.warnings.push(
      taxAdvice.amountCents === null
        ? `Von der gebuchten Steuer- und Rechtsberatung (${formatCents(taxAdvice.bookedCents)}) ist die Steuerberatung bei einer Pauschalierung eine Sonderausgabe (Beilage L 1d, KZ 460). Sie ist nicht in der Datei.`
        : `Steuerberatung ${formatCents(taxAdvice.amountCents)}: Bei einer Pauschalierung ist sie eine Sonderausgabe (Beilage L 1d, KZ 460). Sie ist nicht in der Datei. Willst du sie absetzen, trag die E 1 in FinanzOnline von Hand ein.`,
    );
  return out;
}

/** Freezes the E 1 with the year (tax-filings.ts). Empty while the kind of income is not answered. */
export function e1Rows(incomeType: TaxYearAnswers["incomeType"], taxProfitCents: number): { kz: string; label: string; amountCents: number }[] {
  return incomeType ? [{ ...E1_PROFIT_KZ[incomeType], amountCents: taxProfitCents }] : [];
}

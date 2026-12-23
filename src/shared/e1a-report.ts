// The Beilage E 1a as it is entered in FinanzOnline: header plus Kennzahlen in the order of the form, built from the
// year-end result (year-end.ts), and the BMF plausibility checks on it. Pure; sources and settings come from
// src/server/services/e1a.ts. Nothing is recalculated here: totals are those of the year-end result.
//
// Sources: form E 1a 2025 (version 24.10.2025), Ausfüllhilfe E 2 (2025), BMF "Prüfungen Jahreserklärung 2025"
// (24.04.2026) pp. 33–44, cited as "Prüfungen p. N".
//
// Signs, as the form wants them ("Beträge in Euro und Cent"):
// - section 4: income and expenses without sign; a minus only if a Kennzahl itself is negative
// - section 5: raises the profit → no sign, lowers it → minus ("mit negativem Vorzeichen")
// - Gewinnfreibetrag 9221/9227 and 9234: without sign (Prüfungen p. 38/40 compare them as positive amounts)
// `effect` says how a line counts: profit = Σ amountCents × effect.

import { BRANCHES, branchCodeProblem } from "./branches";
import { formatDate } from "./dates";
import { E1A_LABELS } from "./e1a";
import { formatBp, formatCents } from "./money";
import type { TaxYearAnswers } from "./schemas/tax-year";
import { taxParams } from "./tax-params";
import { profitAllowance, type YearEndQuestion, type YearEndReport, type YearEndRow } from "./year-end";

/** Year of the form the Kennzahlen and checks come from. */
export const E1A_FORM_YEAR = 2025;

export type E1aSection = "income" | "expenses" | "corrections" | "allowance";
export const E1A_SECTION_LABELS: Record<E1aSection, string> = {
  income: "Betriebseinnahmen",
  expenses: "Betriebsausgaben",
  corrections: "Korrekturen und Ergänzungen",
  allowance: "Gewinnfreibetrag",
};

export interface E1aSource {
  kind: "document" | "expense" | "asset" | "note";
  /** 0 for kind "note" (nothing to link) */
  id: number;
  docType?: "invoice" | "credit_note";
  number: string;
  date: string;
  party: string;
  /** with the sign of the line's amount; the sources of a line add up to it */
  amountCents: number;
  note: string;
}

export interface E1aLine {
  kz: string;
  label: string;
  section: E1aSection;
  /** exactly what goes into the field (sign convention above) */
  amountCents: number;
  effect: 1 | -1;
  /** has to be filled in even with 0 */
  mandatory: boolean;
  note: string;
  /** empty = nothing to drill into, see the note */
  sources: E1aSource[];
}

export interface E1aHeader {
  /** which box, and which section of the E 1; null = not answered */
  incomeType: "selbstaendig" | "gewerbe" | null;
  address: { street: string; zip: string; city: string; /** ISO code; the form wants it only outside Austria */ country: string };
  /** null = missing or no longer valid */
  branchCode: string | null;
  branchLabel: string;
  mixedBusiness: boolean;
  /** GWA43 vollständige Einnahmen-Ausgaben-Rechnung, GWA171 Basispauschalierung (names of the BMF schema) */
  method: "GWA43" | "GWA171";
  /** net = USt-Nettosystem, gross = USt-Bruttosystem (E 2 Anm. 4, 18.3, 18.4) */
  vatSystem: "net" | "gross";
  businessFrom: string;
  businessTo: string;
  /** box „Auf den Grundfreibetrag wird verzichtet“ */
  basicAllowanceWaived: boolean;
}

/** `open`: a question or manual step of the page · `form`: FinanzOnline would refuse the form. */
export interface E1aProblem {
  kind: "open" | "form";
  text: string;
  field?: YearEndQuestion["field"];
}

export interface E1aReport {
  supported: true;
  year: number;
  header: E1aHeader;
  lines: E1aLine[];
  /** shown on the form, but FinanzOnline adds them up itself */
  totals: { incomeCents: number; expensesCents: number; profitCents: number; correctedProfitCents: number; taxProfitCents: number };
  /** what is entered as § 109a income (answers.noticeIncomeCents), at most the revenue */
  noticeIncomeCents: number;
  revenueCents: number;
  /** anything here: not ready to file, no file may be made from it */
  errors: E1aProblem[];
  warnings: string[];
}
export interface E1aUnsupported {
  supported: false;
  year: number;
  reason: string;
}
export type E1aResult = E1aReport | E1aUnsupported;

export interface E1aInput {
  report: YearEndReport;
  answers: TaxYearAnswers;
  address: E1aHeader["address"];
  /** Kleinunternehmer all year / for a part of it */
  smallBusiness: "all" | "part" | "none";
  sources: ReadonlyMap<string, E1aSource[]>;
  /** one text per asset sale of the year whose proceeds are missing in the EAR (isDisposalIncomplete) */
  incompleteSales: readonly string[];
  /** one text per expense that certainly also counts through the AfA of its asset (EarReport.deductedTwice) */
  deductedTwice: readonly string[];
  today: string;
}

/**
 * The business ended during the year (null = it didn't): sale or closure of a business has Kennzahlen of its own, which
 * nesev neither computes nor fills (E 2 2025 Anm. 10, 78, 88, 89). A start during the year doesn't matter.
 */
export function businessClosedText(h: Pick<E1aHeader, "businessTo">, year: number): string | null {
  if (h.businessTo >= `${year}-12-31`) return null;
  return `Dein Betrieb hat am ${formatDate(h.businessTo)} geendet. ${CLOSURE_KZ}`;
}
const CLOSURE_KZ =
  "In die Beilage E 1a gehören dann auch ein Übergangsgewinn oder -verlust (KZ 9010) und der Gewinn oder Verlust aus der Aufgabe oder dem Verkauf des Betriebs (KZ 9020, Freibetrag KZ 9021). nesev berechnet diese Kennzahlen nicht.";

/** Order on the form (numeric except for section 5). */
const SECTION_5_ORDER = ["9276", "9277", "9344", "9345", "9337", "9280", "9290"];

/** E 2 Anm. 5/54, Prüfungen p. 36, 37, 43: not next to the Basispauschalierung. */
const NOT_WITH_FLAT_RATE = ["9130", "9150", "9170", "9180", "9190", "9200", "9210", "9220", "9227", "9276", "9277", "9344", "9345"];

/** BMF schema 2026, types alphanumerisch37 (ADR_BETR) and ORT_BETR. */
export const STREET_RE = /^[0-9a-zA-ZÄÖÜäöüß/. \-,()='*´`]{1,37}$/;
export const CITY_MAX = 40;

const total = (lines: readonly E1aLine[]) => lines.reduce((t, l) => t + l.amountCents * l.effect, 0);

export function buildE1a({ report: r, answers: a, address, smallBusiness, sources, incompleteSales, deductedTwice, today }: E1aInput): E1aResult {
  const x = r.result;
  if (x.form !== "E1a") return { supported: false, year: r.year, reason: "Die Kleinunternehmerpauschalierung braucht das Formular E 1a-K. nesev erstellt es nicht." };

  const line = (section: E1aSection, effect: 1 | -1) => (row: YearEndRow): E1aLine => ({
    kz: row.kz!,
    label: row.label,
    section,
    amountCents: row.amountCents,
    effect,
    mandatory: false,
    note: row.note ?? "",
    sources: sources.get(row.kz!) ?? [],
  });

  // 9040 and 9050 are always filled in, 0 included (§ 61 Abs 5 BAO, form E 1a). § 109a income goes only into 9050
  // (E 2 Anm. 18.2/19), so it is taken out of 9040.
  const revenue = x.income.find((i) => i.kz === "9040")!;
  const noticeCents = Math.min(a.noticeIncomeCents ?? 0, Math.max(0, revenue.amountCents));
  const manual = (amountCents: number, number: string): E1aSource => ({ kind: "note", id: 0, number, date: "", party: "", amountCents, note: "von dir angegeben" });
  const income: E1aLine[] = [
    {
      ...line("income", 1)(revenue),
      amountCents: revenue.amountCents - noticeCents,
      mandatory: true,
      sources: [...(sources.get("9040") ?? []), ...(noticeCents ? [manual(-noticeCents, "davon in KZ 9050")] : [])],
    },
    { ...line("income", 1)({ kz: "9050", label: E1A_LABELS["9050"]!, amountCents: noticeCents }), mandatory: true, sources: noticeCents ? [manual(noticeCents, "Mitteilung § 109a")] : [] },
    ...x.income.filter((i) => i !== revenue).map(line("income", 1)),
  ];
  const expenses = x.expenses.map(line("expenses", -1));
  for (const l of expenses) if (l.kz === "9259") l.mandatory = true; // Prüfungen p. 41
  const corrections = x.corrections.map(line("corrections", 1)).sort((m, n) => SECTION_5_ORDER.indexOf(m.kz) - SECTION_5_ORDER.indexOf(n.kz));
  const allowances = x.allowances.map((i) => line("allowance", i.kz === "9234" ? 1 : -1)(i));
  const lines = [...income, ...expenses, ...corrections, ...allowances];

  const branchCode = a.branchCode && !branchCodeProblem(a.branchCode) ? a.branchCode : null;
  const header: E1aHeader = {
    incomeType: a.incomeType ?? null,
    address: { ...address, country: address.country || "AT" },
    branchCode,
    branchLabel: branchCode ? (BRANCHES[branchCode] ?? "") : "",
    mixedBusiness: a.mixedBusiness ?? false,
    method: r.method === "basis" ? "GWA171" : "GWA43",
    vatSystem: smallBusiness === "all" ? "gross" : "net",
    businessFrom: r.businessFrom,
    businessTo: r.businessTo,
    basicAllowanceWaived: r.basicAllowanceWaived,
  };
  const out: E1aReport = {
    supported: true,
    year: r.year,
    header,
    lines,
    totals: {
      incomeCents: total(income),
      expensesCents: -total(expenses),
      profitCents: x.profitCents,
      correctedProfitCents: x.correctedProfitCents,
      taxProfitCents: x.taxProfitCents,
    },
    noticeIncomeCents: noticeCents,
    revenueCents: revenue.amountCents,
    errors: [
      ...r.blockers.map((text) => ({ kind: "open" as const, text })),
      ...r.questions.filter((q) => q.scope === "e1a").map((q) => ({ kind: "open" as const, text: q.text, field: q.field })),
      // the book value is deducted (KZ 9210), the proceeds are missing
      ...incompleteSales.map((text) => ({ kind: "open" as const, text })),
      // the flat rate covers the AfA, so nothing counts twice in this return
      ...(r.method === "basis" ? [] : deductedTwice).map((text) => ({ kind: "open" as const, text })),
    ],
    warnings: [],
  };
  if ((a.noticeIncomeCents ?? 0) > noticeCents)
    out.errors.push({ kind: "form", text: `Einnahmen laut Mitteilung § 109a: Eingetragen sind ${formatCents(a.noticeIncomeCents!)}, die Erlöse betragen aber nur ${formatCents(revenue.amountCents)}.` });
  if (x.eligible === false) out.errors.push({ kind: "form", text: `${x.label} ist nicht zulässig: ${x.reasons.join(" ")}` });
  const closed = businessClosedText(header, r.year);
  if (closed) out.warnings.push(`${closed} Trag sie in FinanzOnline von Hand ein.`);
  else if (a.wholeYear === false && a.businessTo === `${r.year}-12-31`)
    out.warnings.push(`Als Ende des Betriebs ist der ${formatDate(a.businessTo)} eingetragen. Läuft er weiter, lass das Feld leer. Hast du ihn an diesem Tag beendet: ${CLOSURE_KZ}`);
  if (smallBusiness === "part")
    out.warnings.push(
      "Du warst nur einen Teil des Jahres Kleinunternehmer. Die Beträge aus dieser Zeit sind brutto, die übrigen netto. Vorgeschlagen ist das USt-Nettosystem, weil nicht alle Umsätze befreit sind. Bitte mit einer Steuerberatung klären.",
    );
  if (r.year !== E1A_FORM_YEAR) out.warnings.push(`Kennzahlen und Prüfungen stammen vom Formular ${E1A_FORM_YEAR}. Das Formular für ${r.year} kann abweichen.`);
  if (today <= r.businessTo) out.warnings.push("Das Wirtschaftsjahr ist noch nicht zu Ende, die Werte ändern sich noch.");
  const checked = checkE1a(out);
  out.errors.push(...checked.errors.map((text) => ({ kind: "form" as const, text })));
  out.warnings.push(...checked.warnings);
  return out;
}

/**
 * BMF plausibility rules that nesev's fields can break. Left out: rules about boxes and Kennzahlen nesev never fills
 * (balance sheet, other flat rates, 9093/9233, 9275, donations, real estate, sale of the business), "exactly one
 * method" (header.method is one value) and the Branchenkennzahl (an open question of the year-end result).
 */
export function checkE1a(r: Omit<E1aReport, "errors" | "warnings">): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const h = r.header;
  const of = (kz: string) => r.lines.find((l) => l.kz === kz)?.amountCents ?? 0;
  const has = (kz: string) => r.lines.some((l) => l.kz === kz);
  const label = (kz: string) => `KZ ${kz} (${E1A_LABELS[kz] ?? ""})`;

  // Prüfungen p. 33
  const settings = "Bitte in den Einstellungen unter „Unternehmen“ ergänzen.";
  const { street, zip, city, country } = h.address;
  if (!street.trim()) errors.push(`Straße und Hausnummer der Betriebsanschrift fehlen. ${settings}`);
  else if (!STREET_RE.test(street.trim())) warnings.push("Die Straße der Betriebsanschrift hat mehr als 37 Zeichen oder Sonderzeichen, die FinanzOnline nicht annimmt.");
  if (!zip.trim()) errors.push(`Die Postleitzahl der Betriebsanschrift fehlt. ${settings}`);
  else if (country === "AT" && !/^[1-9]\d{3}$/.test(zip.trim())) errors.push(`„${zip}“ ist keine österreichische Postleitzahl. ${settings}`);
  if (!city.trim()) errors.push(`Der Ort der Betriebsanschrift fehlt. ${settings}`);
  else if (city.trim().length > CITY_MAX) warnings.push(`Der Ort der Betriebsanschrift hat mehr als ${CITY_MAX} Zeichen.`);

  // p. 37: business year
  if (h.businessFrom >= h.businessTo) errors.push("Der Beginn des Wirtschaftsjahres muss vor dem Ende liegen.");
  if (h.businessTo.slice(0, 4) !== String(r.year)) errors.push(`Das Wirtschaftsjahr muss ${r.year} enden.`);

  // p. 36, 37, 41, 43: Basispauschalierung
  if (h.method === "GWA171") {
    for (const kz of NOT_WITH_FLAT_RATE) if (of(kz)) errors.push(`${label(kz)} ist neben der Basispauschalierung nicht zulässig.`);
    if (!has("9259")) errors.push(`${label("9259")} fehlt: Bei der Basispauschalierung muss sie ausgefüllt sein.`);
  } else if (of("9259")) errors.push(`${label("9259")} ist nur bei einer Pauschalierung zulässig.`);

  // p. 42: one of 9040/9050; the form itself asks for both
  if (!has("9040") || !has("9050")) errors.push("KZ 9040 und KZ 9050 müssen ausgefüllt sein, notfalls mit 0.");

  // p. 43: workplace; the limits are for the sum of all Beilagen
  if (of("9217") && of("9215")) errors.push("KZ 9215 und KZ 9217 schließen einander aus.");
  if (of("9217") && of("9216")) errors.push("KZ 9216 und KZ 9217 schließen einander aus.");
  const p = taxParams(r.year);
  if (p)
    for (const [kz, max] of [["9215", p.workplace.smallCents], ["9216", p.workplace.furnitureCents], ["9217", p.workplace.bigCents]] as const)
      if (of(kz) > max) errors.push(`${label(kz)} darf höchstens ${formatCents(max)} betragen.`);

  // p. 38, 40, 41: Gewinnfreibetrag. Base of the check = result without 9221/9227 (with 9234 still in it)
  const [basic, investment] = [of("9221"), of("9227")];
  if (basic && h.basicAllowanceWaived) errors.push("Der Verzicht auf den Grundfreibetrag und KZ 9221 schließen einander aus.");
  if (p && (basic || investment)) {
    const profit = r.totals.taxProfitCents + basic + investment;
    const max = profitAllowance(p, profit);
    const [tier] = p.profitTiers;
    if (basic > max.basicCents) errors.push(`KZ 9221 ist höher als ${formatBp(tier.rateBp)} des Gewinns bzw. ${formatCents(profitAllowance(p, tier.widthCents).basicCents)}.`);
    if (investment && profit <= tier.widthCents) errors.push(`KZ 9227 ist nur bei einem Gewinn über ${formatCents(tier.widthCents)} zulässig.`);
    else if (investment > max.investmentRoomCents) errors.push("KZ 9227 ist höher, als der Gewinn erlaubt.");
    // follows from the tiers; kept because the BMF checks the sum on its own
    const top = profitAllowance(p, Number.MAX_SAFE_INTEGER);
    const both = top.basicCents + top.investmentRoomCents;
    if (basic + investment > both) errors.push(`KZ 9221 und 9227 dürfen zusammen höchstens ${formatCents(both)} betragen.`);
  }

  // own check: the lines must give the year-end result, or something was dropped on the way
  if (total(r.lines) !== r.totals.taxProfitCents)
    errors.push(`Die Kennzahlen ergeben ${formatCents(total(r.lines))} statt ${formatCents(r.totals.taxProfitCents)}. Bitte als Fehler in nesev melden.`);
  return { errors, warnings };
}

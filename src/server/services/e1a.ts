import { countryName } from "../../shared/countries";
import { formatDate, todayIso } from "../../shared/dates";
import { buildE1a, E1A_SECTION_LABELS, type E1aReport, type E1aResult, type E1aSection, type E1aSource } from "../../shared/e1a-report";
import type { YearEndReport, YearEndResult } from "../../shared/year-end";
import type { DbOrTx } from "../db/client";
import { csvAmount, toCsv } from "./export";
import { getSettings } from "./settings";
import { computeEar, type EarReport, TaxData } from "./tax";
import { getAnswers } from "./tax-answers";
import { loadTaxStatus } from "./tax-status";
import { computeYearEnd } from "./tax-years";
import { incompleteSaleErrors } from "./vat-form";

// Beilage E 1a: the form view behind GET /api/tax-years/:year/e1a, the CSV, and the input for the E 1 file. Rules and
// checks are in src/shared/e1a-report.ts; this file adds the address and the records behind each Kennzahl.

export type { E1aReport, E1aResult };

/** Kennzahl → records, from the same EAR and year-end result as the amounts. */
function sourcesByKz(ear: EarReport, r: YearEndReport): Map<string, E1aSource[]> {
  const out = new Map<string, E1aSource[]>();
  const add = (kz: string, list: E1aSource[]) => out.set(kz, [...(out.get(kz) ?? []), ...list]);
  for (const i of ear.income)
    add(i.e1aKz, i.sources.map((s) => ({ kind: s.kind, id: s.id, docType: s.docType, number: s.number, date: s.date, party: s.party, amountCents: s.netCents, note: s.note })));
  for (const c of ear.groups.flatMap((g) => g.categories)) {
    add(c.e1aKz, (c.expenses ?? []).map((e) => ({ kind: "expense", id: e.id, number: e.number, date: e.date, party: e.party, amountCents: e.amountCents, note: c.label })));
    add(c.e1aKz, (c.assets ?? []).map((a) => ({ kind: "asset", id: a.id, number: a.number, date: "", party: a.name, amountCents: a.amountCents, note: [c.label, a.note].filter(Boolean).join(" · ") })));
  }
  for (const g of r.result.assetAllowances)
    if (g.amountCents)
      add(g.kz, [{ kind: "asset", id: g.assetId, number: g.number, date: "", party: g.name, amountCents: g.allowance === "gfb" ? g.amountCents : -g.amountCents, note: `Kosten ${csvAmount(g.costCents)} €, behalten bis ${formatDate(g.retentionEnd)}` }]);
  for (const x of r.recaptures)
    if (!x.exempt && x.amountCents)
      add(x.kind === "ifb" ? "9337" : "9234", [{ kind: "asset", id: x.assetId, number: x.number, date: x.disposalDate, party: x.name, amountCents: x.amountCents, note: "vor Ablauf von vier Jahren ausgeschieden" }]);
  // Only where they explain the amount: with a flat rate a Kennzahl can hold just a part of what is booked (9110, 9160),
  // and an entered recapture replaces the computed one.
  const rows = [...r.result.income, ...r.result.expenses, ...r.result.corrections, ...r.result.allowances];
  for (const [kz, list] of out) {
    const amount = rows.find((x) => x.kz === kz)?.amountCents;
    const sum = list.reduce((t, s) => t + s.amountCents, 0);
    if (amount !== sum) out.delete(kz);
  }
  return out;
}

/** `known`: EAR (with sources) and year-end result, if the caller already has them. */
export function computeE1a(db: DbOrTx, year: number, today = todayIso(), known?: { ear: EarReport; report: YearEndResult }): E1aResult {
  return db.transaction((tx) => {
    const data = new TaxData(tx);
    const ear = known?.ear ?? computeEar(data, year, { sources: true });
    const report = known?.report ?? computeYearEnd(data, year, { ear });
    if (!report.supported) return report;
    const s = getSettings(tx);
    const status = loadTaxStatus(tx);
    const [from, to] = [`${year}-01-01`, `${year}-12-31`];
    return buildE1a({
      report,
      answers: getAnswers(tx, year),
      address: { street: s.street, zip: s.zip, city: s.city, country: s.country },
      smallBusiness: status.smallBusinessThroughout(from, to) ? "all" : status.smallBusinessSometime(from, to) ? "part" : "none",
      sources: sourcesByKz(ear, report),
      incompleteSales: incompleteSaleErrors(ear.incompleteSales, "E 1a (KZ 9060)"),
      deductedTwice: ear.deductedTwice.filter((e) => e.kind === "all").map((e) => e.warning),
      today,
    });
  });
}

export const e1aFileName = (year: number) => `e1a-${year}.csv`;

/** Header, Kennzahlen, totals, then the records. */
export function e1aCsv(r: E1aReport): string {
  const h = r.header;
  const t = r.totals;
  const rows: string[][] = [];
  const info = (label: string, value: string) => rows.push(["Angaben zum Betrieb", "", label, "", value]);
  const total = (label: string, cents: number) => rows.push(["Summe", "", label, csvAmount(cents), "berechnet FinanzOnline selbst"]);
  info("Einkunftsart", h.incomeType === null ? "nicht beantwortet" : h.incomeType === "gewerbe" ? "Einkünfte aus Gewerbebetrieb" : "Einkünfte aus selbständiger Arbeit");
  info("Betriebsanschrift", [h.address.street, [h.address.zip, h.address.city].filter(Boolean).join(" "), h.address.country === "AT" ? "" : countryName(h.address.country)].filter(Boolean).join(", "));
  info("Gewinnermittlung", h.method === "GWA43" ? "Vollständige Einnahmen-Ausgaben-Rechnung gemäß § 4 Abs. 3" : "Basispauschalierung gemäß § 17 Abs. 1");
  info("Umsatzsteuer", h.vatSystem === "net" ? "USt-Nettosystem" : "USt-Bruttosystem");
  info("Branchenkennzahl", h.branchCode ? `${h.branchCode} ${h.branchLabel}` : "fehlt");
  info("Mischbetrieb", h.mixedBusiness ? "ja" : "nein");
  info("Wirtschaftsjahr", `${formatDate(h.businessFrom)} – ${formatDate(h.businessTo)}`);
  if (h.basicAllowanceWaived) info("Grundfreibetrag", "Auf den Grundfreibetrag wird verzichtet");
  rows.push([]);
  const section = (s: E1aSection) => {
    for (const l of r.lines) if (l.section === s) rows.push([E1A_SECTION_LABELS[s], l.kz, l.label, csvAmount(l.amountCents), l.note]);
  };
  section("income");
  total("Betriebseinnahmen", t.incomeCents);
  section("expenses");
  total("Betriebsausgaben", t.expensesCents);
  total("Gewinn / Verlust", t.profitCents);
  section("corrections");
  total("Gewinn / Verlust nach Korrekturen", t.correctedProfitCents);
  section("allowance");
  total("Steuerlicher Gewinn / Verlust", t.taxProfitCents);
  rows.push([], ["Belege", "Kennzahl", "Beleg / Partner", "Betrag", "Hinweis"]);
  for (const l of r.lines) for (const s of l.sources) rows.push([formatDate(s.date), l.kz, [s.number, s.party].filter(Boolean).join(" · "), csvAmount(s.amountCents), s.note]);
  if (r.errors.length || r.warnings.length) {
    rows.push([]);
    for (const e of r.errors) rows.push(["Offen", "", e.text, "", ""]);
    for (const w of r.warnings) rows.push(["Hinweis", "", w, "", ""]);
  }
  return toCsv(["Bereich", "Kennzahl", "Bezeichnung", "Betrag", "Hinweis"], rows);
}

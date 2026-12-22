import { asc, eq } from "drizzle-orm";
import { formatDate } from "../../shared/dates";
import { formatCents } from "../../shared/money";
import { SMALL_BUSINESS_LIMIT_CENTS } from "../../shared/small-business";
import { parseFigures, type UvaFigures } from "../../shared/tax-filings";
import { nextWorkingDay, parsePeriod, type TaxPeriod, type VatPeriod } from "../../shared/tax-report";
import { type KzAmounts, reconcileU1, U1_KZ, U1_PERIOD_STATE_LABELS, type U1PeriodInput, type U1PeriodState, type U1Reconciliation } from "../../shared/u1";
import { businessPeriod } from "../../shared/year-end";
import type { DbOrTx } from "../db/client";
import { documents, taxFilings } from "../db/schema";
import { annualXml, annualXmlErrors, blockElement, kzElement } from "./annual-xml";
import { csvAmount, toCsv } from "./export";
import { getSettings } from "./settings";
import { smallBusinessNetTurnover } from "./small-business";
import { computeUva, type UvaReport, uvaSourceRow } from "./tax";
import { RC_INPUT_VAT_ADVICE, type SteuernummerResult, type XmlMeta, xmlAmount } from "./tax-xml";
import { getAnswers } from "./tax-years";

// Umsatzsteuererklärung (U 1): the UVA engine (tax.ts computeUva) run over the calendar year with `annual`.
// Sources: form U 1 2025 (20.08.2025), Ausfüllhilfe U 1a 2025 (03.10.2025), BMF XSD and "Prüfungen Jahreserklärung"
// 2025 (24.04.2026) and 2026 (04.12.2026). What is different from adding up the UVAs of the year:
// - Rounding: the tax is the year's base × rate, once per Kennzahl (FinanzOnline does the same). Against the sum of the
//   quarters that is a few cents.
// - Negative Kennzahlen: the U30 schema refuses them, so a UVA enters 0 and corrects through KZ 090/067. In the annual
//   schema every KZ but 000 may be negative (type kzvorz), and the form asks for minus signs. So a quarter with more
//   credit notes than turnover simply offsets within the year. Only if a whole year's group is negative and the BMF
//   rules refuse that (000 ≥ 0, exempt turnover ≤ 000 − 021, 071 ≤ 070, 065 only with 070, 066 ≤ 057) does it go through
//   KZ 090/067 as in the UVA.
// - Credit notes for turnover of an earlier year: only their tax, in KZ 090. U 1a note 35: "Entgeltsberichtigungen
//   betreffend Umsätze vorangegangener Veranlagungszeiträume ..., wobei der Steuerbetrag (und nicht die
//   Bemessungsgrundlage) einzutragen ist"; those of the same year are part of KZ 000. The UVA subtracts both from the base.
//   The invoice counts as an earlier year's if all of it was taxed before (Soll: issue date, Ist: payments).
// - EU and third-country services are in neither KZ 000 nor KZ 021 (U 1a note 3), also when the UVAs were filed with
//   the option "EU services in 000/021".
// - KZ 056 (tax invoiced by mistake, § 11 Abs 12) can't come from the data; a deviation is a warning, as in the UVA.
// - Kleinunternehmer for a part of the year: every document keeps the status of its own date, so the year is the sum of
//   its periods (Kleinunternehmer part in KZ 000 and 016).
// - Soll/Ist works the same way. After Ist → Soll that is NOT the law (§ 17 Abs 4 UStG): turnover from before the change
//   that wasn't paid yet belongs in the first Voranmeldungszeitraum after it, nesev counts it at its payment. As with a
//   change that isn't on 1 January, computeUva only warns (basisChangeWarnings).
// Not covered: Eigenverbrauch (001), abweichendes Wirtschaftsjahr, Organschaft, 4.9 % (KZ 124/125, from 07/2026), and
// the Kammerumlage: freelancers (§ 22 EStG) aren't members of the WKO; whoever is enters it in FinanzOnline (warning in the UI).

export interface U1Report extends Omit<UvaReport, "vatPeriod" | "euServicesIn021" | "dueDate" | "smallBusiness" | "required"> {
  year: number;
  /** false: Kleinunternehmer exempt from the return (§ 21 Abs 6 UStG) */
  required: boolean;
  /** why (not), German; "" for the normal case */
  reason: string;
  smallBusiness: boolean;
  /** electronic filing: 30 June of the next year (§ 134 Abs 1 BAO), moved past weekends/holidays (§ 108 Abs 3) */
  dueDate: string;
}

export function computeU1(db: DbOrTx, year: number): U1Report {
  const period = parsePeriod(String(year))!;
  const { vatPeriod: _p, euServicesIn021: _e, ...r } = computeUva(db, period, { annual: true });
  const labels = new Map(U1_KZ.map((k) => [k.kz, k.label]));
  const warnings = [...r.warnings];
  const standalone = standaloneCredits(db, r);
  if (standalone.length) {
    warnings.push(
      `Gutschrift ohne Rechnung in nesev (${standalone.join(", ")}): Betrifft sie einen Umsatz aus einem früheren Jahr, gehört im U 1 nur die Steuer in KZ 090 statt des Nettobetrags in KZ 000. Am Ergebnis ändert das nichts.`,
    );
  }
  return {
    ...r,
    year,
    lines: r.lines.map((l) => ({ ...l, label: labels.get(l.kz) ?? l.label })),
    info: r.info.map((i) => ({ ...i, hint: i.hint.replace("nicht in der UVA", "nicht in der U 1") })),
    ...obligation(db, year, r),
    dueDate: nextWorkingDay(`${year + 1}-06-30`),
    warnings,
  };
}

/** § 21 Abs 4 and 6 UStG. */
function obligation(db: DbOrTx, year: number, r: Pick<UvaReport, "smallBusiness" | "resultCents">): { required: boolean; reason: string } {
  if (!r.smallBusiness) return { required: true, reason: "" };
  if (r.resultCents < 0) return { required: true, reason: `Auch als Kleinunternehmer ist hier eine U 1 nötig, weil sich eine Gutschrift von ${formatCents(-r.resultCents)} ergibt.` };
  if (r.resultCents > 0) {
    return {
      required: true,
      reason: `Auch als Kleinunternehmer ist eine U 1 nötig, weil Umsatzsteuer geschuldet wird (${formatCents(r.resultCents)}), z. B. für Leistungen aus dem Ausland (Reverse Charge, KZ 057). Vorsteuer steht dafür nicht zu.`,
    };
  }
  if (smallBusinessNetTurnover(db, year) > SMALL_BUSINESS_LIMIT_CENTS) {
    return { required: true, reason: `Auch als Kleinunternehmer ist eine U 1 nötig, weil die Umsätze über ${formatCents(SMALL_BUSINESS_LIMIT_CENTS)} liegen (§ 21 Abs. 6 UStG).` };
  }
  return {
    required: false,
    reason: `Keine U 1 nötig: Als Kleinunternehmer mit Umsätzen bis ${formatCents(SMALL_BUSINESS_LIMIT_CENTS)} und ohne geschuldete Umsatzsteuer bist du davon befreit (§ 21 Abs. 6 UStG). Fordert das Finanzamt sie an, musst du sie trotzdem abgeben.`,
  };
}

/** Numbers of domestic credit notes in KZ 000 that have no invoice in nesev. */
function standaloneCredits(db: DbOrTx, r: UvaReport | Pick<UvaReport, "lines">): string[] {
  const ids = new Set(r.lines.find((l) => l.kz === "000")!.sources.filter((s) => s.docType === "credit_note").map((s) => s.id));
  if (ids.size === 0) return [];
  return db
    .select({ id: documents.id, number: documents.number, parentId: documents.parentId })
    .from(documents)
    .where(eq(documents.type, "credit_note"))
    .all()
    .filter((d) => ids.has(d.id) && d.parentId == null)
    .map((d) => d.number ?? "");
}

// ── Comparison with the filed UVAs ──────────────────────────────────────────────

/** The UVA periods of a year: as filed; quarters without a filing in the current rhythm (months if one of them is filed monthly). */
export function uvaPeriodKeys(year: number, vatPeriod: VatPeriod, filed: ReadonlySet<string>): string[] {
  return [1, 2, 3, 4].flatMap((q) => {
    const quarter = `${year}-Q${q}`;
    const months = [1, 2, 3].map((m) => `${year}-${String((q - 1) * 3 + m).padStart(2, "0")}`);
    if (filed.has(quarter)) return [quarter];
    return vatPeriod === "monthly" || months.some((m) => filed.has(m)) ? months : [quarter];
  });
}

const amountsOf = (lines: { kz: string; amountCents: number }[]): KzAmounts => Object.fromEntries(lines.map((l) => [l.kz, l.amountCents]));

export interface UvaPeriodStatus {
  period: TaxPeriod;
  state: U1PeriodState;
  /** the newest filing, else null */
  filing: { filedOn: string; figures: UvaFigures } | null;
  /** the UVA as computed today, with the filing's options */
  live: UvaReport;
}

/**
 * The UVA periods of a year with their state: the one answer for the U 1 and the year-end checklist. A period outside
 * the business dates only counts as not needed while nothing is recorded in it: an invoice paid after the end of the
 * business still has to be reported.
 */
export function uvaPeriods(db: DbOrTx, year: number, today: string): UvaPeriodStatus[] {
  // the newest filing per period: also while it is being corrected, its figures are what the tax office has
  const filings = new Map(
    db
      .select()
      .from(taxFilings)
      .where(eq(taxFilings.kind, "uva"))
      .orderBy(asc(taxFilings.id))
      .all()
      .filter((f) => parsePeriod(f.periodKey)?.year === year)
      .map((f) => [f.periodKey, f]),
  );
  const active = [...filings.values()].filter((f) => !f.reopenedAt).map((f) => parsePeriod(f.periodKey)!);
  // reopened as a quarter, filed again as months (or the other way round): the active filings replace it
  for (const [key, f] of filings) {
    const p = parsePeriod(key)!;
    if (f.reopenedAt && active.some((a) => a.key !== key && a.from <= p.to && a.to >= p.from)) filings.delete(key);
  }
  const business = businessPeriod(year, getAnswers(db, year));
  return uvaPeriodKeys(year, getSettings(db).vatPeriod, new Set(filings.keys())).map((key) => {
    const period = parsePeriod(key)!;
    const row = filings.get(key);
    const filing = row ? { filedOn: row.filedOn, figures: parseFigures("uva", row.figures) } : null;
    const live = computeUva(db, period, { euServicesIn021: filing?.figures.euServicesIn021 });
    const outside = period.to < business.from || period.from > business.to;
    const state = row ? (row.reopenedAt ? "correcting" : "filed") : period.to >= today ? "running" : !live.required || (outside && live.empty) ? "not_needed" : "open";
    return { period, state, filing, live };
  });
}

export function reconciliation(db: DbOrTx, u1: U1Report, today: string): U1Reconciliation {
  const periods = uvaPeriods(db, u1.year, today).map(
    ({ period, state, filing, live }): U1PeriodInput => ({
      key: period.key,
      label: period.label,
      state,
      filedOn: filing?.filedOn ?? null,
      reported: filing && amountsOf(filing.figures.lines),
      live: amountsOf(live.lines),
      adjustments: live.adjustments,
    }),
  );
  return reconcileU1({ amounts: amountsOf(u1.lines), adjustments: u1.adjustments }, periods);
}

export interface U1View extends U1Report {
  reconciliation: U1Reconciliation;
  today: string;
}

/** One read for page and CSV. */
export function u1View(db: DbOrTx, year: number, today: string): U1View {
  return db.transaction((tx) => {
    const u1 = computeU1(tx, year);
    return { ...u1, reconciliation: reconciliation(tx, u1, today), today };
  });
}

// ── FinanzOnline file ───────────────────────────────────────────────────────────

/**
 * Blocking errors: the BMF rules "Prüfungen Jahreserklärung", section U1, what every annual return needs, and asset sales
 * whose turnover is known to be missing. (Domestic turnover at 0 % stays a warning: it may rightly be in no Kennzahl.)
 */
export function u1XmlErrors(r: U1Report, fastnr: SteuernummerResult, today: string): string[] {
  const errors = annualXmlErrors("U1", r.year, fastnr, today);
  for (const s of r.incompleteSales) {
    errors.push(`Anlagenverkauf ${s.number} ${s.name} ist unvollständig: Ohne USt-Satz und Zahlungsdatum fehlt der Erlös in der U 1. In der Anlage unter „Ausscheiden bearbeiten“ ergänzen.`);
  }
  const v = (kz: string) => r.lines.find((l) => l.kz === kz)?.amountCents ?? 0;
  const sum = (...ks: string[]) => ks.reduce((s, k) => s + v(k), 0);
  const taxable = v("000") - v("021");
  const exempt = sum("011", "017", "016");
  const rated = sum("022", "029", "006", "037");
  if (v("000") < 0) errors.push(`KZ 000 ist negativ (${xmlAmount(v("000"))}): FinanzOnline erlaubt hier nur 0 oder mehr.`);
  if (exempt > taxable) errors.push("Die steuerfreien Umsätze (KZ 011/016/017) sind größer als KZ 000 abzüglich KZ 021.");
  else if (rated !== taxable - exempt) {
    errors.push(`KZ 022 + 029 + 006 + 037 (${xmlAmount(rated)}) ≠ KZ 000 − 021 − steuerfreie Umsätze (${xmlAmount(taxable - exempt)}): FinanzOnline würde die Datei ablehnen.`);
  }
  if ((v("065") || v("071")) && !v("070")) errors.push("KZ 065 bzw. 071 ohne innergemeinschaftliche Erwerbe in KZ 070.");
  if (v("071") > v("070")) errors.push("KZ 071 ist größer als KZ 070.");
  const acquisitions = sum("072", "073", "008", "088");
  if (acquisitions !== v("070") - v("071")) errors.push(`KZ 072 + 073 + 008 + 088 (${xmlAmount(acquisitions)}) ≠ KZ 070 − 071 (${xmlAmount(v("070") - v("071"))}).`);
  if (v("066") && !v("057")) errors.push(`KZ 066 (Vorsteuer Reverse Charge) ohne Steuerschuld in KZ 057. ${RC_INPUT_VAT_ADVICE}`);
  else if (v("066") > v("057")) errors.push(`KZ 066 (Vorsteuer Reverse Charge) ist größer als die Steuerschuld in KZ 057. ${RC_INPUT_VAT_ADVICE}`);
  // in the rules for 2025; no longer in those for 2026 (04.12.2026)
  if (r.year <= 2025 && v("016") && v("060")) {
    errors.push(
      "KZ 016 (Kleinunternehmer) und KZ 060 (Vorsteuer) zugleich: Die BMF-Prüfung für 2025 lässt das nicht zu, auch nicht, wenn du nur einen Teil des Jahres Kleinunternehmer warst. Bitte mit dem Finanzamt klären, wie die Erklärung abzugeben ist.",
    );
  }
  return errors;
}

/** U1 upload file. Call u1XmlErrors first; this function doesn't validate. FinanzOnline computes the taxes and KZ 095. */
export function u1Xml(r: U1Report, meta: XmlMeta): string {
  const values = amountsOf(r.lines);
  const kz = (k: string) => kzElement(k, values[k] ?? 0, { zero: k === "000" });
  return annualXml({
    form: "U1",
    year: r.year,
    meta,
    body: [
      blockElement("LIEFERUNGEN_LEISTUNGEN_EIGENVERBRAUCH", [
        ...["000", "021"].map(kz),
        blockElement("STEUERFREI", ["011", "017", "016"].map(kz)),
        blockElement("VERSTEUERT", ["022", "029", "006", "037", "056", "057"].map(kz)),
      ]),
      blockElement("INNERGEMEINSCHAFTLICHE_ERWERBE", [...["070", "071"].map(kz), blockElement("VERSTEUERT_IGE", ["072", "073", "008", "088"].map(kz))]),
      blockElement("VORSTEUER", ["060", "061", "065", "066", "067", "090"].map(kz)),
      // KAMMERUMLAGE is optional and left out (see header)
    ],
  });
}

// ── CSV ─────────────────────────────────────────────────────────────────────────

export function u1Csv(r: U1View): string {
  const rows: string[][] = r.lines
    .filter((l) => l.amountCents || l.taxCents || l.kz === "000" || l.kz === "095")
    .map((l) => [l.kz, l.label, csvAmount(l.amountCents), l.taxCents == null ? "" : csvAmount(l.taxCents)]);
  rows.push([], ["Zeitraum", r.period.label, "", ""], ["Frist (elektronisch)", formatDate(r.dueDate), "", ""]);
  for (const i of r.info) if (i.sources.length) rows.push([i.label, i.hint, csvAmount(i.netCents), ""]);
  for (const w of [...(r.reason ? [r.reason] : []), ...r.warnings]) rows.push(["Hinweis", w, "", ""]);

  const c = r.reconciliation;
  rows.push([], ["UVA-Zeitraum", "Stand", "KZ 095 gemeldet", "KZ 095 aktuell"]);
  for (const p of c.periods) {
    rows.push([p.label, `${U1_PERIOD_STATE_LABELS[p.state]}${p.filedOn ? ` (${formatDate(p.filedOn)})` : ""}`, p.reportedCents == null ? "" : csvAmount(p.reportedCents), csvAmount(p.liveCents)]);
  }
  rows.push(["Summe UVAs", "gemeldet, nicht bezahlt", csvAmount(c.reportedCents), csvAmount(c.liveCents)]);
  rows.push([c.balanceCents < 0 ? "Gutschrift" : "Restschuld", `U 1 abzüglich gemeldeter UVAs${c.complete ? "" : " (vorläufig)"}`, csvAmount(c.balanceCents), ""]);
  if (c.differences.length) {
    rows.push([], ["Kennzahl", "Unterschied zu den UVAs", "Betrag", ""]);
    for (const d of c.differences) for (const x of d.reasons) rows.push([d.kz, x.text, csvAmount(x.amountCents), ""]);
  }
  rows.push([], ["Kennzahl", "Typ", "Beleg", "Datum", "Partner", "Netto", "Steuer", "Hinweis"]);
  for (const l of r.lines) for (const s of l.sources) rows.push(uvaSourceRow([l.kz], s));
  for (const i of r.info) for (const s of i.sources) rows.push(uvaSourceRow([i.label], s));
  return toCsv(["Kennzahl", "Bezeichnung", "Betrag", "Steuer"], rows);
}

export const u1FileNames = {
  csv: (year: number) => `u1-${year}.csv`,
  xml: (year: number) => `u1-${year}-finanzonline.xml`,
};

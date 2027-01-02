// Expenses (Ausgaben / Eingangsrechnungen & Belege) — shared by server, web and the tax/bank features.
//
// Table semantics (src/server/db/schema.ts → expenses, expense_lines):
// - expenses.paidAt: date the expense was fully paid ("YYYY-MM-DD"), null = open.
// - Each line stores netCents, taxRateBp and taxCents. taxCents is stored (not derived) so the receipt's
//   rounding can be matched exactly; the default is expenseTaxCents(net, rate).
// - line.deductibleBp: share of the line's tax that is deductible as Vorsteuer (10000 = fully, 0 = none).
// - line.businessShareBp: betrieblicher Anteil of a mixed-use cost (10000 = fully betrieblich; Privatanteil =
//   10000 − it), e.g. Internet 50 % privat. Only the business share is a Betriebsausgabe; the private part is a
//   Privatentnahme, and its VAT is not deductible (§ 12 Abs 2 UStG; under 10 % business use no Vorsteuer at all –
//   nesev only hints at that).
//   Every figure goes through the helpers below. With s = businessShareBp, d = deductibleBp (both / 10000) and
//   full = net + tax (net for treatment "none"; for self-assessed treatments tax = the self-assessed tax):
//     Vorsteuer  = round(tax × d × s)                        deductibleTaxCents (0 for Kleinunternehmer / "none")
//     privat     = round(full × (1 − s))                     expensePrivateCents
//     Ausgabe    = full − Vorsteuer − privat ≈ s × (full − tax × d)   expenseCostCents
//   so Ausgabe + Vorsteuer + privat = full exactly. Self-assessed tax is still owed in full (UVA KZ 057/066/072).
//   Capitalized lines (category `anlagen`): Vorsteuer likewise round(tax × d × s), deducted at once; the asset is
//   capitalized at its full Anschaffungskosten (net + tax × (1 − d), acquisitionCostCents) and only the AfA is split
//   by the asset's share (src/shared/assets.ts). Their Privatanteil is the private part of the VAT,
//   round(tax × d) − Vorsteuer (expensePrivateCents).
// - Cached expense totals are always calcExpenseTotals(lines, vatTreatment) (written by the server on every change):
//     netCents   = Σ line.netCents
//     taxCents   = Σ line.taxCents  (for reverse_charge / ig_acquisition: the self-assessed tax)
//     grossCents = amount payable to the supplier: net + tax, except for self-assessed treatments where it is net
//                  (the supplier invoices without VAT). Bank matching compares against grossCents.
// - Per vatTreatment:
//     domestic        lines carry the rate on the receipt; taxCents = Vorsteuer charged by the supplier.
//     reverse_charge  supplier invoices net; lines carry the rate that applies in AT (e.g. 2000 = 20 %) and
//     ig_acquisition  taxCents = self-assessed tax, which is BOTH owed (UVA KZ 057/066 resp. 072) AND deductible
//                     as Vorsteuer (× deductibleBp). grossCents excludes it.
//     import          taxCents = Einfuhrumsatzsteuer (EUSt) paid, deductible as Vorsteuer (× deductibleBp).
//     none            no VAT: the server normalizes lines to taxRateBp 0 and taxCents 0.
// - An expense with zero lines is a draft ("unvollständig"), e.g. created by dropping a receipt on the list.

import { BP_SCALE, roundHalfAwayFromZero } from "./money";
import { isEuCountry } from "./tax";

export const VAT_TREATMENTS = ["domestic", "reverse_charge", "ig_acquisition", "import", "none"] as const;
export type VatTreatment = (typeof VAT_TREATMENTS)[number];

export const VAT_TREATMENT_LABELS: Record<VatTreatment, string> = {
  domestic: "Inland (Vorsteuer lt. Rechnung)",
  reverse_charge: "Reverse Charge §19 (EU/Drittland-Leistung, Steuerschuld geht über)",
  ig_acquisition: "Innergemeinschaftlicher Erwerb (Waren aus EU)",
  import: "Einfuhr (EUSt)",
  none: "ohne USt (z.B. Kleinunternehmer-Lieferant, Versicherung, Gebühren)",
};

/** Compact labels for tables and badges. */
export const VAT_TREATMENT_SHORT_LABELS: Record<VatTreatment, string> = {
  domestic: "Inland",
  reverse_charge: "Reverse Charge",
  ig_acquisition: "ig. Erwerb",
  import: "Einfuhr",
  none: "ohne USt",
};

/** Treatments where the recipient self-assesses the tax (owed and deductible at the same time). */
export function isSelfAssessed(treatment: VatTreatment): boolean {
  return treatment === "reverse_charge" || treatment === "ig_acquisition";
}

/** Rates offered in the line editor (basis points). */
export const EXPENSE_TAX_RATES_BP = [2000, 1300, 1000, 0] as const;

/**
 * Default treatment for a supplier (the user can always override): AT → domestic; EU with UID → reverse_charge
 * (services; switch to ig_acquisition for goods); EU without UID → domestic (user adjusts); non-EU →
 * reverse_charge (B2B services, e.g. US software subscriptions; switch to import for goods).
 */
export function defaultVatTreatment(country: string, uid?: string | null): VatTreatment {
  const c = country.trim().toUpperCase();
  if (!c || c === "AT") return "domestic";
  if (isEuCountry(c)) return uid?.trim() ? "reverse_charge" : "domestic";
  return "reverse_charge";
}

export const hasAustrianUid = (uid: string | null | undefined) => /^ATU/i.test((uid ?? "").replace(/\s/g, ""));

/**
 * VAT deducted for a supplier abroad, or from a receipt in a foreign currency (the country is often still the default AT):
 * probably foreign VAT or none at all, which is no Austrian input VAT (§ 12 Abs 1 Z 1 lit a UStG: "die von anderen
 * Unternehmern in einer Rechnung (§ 11) an ihn gesondert ausgewiesene Steuer", i.e. tax under this law). Only a hint: a
 * foreign supplier registered in Austria (ATU number) may charge Austrian VAT.
 */
export function isForeignVatSuspect(
  e: { vatTreatment: VatTreatment; supplierCountry: string; supplierUid?: string | null; originalCurrency?: string | null },
  hasVat: boolean,
): boolean {
  const country = e.supplierCountry.trim().toUpperCase();
  return e.vatTreatment === "domestic" && hasVat && ((country !== "" && country !== "AT") || !!e.originalCurrency) && !hasAustrianUid(e.supplierUid);
}

/**
 * Reverse charge without tax: the receipt shows none, but the recipient owes the Austrian VAT (§ 19 Abs 1 UStG), which
 * would then be missing from KZ 057. Only a hint: "none" fits if the service is exempt in Austria too, or if its place of
 * supply is abroad (§ 3a Abs 9-11 UStG: hotel, passenger transport, restaurant), where no Austrian VAT is due.
 */
export function isReverseChargeWithoutTax(vatTreatment: VatTreatment, line: { netCents: number; taxCents: number }): boolean {
  return vatTreatment === "reverse_charge" && line.taxCents === 0 && expenseTaxCents(line.netCents, 2000) !== 0;
}

export interface ExpenseCategory {
  key: string;
  label: string;
  group: string;
  /** E1a Kennzahl the category usually maps to (EAR). Verify with the tax advisor. */
  e1aKz: string;
  /** default line.deductibleBp (Vorsteuer share) */
  defaultDeductibleBp: number;
  /**
   * Share deductible for income tax if not 100 % (Bewirtung 50 %). The full cost stays in e1aKz; the rest is added back
   * as a profit-increasing correction (E1a section 5, incomeTaxCorrectionCents / correctionKz). VAT is unaffected.
   */
  incomeTaxDeductibleBp?: number;
  hint?: string;
}

export const EXPENSE_CATEGORIES = [
  { key: "wareneinkauf", label: "Wareneinkauf / Material", group: "Waren & Fremdleistungen", e1aKz: "9100", defaultDeductibleBp: 10000 },
  { key: "fremdleistungen", label: "Fremdleistungen / Subunternehmer", group: "Waren & Fremdleistungen", e1aKz: "9110", defaultDeductibleBp: 10000 },
  { key: "software_abos", label: "Software & Abos", group: "Betrieb", e1aKz: "9230", defaultDeductibleBp: 10000 },
  {
    key: "hardware_gwg",
    label: "Hardware / GWG (≤ 1.000 €)",
    group: "Anlagen",
    e1aKz: "9130",
    defaultDeductibleBp: 10000,
    hint: "Geringwertige Wirtschaftsgüter bis 1.000 € netto sofort absetzbar",
  },
  {
    key: "anlagen",
    label: "Anlagegüter (> 1.000 €, AfA)",
    group: "Anlagen",
    e1aKz: "9130",
    defaultDeductibleBp: 10000,
    hint: "Wird über die Nutzungsdauer abgeschrieben (AfA): im Anlagenverzeichnis anlegen",
  },
  { key: "buero", label: "Büromaterial", group: "Betrieb", e1aKz: "9230", defaultDeductibleBp: 10000 },
  { key: "telefon_internet", label: "Telefon & Internet", group: "Betrieb", e1aKz: "9230", defaultDeductibleBp: 10000 },
  {
    // E 2 2025 Anm. 38: commissions to third parties and licence fees. Whether software subscriptions are licence fees
    // isn't said there; they stay in software_abos (9230)
    key: "provisionen",
    label: "Provisionen & Lizenzgebühren",
    group: "Betrieb",
    e1aKz: "9190",
    defaultDeductibleBp: 10000,
    hint: "Provisionen an Vermittler oder Plattformen, Gebühren für Rechte und Patente. Software und Abos haben eine eigene Kategorie",
  },
  {
    // KZ 9180 is rent, lease and leasing only; heating, electricity, cleaning and Betriebskosten belong in 9230 (E 2
    // 2025 Anm. 37 and 53)
    key: "miete",
    label: "Miete & Pacht",
    group: "Betrieb",
    e1aKz: "9180",
    defaultDeductibleBp: 10000,
    hint: "Geschäftsräume, Coworking, gemietete oder geleaste Geräte. Auto-Leasing gehört zu „Kfz-Leasing“. Betriebskosten, Strom und Heizung haben eine eigene Kategorie. Nicht für die eigene Wohnung",
  },
  {
    key: "betriebskosten",
    label: "Betriebskosten & Energie",
    group: "Betrieb",
    e1aKz: "9230",
    defaultDeductibleBp: 10000,
    hint: "Betriebskosten, Strom, Heizung und Reinigung der Geschäftsräume. Nicht für die eigene Wohnung",
  },
  {
    // not KZ 9150: that one is for the maintenance of buildings only (E 2 2025 Anm. 33.1)
    key: "instandhaltung",
    label: "Instandhaltung & Reparaturen",
    group: "Betrieb",
    e1aKz: "9230",
    defaultDeductibleBp: 10000,
    hint: "Geräte, Einrichtung und gemietete Räume. Arbeiten an einem eigenen Betriebsgebäude gehören in der E 1a zu KZ 9150: dort von Hand umbuchen",
  },
  { key: "reise", label: "Reisekosten", group: "Reise & Fahrzeug", e1aKz: "9160", defaultDeductibleBp: 10000 },
  {
    key: "kfz",
    label: "KFZ-Kosten",
    group: "Reise & Fahrzeug",
    e1aKz: "9170",
    defaultDeductibleBp: 0,
    hint: "Treibstoff, Service, Versicherung. PKW: kein Vorsteuerabzug (außer E-Auto / Fiskal-LKW). Leasingraten gehören zu „Kfz-Leasing“",
  },
  {
    // Leasing instalments aren't car costs in the E 1a (E 2 2025 Anm. 36: "Nicht dazu gehören die AfA … und
    // Leasingaufwendungen/ausgaben (einzutragen in Kennzahl 9180)"). VAT like every other car cost: § 12 Abs 2 Z 2 lit b
    // UStG excludes "Anschaffung (Herstellung), Miete oder … Betrieb" of cars, Z 2a lets 0 g CO2/km in again
    key: "kfz_leasing",
    label: "Kfz-Leasing",
    group: "Reise & Fahrzeug",
    e1aKz: "9180",
    defaultDeductibleBp: 0,
    hint: "Leasingraten für Auto oder Motorrad. PKW: kein Vorsteuerabzug (außer E-Auto / Fiskal-LKW: dort die Vorsteuer in der Position auf 100 % stellen). Treibstoff, Service und Versicherung gehören zu „KFZ-Kosten“",
  },
  {
    key: "bewirtung",
    label: "Bewirtung (50 %)",
    group: "Werbung & Repräsentation",
    e1aKz: "9200",
    defaultDeductibleBp: 10000,
    incomeTaxDeductibleBp: 5000,
    hint: "Geschäftsessen mit Kunden/Partnern zu Werbezwecken: nur zur Hälfte absetzbar (Vorsteuer voll)",
  },
  {
    // Fully deductible: meals that are directly part of the service sold (EStR 2000 Rz 4817) or have no
    // representation component worth mentioning (Rz 4819), i.e. no Repräsentationsaufwand under § 20 Abs 1 Z 3 EStG.
    // So not KZ 9200 ("Werbe- und Repräsentationsaufwendungen") but 9230 ("In den obigen Kennzahlen nicht erfasste
    // übrige Aufwendungen/Betriebsausgaben", form E 1a 2025).
    key: "bewirtung_voll",
    label: "Bewirtung (100 %)",
    group: "Werbung & Repräsentation", // next to the 50 % one in the pickers
    e1aKz: "9230",
    defaultDeductibleBp: 10000,
    hint: "Nur ohne Repräsentation: Arbeitsessen mit eigenen Mitarbeitern oder Verpflegung als Teil der verkauften Leistung (z. B. Seminar). Nicht für Geschäftsessen mit Kunden (50 %)",
  },
  { key: "werbung", label: "Werbung & Marketing", group: "Werbung & Repräsentation", e1aKz: "9200", defaultDeductibleBp: 10000 },
  { key: "fortbildung", label: "Fortbildung & Fachliteratur", group: "Betrieb", e1aKz: "9230", defaultDeductibleBp: 10000 },
  { key: "versicherung", label: "Versicherungen (betrieblich)", group: "Versicherung & Abgaben", e1aKz: "9230", defaultDeductibleBp: 10000 },
  { key: "beratung", label: "Steuer- & Rechtsberatung", group: "Betrieb", e1aKz: "9230", defaultDeductibleBp: 10000 },
  { key: "bankgebuehren", label: "Bank- & Zahlungsgebühren", group: "Versicherung & Abgaben", e1aKz: "9230", defaultDeductibleBp: 10000 },
  {
    key: "svs",
    label: "Sozialversicherung (SVS)",
    group: "Versicherung & Abgaben",
    e1aKz: "9225",
    defaultDeductibleBp: 10000,
    hint: "Eigene Pflichtversicherungsbeiträge",
  },
  { key: "sonstiges", label: "Sonstiges", group: "Sonstiges", e1aKz: "9230", defaultDeductibleBp: 10000 },
] as const satisfies readonly ExpenseCategory[];

export type ExpenseCategoryKey = (typeof EXPENSE_CATEGORIES)[number]["key"];
export const EXPENSE_CATEGORY_KEYS = EXPENSE_CATEGORIES.map((c) => c.key) as [ExpenseCategoryKey, ...ExpenseCategoryKey[]];
export const DEFAULT_EXPENSE_CATEGORY: ExpenseCategoryKey = "sonstiges";

export function getExpenseCategory(key: string): ExpenseCategory | undefined {
  return (EXPENSE_CATEGORIES as readonly ExpenseCategory[]).find((c) => c.key === key);
}

/** Label for a category key; unknown keys are returned unchanged. */
export function categoryLabel(key: string): string {
  return getExpenseCategory(key)?.label ?? key;
}

/**
 * Categories the receipt analysis and the assistant may suggest on their own. bewirtung_voll is left out: whether a
 * meal is fully deductible depends on the occasion, which no receipt shows, so they suggest the 50 % one.
 */
export const SUGGESTED_EXPENSE_CATEGORIES: readonly ExpenseCategory[] = EXPENSE_CATEGORIES.filter((c) => c.key !== "bewirtung_voll");

/** Part of a category's cost that is not deductible for income tax (0 without incomeTaxDeductibleBp). */
export function incomeTaxCorrectionCents(category: ExpenseCategory | undefined, costCents: number): number {
  const bp = category?.incomeTaxDeductibleBp ?? BP_SCALE;
  return costCents - roundHalfAwayFromZero((costCents * bp) / BP_SCALE);
}

/**
 * E1a section 5 Kennzahl that corrects a section 4 Kennzahl (form E 1a 2025: "Korrekturen zu … Kennzahl 9200" = 9280,
 * BMF Ausfüllhilfe E 2 Anm. 68: "insbesondere … § 20 Abs. 1 Z 3"); anything else: 9290 "Sonstige Änderungen".
 */
export function correctionKz(e1aKz: string): string {
  return e1aKz === "9200" ? "9280" : "9290";
}

/** Tax for a net amount at a rate, commercially rounded: expenseTaxCents(1000, 2000) → 200. */
export function expenseTaxCents(netCents: number, rateBp: number): number {
  return roundHalfAwayFromZero((netCents * rateBp) / BP_SCALE);
}

/** 100 % betrieblich (no Privatanteil). */
export const FULL_BUSINESS_SHARE_BP = BP_SCALE;

/** Lines of this category are capitalized (asset register, AfA), never expensed. */
export const CAPITALIZED_CATEGORY = "anlagen";

export const isCapitalized = (category: string | undefined) => category === CAPITALIZED_CATEGORY;

/** Hint threshold: under 10 % business use there is no Vorsteuerabzug at all (§ 12 Abs 2 Z 1 UStG). */
export const MIN_BUSINESS_SHARE_FOR_VAT_BP = 1000;

export interface ExpenseLineShares {
  taxCents: number;
  deductibleBp: number;
  businessShareBp: number;
}

/**
 * Deductible input VAT (Vorsteuer) of a line: taxCents × deductibleBp × businessShareBp, rounded once. Before
 * Kleinunternehmer / treatment "none" checks (callers apply those).
 */
export function deductibleTaxCents(line: ExpenseLineShares): number {
  return roundHalfAwayFromZero((line.taxCents * line.deductibleBp * line.businessShareBp) / (BP_SCALE * BP_SCALE));
}

/** Amount the line costs in total: net + (charged or self-assessed) tax; treatment "none" has no VAT. */
export function expenseFullCents(line: { netCents: number; taxCents: number }, treatment: VatTreatment): number {
  return treatment === "none" ? line.netCents : line.netCents + line.taxCents;
}

/**
 * Anschaffungskosten of a line regardless of its business share: net + non-deductible VAT (tax × (1 − d));
 * Kleinunternehmer: gross. The AfA basis of a capitalized line (fixed_assets.costCents) and the cost the GWG limit
 * is checked against.
 */
export function acquisitionCostCents(
  line: { netCents: number; taxCents: number; deductibleBp: number },
  treatment: VatTreatment,
  smallBusiness: boolean,
): number {
  if (treatment === "none") return line.netCents;
  return line.netCents + line.taxCents - (smallBusiness ? 0 : deductibleTaxCents({ ...line, businessShareBp: BP_SCALE }));
}

/**
 * Privatanteil of a line (Privatentnahme: no Betriebsausgabe, no Vorsteuer):
 * - expensed lines: full × (1 − businessShareBp), rounded;
 * - capitalized lines (anlagen): only the private part of the deductible VAT, round(tax × d) − round(tax × d × s);
 *   the asset itself is capitalized in full and only its AfA is split (src/shared/assets.ts). Kleinunternehmer: 0.
 */
export function expensePrivateCents(
  line: { netCents: number; taxCents: number; deductibleBp: number; businessShareBp: number; category?: string },
  treatment: VatTreatment,
  smallBusiness = false,
): number {
  if (line.businessShareBp >= BP_SCALE) return 0;
  if (isCapitalized(line.category)) {
    if (treatment === "none" || smallBusiness) return 0;
    return deductibleTaxCents({ ...line, businessShareBp: BP_SCALE }) - deductibleTaxCents(line);
  }
  return roundHalfAwayFromZero((expenseFullCents(line, treatment) * (BP_SCALE - line.businessShareBp)) / BP_SCALE);
}

/**
 * Expense cost (Betriebsausgabe) of a line, or of a pro-rata slice of one, on the EAR basis, shared by the EAR
 * (services/tax.ts), the dashboard and the editor: full − Vorsteuer − Privatanteil, i.e. the business share of net
 * plus non-deductible VAT (e.g. KFZ). For a Kleinunternehmer (no Vorsteuer) all VAT of the business share is cost.
 * For a capitalized line this is its Anschaffungskosten (acquisitionCostCents), which never count as expense.
 */
export function expenseCostCents(
  line: { netCents: number; taxCents: number; deductibleCents: number; privateCents: number },
  treatment: VatTreatment,
  smallBusiness: boolean,
): number {
  const vst = treatment === "none" || smallBusiness ? 0 : line.deductibleCents;
  return expenseFullCents(line, treatment) - vst - line.privateCents;
}

export interface ExpenseLineSplit {
  /** Betriebsausgabe (expensed lines) */
  costCents: number;
  /** Anschaffungskosten of capitalized (anlagen) lines: AfA basis, without the share */
  capitalizedCents: number;
  /** abziehbare Vorsteuer (0 for Kleinunternehmer / "none") */
  deductibleCents: number;
  /** Privatanteil (Privatentnahme) */
  privateCents: number;
}

/** A line split into Betriebsausgabe or Anschaffungskosten + Vorsteuer + Privatanteil (sums to expenseFullCents). */
export function splitExpenseLine(
  line: { netCents: number; taxCents: number; deductibleBp: number; businessShareBp: number; category?: string },
  treatment: VatTreatment,
  smallBusiness: boolean,
): ExpenseLineSplit {
  const taxCents = treatment === "none" ? 0 : line.taxCents;
  const l = { ...line, taxCents };
  const deductibleCents = treatment === "none" || smallBusiness ? 0 : deductibleTaxCents(l);
  const privateCents = expensePrivateCents(l, treatment, smallBusiness);
  const cost = expenseCostCents({ ...l, deductibleCents, privateCents }, treatment, smallBusiness);
  return isCapitalized(line.category)
    ? { costCents: 0, capitalizedCents: cost, deductibleCents, privateCents }
    : { costCents: cost, capitalizedCents: 0, deductibleCents, privateCents };
}

/** Sum of splitExpenseLine over lines. */
export function splitExpenseLines(
  lines: readonly { netCents: number; taxCents: number; deductibleBp: number; businessShareBp: number; category?: string }[],
  treatment: VatTreatment,
  smallBusiness: boolean,
): ExpenseLineSplit {
  const out: ExpenseLineSplit = { costCents: 0, capitalizedCents: 0, deductibleCents: 0, privateCents: 0 };
  for (const l of lines) {
    const s = splitExpenseLine(l, treatment, smallBusiness);
    out.costCents += s.costCents;
    out.capitalizedCents += s.capitalizedCents;
    out.deductibleCents += s.deductibleCents;
    out.privateCents += s.privateCents;
  }
  return out;
}

type CostLine = { netCents: number; taxCents: number; deductibleBp: number; businessShareBp: number; category?: string };

/**
 * Assets bought with an expense whose cost the expense also deducts at once (its lines were moved to another category
 * after the asset was made): the AfA then deducts it a second time.
 * - "all": there are assets, but no line is capitalized (anlagen) any more.
 * - "part": some lines still are, and what the assets cost beyond them is exactly the cost of one or more other lines
 *   (as booked or net: anlagen deducts all of the VAT, the new category maybe not). It can still be chance, so this one
 *   only warns and doesn't block the E 1a. Any other difference proves nothing (incidental costs from another receipt, a
 *   credit taken off the asset, costs rounded or changed by hand), so it isn't reported.
 * Null: nothing is deducted twice. An expense without lines or with nothing deducted is in no report.
 */
export function deductedTwice(lines: readonly CostLine[], treatment: VatTreatment, smallBusiness: boolean, assets: readonly { costCents: number; businessShareBp: number }[]): "all" | "part" | null {
  if (!assets.some((a) => a.businessShareBp > 0)) return null; // private: no AfA to deduct
  const assetCents = assets.reduce((t, a) => t + a.costCents, 0);
  const expensed = lines.filter((l) => !isCapitalized(l.category) && splitExpenseLine(l, treatment, smallBusiness).costCents > 0);
  if (assetCents <= 0 || !expensed.length) return null;
  const cost = (l: CostLine) => acquisitionCostCents(l, treatment, smallBusiness);
  const capitalized = lines.filter((l) => isCapitalized(l.category));
  if (!capitalized.length) return "all";
  const beyond = assetCents - capitalized.reduce((t, l) => t + cost(l), 0);
  if (beyond <= 0) return null;
  const costs = expensed.map((l) => [...new Set([cost(l), cost({ ...l, deductibleBp: BP_SCALE })])]);
  // on a long receipt some combination would fit by chance: only single lines, or all of them as booked
  if (costs.length > MAX_COMBINED_LINES) return costs.some((c) => c.includes(beyond)) || costs.reduce((t, c) => t + c[0]!, 0) === beyond ? "part" : null;
  let sums = new Set([0]);
  for (const c of costs) sums = new Set([...sums, ...[...sums].flatMap((s) => c.map((x) => s + x))]);
  return sums.has(beyond) ? "part" : null;
}

const MAX_COMBINED_LINES = 6;

/** What is wrong and both ways out (German). `assets`: "AV-0001 Laptop". */
export function deductedTwiceText(kind: "all" | "part", assets: readonly string[]): string {
  const list = assets.join(", ");
  const many = assets.length > 1;
  return kind === "all"
    ? `Die Kosten zählen doppelt: sofort als Ausgabe und noch einmal über die Abschreibung von ${list}. Stell die Kategorie der Ausgabe wieder auf „${categoryLabel(CAPITALIZED_CATEGORY)}“, oder lösche ${many ? "die Anlagen" : "die Anlage"} im Anlagenverzeichnis.`
    : `Ein Teil der Kosten zählt vermutlich doppelt: sofort als Ausgabe und noch einmal in den Anschaffungskosten von ${list}. Bitte prüfen. Wenn ja, stell die Kategorie der Position auf „${categoryLabel(CAPITALIZED_CATEGORY)}“, oder zieh ihren Betrag bei der Anlage ab. Gibt es für die Position eine eigene Anlage, lösche sie.`;
}

/** Back-calculate net and tax from a gross amount ("Brutto-Eingabe"): gross 1200 @ 20 % → { net 1000, tax 200 }. */
export function netFromGross(grossCents: number, rateBp: number): { netCents: number; taxCents: number } {
  const netCents = roundHalfAwayFromZero((grossCents * BP_SCALE) / (BP_SCALE + rateBp));
  return { netCents, taxCents: grossCents - netCents };
}

export interface ExpenseLineAmounts {
  netCents: number;
  taxCents: number;
}

/** Amount payable to the supplier for a line: net + tax, or net for self-assessed treatments. */
export function payableCents(line: ExpenseLineAmounts, treatment: VatTreatment): number {
  return isSelfAssessed(treatment) ? line.netCents : line.netCents + line.taxCents;
}

/** Net and tax of a line whose amount payable is known. */
export function splitPayable(payable: number, rateBp: number, treatment: VatTreatment): ExpenseLineAmounts {
  if (treatment === "none") return { netCents: payable, taxCents: 0 };
  return isSelfAssessed(treatment) ? { netCents: payable, taxCents: expenseTaxCents(payable, rateBp) } : netFromGross(payable, rateBp);
}

type RatedLine = ExpenseLineAmounts & { taxRateBp: number };

/**
 * Another VAT treatment for an expense whose amount payable is known (receipt in a foreign currency: what the bank
 * debited). That amount stays, net and tax are split anew. 20 % where the lines have no rate to go by: coming from "none",
 * or when the recipient now owes the tax.
 */
export function changeTreatment<T extends RatedLine>(lines: readonly T[], prev: VatTreatment, next: VatTreatment): T[] {
  const fallback = prev === "none" || (isSelfAssessed(next) && !isSelfAssessed(prev)) ? 2000 : 0;
  return lines.map((l) => {
    const taxRateBp = next === "none" ? 0 : l.taxRateBp || fallback;
    return { ...l, taxRateBp, ...splitPayable(payableCents(l, prev), taxRateBp, next) };
  });
}

/**
 * Gives an expense a new amount payable, split among its lines in proportion to `shares` (default: what they amount to
 * now). Nothing to go by (all 0): everything on the first line.
 */
export function allotPayable<T extends RatedLine>(
  lines: readonly T[],
  totalCents: number,
  treatment: VatTreatment,
  shares: readonly number[] = lines.map((l) => payableCents(l, treatment)),
): T[] {
  const sum = shares.reduce((t, s) => t + s, 0);
  let share = 0;
  let given = 0;
  return lines.map((l, i) => {
    share += shares[i]!;
    const upTo = sum ? roundHalfAwayFromZero(totalCents * (share / sum)) : totalCents;
    const payable = upTo - given;
    given = upTo;
    return { ...l, ...splitPayable(payable, l.taxRateBp, treatment) };
  });
}

export interface ExpenseTotals {
  netCents: number;
  taxCents: number;
  grossCents: number;
}

/** The single totals function for expenses (see header comment). */
export function calcExpenseTotals(lines: readonly ExpenseLineAmounts[], treatment: VatTreatment): ExpenseTotals {
  let netCents = 0;
  let taxCents = 0;
  for (const l of lines) {
    netCents += l.netCents;
    taxCents += l.taxCents;
  }
  return { netCents, taxCents, grossCents: isSelfAssessed(treatment) ? netCents : netCents + taxCents };
}

/** Draft expenses (e.g. a dropped receipt) have no lines or no supplier yet. */
export function isExpenseIncomplete(e: { supplierName: string; lineCount: number }): boolean {
  return !e.supplierName.trim() || e.lineCount === 0;
}

/** Accepted receipt uploads. */
export const RECEIPT_MIME_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
export const RECEIPT_ACCEPT = ".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp";
export const RECEIPT_MAX_BYTES = 20 * 1024 * 1024;

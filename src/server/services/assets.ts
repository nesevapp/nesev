import { and, asc, eq, inArray, max, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  afaForYear,
  type AfaShare,
  afaShare,
  type AfaYear,
  type AssetInput,
  assetSchedule,
  annualAfaCents,
  bookValueAtYearEnd,
  businessDisposalOf,
  businessShareOf,
  DISPOSAL_KIND_LABELS,
  type DisposalKind,
  formatAssetNumber,
  GWG_LIMIT_CENTS,
  halfYearAfa,
  isDisposalIncomplete,
  isFirstHalf,
  monthlyAfaOf,
} from "../../shared/assets";
import { ALLOWANCE_LABELS, allowanceProblems } from "../../shared/allowances";
import { formatDate, todayIso } from "../../shared/dates";
import { formatCents } from "../../shared/money";
import { acquisitionCostCents, deductedTwice, deductedTwiceText, FULL_BUSINESS_SHARE_BP, type VatTreatment } from "../../shared/expenses";
import type { AssetCreate, AssetDisposal, AssetUpdate } from "../../shared/schemas/asset";
import type { TaxStatusTimeline } from "../../shared/tax-status";
import { TAX_MODE_LABELS, type TaxMode } from "../../shared/tax";
import type { DbOrTx } from "../db/client";
import { documents, expenseLines, expenses, type FixedAsset, fixedAssets } from "../db/schema";
import { csvAmount, csvRate, toCsv } from "./export";
import { forgetDisposalCause } from "./tax-answers";
import { loadTaxStatus, taxStatusAt } from "./tax-status";

// Anlagenverzeichnis (fixed_assets). Depreciation math lives in src/shared/assets.ts; this service adds
// persistence, the yearly register, the prefill from an expense's "anlagen" lines and the per-year AfA that
// the EAR (services/tax.ts) and the dashboard use instead of those expense lines.
// Asset numbers are integers shown as AV-0001: max + 1 unless given, unique but not gapless.

/** Category of expense lines that are capitalized instead of expensed. */
export const ASSET_CATEGORY = "anlagen";

export interface ExpenseRef {
  id: number;
  number: string | null;
  supplierName: string;
  issueDate: string;
}

export type AssetWithExpense = FixedAsset & { expense: ExpenseRef | null };

export interface AssetDetail extends AssetWithExpense {
  annualAfaCents: number;
  /** business part of the annual AfA (round(AfA × businessShareBp)) */
  annualBusinessAfaCents: number;
  /** AfA on the full cost; businessCents / privateCents split AfA + write-off by businessShareBp */
  schedule: (AfaYear & AfaShare)[];
  /** cost at or below the GWG limit (could have been expensed at once) */
  gwg: boolean;
  /** invoice the asset was sold with */
  disposalDocument: { id: number; number: string; issueDate: string; status: string; paidAt: string | null; netCents: number; taxMode: TaxMode } | null;
  /** sold, but VAT rate / payment date missing: not in EAR and UVA (isDisposalIncomplete) */
  disposalIncomplete: boolean;
}

export interface AssetRegisterRow extends AssetWithExpense {
  /** book value at 1.1. of the year (cost if put in service that year) */
  startCents: number;
  afaCents: number;
  /** remaining book value written off on disposal in this year */
  disposalCents: number;
  /** AfA up to and including this year (incl. disposal write-off) */
  accumulatedCents: number;
  /** AfA + disposal write-off of this year: business part (Betriebsausgabe) and Privatanteil */
  businessAfaCents: number;
  privateAfaCents: number;
  /** book value at 31.12. */
  endCents: number;
  /** disposed in this year */
  disposedThisYear: boolean;
  /** see AssetDetail.disposalIncomplete */
  disposalIncomplete: boolean;
}

export interface AssetRegister {
  year: number;
  years: number[];
  rows: AssetRegisterRow[];
  totals: {
    costCents: number;
    startCents: number;
    afaCents: number;
    disposalCents: number;
    endCents: number;
    proceedsCents: number;
    businessAfaCents: number;
    privateAfaCents: number;
  };
  /** assets not in this year's register (put in service later or disposed earlier) */
  hiddenCount: number;
  /**
   * [Jän–Jun, Jul–Dez]: Zugänge = cost of assets put in service in that half; AfA = AfA incl. disposal write-off
   * (shared/assets.ts halfYearAfa), so both halves add up to totals.afaCents + totals.disposalCents.
   */
  halves: { additionsCents: number; afaCents: number }[];
}

export function assetInput(a: Pick<FixedAsset, "costCents" | "usefulLifeYears" | "inServiceDate" | "disposalDate">): AssetInput {
  return { costCents: a.costCents, usefulLifeYears: a.usefulLifeYears, inServiceDate: a.inServiceDate, disposalDate: a.disposalDate };
}

const yearOf = (date: string) => Number(date.slice(0, 4));

function loadAssets(db: DbOrTx, where?: ReturnType<typeof eq>): AssetWithExpense[] {
  return db
    .select({
      asset: fixedAssets,
      expenseId: expenses.id,
      expenseNumber: expenses.number,
      supplierName: expenses.supplierName,
      issueDate: expenses.issueDate,
    })
    .from(fixedAssets)
    .leftJoin(expenses, eq(expenses.id, fixedAssets.expenseId))
    .where(where)
    .orderBy(asc(fixedAssets.number))
    .all()
    .map((r) => ({
      ...r.asset,
      expense:
        r.expenseId != null
          ? { id: r.expenseId, number: r.expenseNumber, supplierName: r.supplierName ?? "", issueDate: r.issueDate ?? "" }
          : null,
    }));
}

export function getAsset(db: DbOrTx, id: number): AssetWithExpense | undefined {
  return loadAssets(db, eq(fixedAssets.id, id))[0];
}

/** Like getAsset, but throws a 404 HTTPException when missing. */
export function requireAsset(db: DbOrTx, id: number): AssetWithExpense {
  const asset = getAsset(db, id);
  if (!asset) throw new HTTPException(404, { message: "Anlage nicht gefunden" });
  return asset;
}

export function getAssetDetail(db: DbOrTx, id: number): AssetDetail {
  const a = requireAsset(db, id);
  const annual = annualAfaCents(a);
  return {
    ...a,
    annualAfaCents: annual,
    annualBusinessAfaCents: businessShareOf(annual, a.businessShareBp),
    schedule: assetSchedule(assetInput(a)).map((r) => ({ ...r, ...afaShare(r, a.businessShareBp) })),
    gwg: a.costCents <= GWG_LIMIT_CENTS,
    disposalDocument: a.disposalDocumentId == null ? null : (saleInvoice(db, a.disposalDocumentId) ?? null),
    disposalIncomplete: isDisposalIncomplete(a),
  };
}

function saleInvoice(db: DbOrTx, id: number) {
  const d = db
    .select({
      id: documents.id,
      type: documents.type,
      number: documents.number,
      issueDate: documents.issueDate,
      status: documents.status,
      paidAt: documents.paidAt,
      netCents: documents.netCents,
      taxMode: documents.taxMode,
    })
    .from(documents)
    .where(eq(documents.id, id))
    .get();
  if (!d || d.type !== "invoice" || d.status === "draft" || !d.number) return undefined;
  return { id: d.id, number: d.number, issueDate: d.issueDate, status: d.status as string, paidAt: d.paidAt, netCents: d.netCents, taxMode: d.taxMode };
}

export function nextAssetNumber(db: DbOrTx): number {
  const row = db.select({ last: max(fixedAssets.number) }).from(fixedAssets).get();
  return (row?.last ?? 0) + 1;
}

function assertNumberFree(db: DbOrTx, number: number, exceptId?: number) {
  const taken = db
    .select({ id: fixedAssets.id })
    .from(fixedAssets)
    .where(and(eq(fixedAssets.number, number), exceptId ? ne(fixedAssets.id, exceptId) : undefined))
    .get();
  if (taken) throw new HTTPException(409, { message: `Anlagennummer ${formatAssetNumber(number)} ist bereits vergeben` });
}

function assertExpense(db: DbOrTx, expenseId: number | null | undefined) {
  if (expenseId == null) return;
  if (!db.select({ id: expenses.id }).from(expenses).where(eq(expenses.id, expenseId)).get())
    throw new HTTPException(404, { message: "Ausgabe nicht gefunden" });
}

function assertDates(a: { acquisitionDate: string; inServiceDate: string; disposalDate?: string | null }) {
  if (a.inServiceDate < a.acquisitionDate)
    throw new HTTPException(400, { message: "Die Inbetriebnahme kann nicht vor der Anschaffung liegen" });
  if (a.disposalDate && a.disposalDate < a.inServiceDate)
    throw new HTTPException(400, { message: "Das Ausscheiden kann nicht vor der Inbetriebnahme liegen" });
}

/** An allowance the asset can't have is refused (shared/allowances.ts), also when another field changes. */
function assertAllowance(a: Partial<Pick<FixedAsset, "allowance" | "isUsed" | "businessShareBp">> & Pick<FixedAsset, "acquisitionDate" | "costCents" | "usefulLifeYears">) {
  const allowance = a.allowance ?? "none";
  const problems = allowanceProblems({ ...a, isUsed: a.isUsed ?? false, businessShareBp: a.businessShareBp ?? FULL_BUSINESS_SHARE_BP }, allowance);
  if (problems.length) throw new HTTPException(422, { message: `${ALLOWANCE_LABELS[allowance]} nicht möglich: ${problems.join(" ")}` });
}

export function createAsset(db: DbOrTx, data: AssetCreate): AssetDetail {
  const id = db.transaction((tx) => {
    const { number, ...rest } = data;
    if (number !== undefined) assertNumberFree(tx, number);
    assertExpense(tx, rest.expenseId);
    assertDates(rest);
    assertAllowance(rest);
    return tx
      .insert(fixedAssets)
      .values({ ...rest, number: number ?? nextAssetNumber(tx) })
      .returning({ id: fixedAssets.id })
      .get().id;
  });
  return getAssetDetail(db, id);
}

export function updateAsset(db: DbOrTx, id: number, data: AssetUpdate): AssetDetail {
  db.transaction((tx) => {
    const current = requireAsset(tx, id);
    if (data.number !== undefined) assertNumberFree(tx, data.number, id);
    if (data.expenseId !== undefined) assertExpense(tx, data.expenseId);
    assertDates({ ...current, ...data });
    assertAllowance({ ...current, ...data });
    if (Object.keys(data).length) tx.update(fixedAssets).set({ ...data }).where(eq(fixedAssets.id, id)).run();
  });
  return getAssetDetail(db, id);
}

export function deleteAsset(db: DbOrTx, id: number): void {
  requireAsset(db, id);
  db.delete(fixedAssets).where(eq(fixedAssets.id, id)).run();
}

/**
 * Sold or scrapped (also changes an existing disposal): the remaining book value is written off in the disposal year;
 * a sale also brings proceeds (services/asset-sales.ts). `data` is checked by assetDisposalSchema.
 */
export function disposeAsset(db: DbOrTx, id: number, data: AssetDisposal): AssetDetail {
  db.transaction((tx) => setDisposal(tx, id, data));
  return getAssetDetail(db, id);
}

function setDisposal(db: DbOrTx, id: number, data: AssetDisposal): void {
  const current = requireAsset(db, id);
  assertDates({ ...current, disposalDate: data.disposalDate });
  // another event than the one the question was about (year-end.ts asks for the cause of a scrapped asset)
  if (current.disposalDate && (current.disposalKind !== data.disposalKind || current.disposalDate !== data.disposalDate)) forgetDisposalCause(db, id);
  const sold = data.disposalKind === "sold";
  const documentId = sold ? (data.disposalDocumentId ?? null) : null;
  const proceedsCents = sold ? (data.disposalProceedsCents ?? 0) : 0;
  const taxRateBp = sold && documentId == null ? (data.disposalTaxRateBp ?? null) : null;
  if (documentId != null) assertSaleInvoice(db, id, documentId, proceedsCents);
  if (taxRateBp && taxStatusAt(db, data.disposalDate).smallBusiness)
    throw new HTTPException(400, { message: `Am ${formatDate(data.disposalDate)} bist du Kleinunternehmer (Steuerstatus): der Verkauf ist ohne USt (0 %) zu erfassen` });
  db.update(fixedAssets)
    .set({
      disposalKind: data.disposalKind,
      disposalDate: data.disposalDate,
      disposalProceedsCents: proceedsCents,
      disposalDocumentId: documentId,
      disposalTaxRateBp: taxRateBp,
      disposalPaidAt: sold && documentId == null ? (data.disposalPaidAt ?? null) : null,
    })
    .where(eq(fixedAssets.id, id))
    .run();
}

/** The invoice must be finalized and domestic, and its net must cover the proceeds of all assets sold with it. */
function assertSaleInvoice(db: DbOrTx, assetId: number, documentId: number, proceedsCents: number) {
  const invoice = saleInvoice(db, documentId);
  if (!invoice) throw new HTTPException(400, { message: "Nur eine fertiggestellte Rechnung kann mit dem Verkauf verknüpft werden" });
  // nesev treats every invoice as services. Goods sold abroad would be an ig. Lieferung (KZ 017, ZM) or an Ausfuhr
  // (KZ 011), which isn't modelled: the UVA and the ZM would be wrong (docs/tax-notes.md 3).
  if (invoice.taxMode === "EU_REVERSE_CHARGE" || invoice.taxMode === "THIRD_COUNTRY")
    throw new HTTPException(400, {
      message: `Rechnung ${invoice.number} (${TAX_MODE_LABELS[invoice.taxMode]}) kann nicht verknüpft werden: Der Verkauf einer Anlage ins Ausland ist eine Warenlieferung (innergemeinschaftliche Lieferung bzw. Ausfuhr), und die unterstützt nesev nicht. Bitte mit einer Steuerberatung klären.`,
    });
  const others = db
    .select({ cents: sql<number>`coalesce(sum(${fixedAssets.disposalProceedsCents}), 0)` })
    .from(fixedAssets)
    .where(and(eq(fixedAssets.disposalDocumentId, documentId), ne(fixedAssets.id, assetId)))
    .get()!.cents;
  const available = invoice.netCents - others;
  if (proceedsCents > available)
    throw new HTTPException(400, {
      message: `Der Erlös (${formatCents(proceedsCents)}) ist höher als der Nettobetrag der Rechnung ${invoice.number} (${formatCents(invoice.netCents)}${others ? `, davon ${formatCents(others)} schon für andere Anlagen` : ""})`,
    });
}

export function undoDisposal(db: DbOrTx, id: number): AssetDetail {
  requireAsset(db, id);
  db.transaction((tx) => {
    tx.update(fixedAssets)
      .set({ disposalDate: null, disposalKind: null, disposalProceedsCents: null, disposalDocumentId: null, disposalTaxRateBp: null, disposalPaidAt: null })
      .where(eq(fixedAssets.id, id))
      .run();
    forgetDisposalCause(tx, id);
  });
  return getAssetDetail(db, id);
}

// ── Register (Anlagenverzeichnis) ───────────────────────────────────────────────

/** In the register of `year`: put in service by then and not disposed before it. */
function inRegister(a: FixedAsset, year: number): boolean {
  return yearOf(a.inServiceDate) <= year && (!a.disposalDate || yearOf(a.disposalDate) >= year);
}

export function assetRegister(db: DbOrTx, year: number, today = todayIso()): AssetRegister {
  const all = loadAssets(db);
  const rows: AssetRegisterRow[] = [];
  const halves = [0, 1].map(() => ({ additionsCents: 0, afaCents: 0 }));
  for (const a of all) {
    if (!inRegister(a, year)) continue;
    const input = assetInput(a);
    if (yearOf(a.inServiceDate) === year) halves[isFirstHalf(a.inServiceDate) ? 0 : 1]!.additionsCents += a.costCents;
    halfYearAfa(input, year).forEach((c, h) => (halves[h]!.afaCents += c));
    const { afaCents, disposalCents } = afaForYear(input, year);
    const startCents = yearOf(a.inServiceDate) === year ? a.costCents : bookValueAtYearEnd(input, year - 1);
    const endCents = bookValueAtYearEnd(input, year);
    rows.push({
      ...a,
      startCents,
      afaCents,
      disposalCents,
      accumulatedCents: a.costCents - endCents,
      ...(({ businessCents, privateCents }) => ({ businessAfaCents: businessCents, privateAfaCents: privateCents }))(
        afaShare({ afaCents, disposalCents }, a.businessShareBp),
      ),
      endCents,
      disposedThisYear: !!a.disposalDate && yearOf(a.disposalDate) === year,
      disposalIncomplete: isDisposalIncomplete(a),
    });
  }
  const sum = (f: (r: AssetRegisterRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  const thisYear = yearOf(today);
  const firstYear = Math.min(thisYear, year, ...all.map((a) => yearOf(a.inServiceDate)));
  const years = Array.from({ length: Math.max(thisYear, year) - firstYear + 1 }, (_, i) => Math.max(thisYear, year) - i);
  return {
    year,
    years,
    rows,
    totals: {
      costCents: sum((r) => r.costCents),
      startCents: sum((r) => r.startCents),
      afaCents: sum((r) => r.afaCents),
      disposalCents: sum((r) => r.disposalCents),
      endCents: sum((r) => r.endCents),
      proceedsCents: sum((r) => (r.disposedThisYear ? (r.disposalProceedsCents ?? 0) : 0)),
      businessAfaCents: sum((r) => r.businessAfaCents),
      privateAfaCents: sum((r) => r.privateAfaCents),
    },
    hiddenCount: all.length - rows.length,
    halves,
  };
}

/**
 * `claimed`: allowance per asset id. The register has to show it (§ 11 Abs 6, § 10 Abs 7 EStG); the amount comes from
 * the year-end calculation (services/tax-years.ts registerAllowances). A preliminary one is labelled in the text
 * column, so the amounts stay numbers.
 */
export function assetsCsv(r: AssetRegister, claimed: ReadonlyMap<number, { cents: number; preliminary: boolean }> = new Map()): string {
  const rows = r.rows.map((a) => [
    formatAssetNumber(a.number),
    a.name,
    formatDate(a.acquisitionDate),
    formatDate(a.inServiceDate),
    csvAmount(a.costCents),
    String(a.usefulLifeYears),
    csvAmount(a.startCents),
    csvAmount(a.afaCents),
    csvAmount(a.disposalCents),
    csvAmount(a.accumulatedCents),
    csvAmount(a.endCents),
    csvRate(a.businessShareBp),
    csvAmount(a.businessAfaCents),
    csvAmount(a.privateAfaCents),
    a.disposalDate ? formatDate(a.disposalDate) : "",
    a.disposalDate && a.disposalKind ? DISPOSAL_KIND_LABELS[a.disposalKind] : "",
    a.disposedThisYear && a.disposalProceedsCents != null ? csvAmount(a.disposalProceedsCents) : "",
    a.expense?.number ?? "",
    a.isUsed ? "ja" : "",
    a.allowance === "none" ? "" : `${ALLOWANCE_LABELS[a.allowance]}${claimed.get(a.id)?.preliminary ? " (vorläufig)" : ""}`,
    claimed.has(a.id) ? csvAmount(claimed.get(a.id)!.cents) : "",
  ]);
  const t = r.totals;
  rows.push([
    "Summe",
    "",
    "",
    "",
    csvAmount(t.costCents),
    "",
    csvAmount(t.startCents),
    csvAmount(t.afaCents),
    csvAmount(t.disposalCents),
    "",
    csvAmount(t.endCents),
    "",
    csvAmount(t.businessAfaCents),
    csvAmount(t.privateAfaCents),
    "",
    "",
    csvAmount(t.proceedsCents),
    "",
    "",
    "",
    "",
  ]);
  return toCsv(
    [
      "Nr.",
      "Bezeichnung",
      "Anschaffung",
      "Inbetriebnahme",
      "Anschaffungskosten",
      "Nutzungsdauer (Jahre)",
      `Buchwert 1.1.${r.year}`,
      `AfA ${r.year}`,
      "Restbuchwert-Abgang",
      "AfA kumuliert",
      `Buchwert 31.12.${r.year}`,
      "Betrieblich %",
      `AfA ${r.year} betrieblich (inkl. Abgang)`,
      `AfA ${r.year} privat (inkl. Abgang)`,
      "Ausgeschieden am",
      "Art des Ausscheidens",
      "Erlös (netto)",
      "Ausgabe",
      "Gebraucht",
      "Freibetrag",
      "Freibetrag Betrag",
    ],
    rows,
  );
}

export const assetFileNames = { register: (year: number) => `anlagenverzeichnis-${year}.csv` };

// ── Links to expenses ───────────────────────────────────────────────────────────

export interface AssetLink {
  id: number;
  number: number;
  name: string;
  expenseId: number;
  costCents: number;
  businessShareBp: number;
}

/** Assets bought with an expense (for the hints in the expense editor and list). */
export function assetLinks(db: DbOrTx): AssetLink[] {
  return db
    .select({ id: fixedAssets.id, number: fixedAssets.number, name: fixedAssets.name, expenseId: fixedAssets.expenseId, costCents: fixedAssets.costCents, businessShareBp: fixedAssets.businessShareBp })
    .from(fixedAssets)
    .where(sql`${fixedAssets.expenseId} is not null`)
    .orderBy(asc(fixedAssets.number))
    .all() as AssetLink[];
}

export interface AssetPrefill {
  expenseId: number;
  expenseNumber: string | null;
  supplierName: string;
  name: string;
  acquisitionDate: string;
  inServiceDate: string;
  /** cost of the "anlagen" lines not yet covered by linked assets */
  costCents: number;
  /** cost of all "anlagen" lines: net + non-deductible tax (Kleinunternehmer: + all tax), regardless of the share */
  totalCostCents: number;
  /** the lines' betrieblicher Anteil (cost-weighted when the lines differ) */
  businessShareBp: number;
  /** cost of assets already linked to this expense */
  linkedCostCents: number;
}

/** Prefill for "Im Anlagenverzeichnis anlegen" from an expense's "anlagen" lines. */
export function assetPrefillFromExpense(db: DbOrTx, expenseId: number): AssetPrefill {
  const e = db.select().from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!e) throw new HTTPException(404, { message: "Ausgabe nicht gefunden" });
  const lines = db
    .select()
    .from(expenseLines)
    .where(and(eq(expenseLines.expenseId, expenseId), eq(expenseLines.category, ASSET_CATEGORY)))
    .orderBy(asc(expenseLines.position))
    .all();
  if (lines.length === 0) throw new HTTPException(400, { message: "Die Ausgabe hat keine Position der Kategorie „Anlagegüter“" });
  // Kleinunternehmer at the Belegdatum: no Vorsteuer, the asset costs gross
  const smallBusiness = taxStatusAt(db, e.issueDate).smallBusiness;
  // net + non-deductible VAT (tax × (1 − d)), regardless of the business share: the AfA runs on the full cost and
  // only its Betriebsausgabe is scaled by the asset's share (src/shared/assets.ts)
  const costs = lines.map((l) => acquisitionCostCents(l, e.vatTreatment as VatTreatment, smallBusiness));
  const totalCostCents = costs.reduce((s, c) => s + c, 0);
  const shares = new Set(lines.map((l) => l.businessShareBp));
  const businessShareBp =
    shares.size === 1 || totalCostCents <= 0
      ? lines[0]!.businessShareBp
      : Math.round(lines.reduce((s, l, i) => s + l.businessShareBp * costs[i]!, 0) / totalCostCents);
  const linkedCostCents = db
    .select({ cents: sql<number>`coalesce(sum(${fixedAssets.costCents}), 0)` })
    .from(fixedAssets)
    .where(eq(fixedAssets.expenseId, expenseId))
    .get()!.cents;
  const descriptions = lines.map((l) => l.description.trim()).filter(Boolean);
  return {
    expenseId,
    expenseNumber: e.number,
    supplierName: e.supplierName,
    name: descriptions.join(", ") || e.description.trim() || e.supplierName,
    acquisitionDate: e.issueDate,
    inServiceDate: e.issueDate,
    costCents: Math.max(0, totalCostCents - linkedCostCents),
    totalCostCents,
    businessShareBp: Math.min(FULL_BUSINESS_SHARE_BP, Math.max(0, businessShareBp)),
    linkedCostCents,
  };
}

// ── AfA for reports ─────────────────────────────────────────────────────────────

export interface AfaEntry {
  id: number;
  number: number;
  name: string;
  /** AfA and disposal write-off on the full cost */
  afaCents: number;
  disposalCents: number;
  disposalDate: string | null;
  disposalKind: DisposalKind | null;
  businessShareBp: number;
  /** Betriebsausgabe: round(afaCents × s); disposalCents in full or 0 (businessDisposalOf) */
  businessAfaCents: number;
  businessDisposalCents: number;
  /** business part of afaCents + disposalCents per month (monthlyAfaOf) */
  months: number[];
}

/** Assets with AfA or a disposal write-off in `year`. */
export function afaEntries(db: DbOrTx, year: number): AfaEntry[] {
  const out: AfaEntry[] = [];
  for (const a of db.select().from(fixedAssets).orderBy(asc(fixedAssets.number)).all()) {
    const { afaCents, disposalCents } = afaForYear(assetInput(a), year);
    if (afaCents || disposalCents)
      out.push({
        id: a.id,
        number: a.number,
        name: a.name,
        afaCents,
        disposalCents,
        disposalDate: a.disposalDate,
        disposalKind: a.disposalKind,
        businessShareBp: a.businessShareBp,
        businessAfaCents: businessShareOf(afaCents, a.businessShareBp),
        businessDisposalCents: businessDisposalOf(disposalCents, a.businessShareBp),
        months: monthlyAfaOf(assetInput(a), year, a.businessShareBp),
      });
  }
  return out;
}

/**
 * Business AfA (Betriebsausgabe) of `year` per month (index 0 = January), summed over the assets: each half-year's AfA spread over its
 * months (an asset put into service in H2 starts in July, like the Anlagen half-year chart), the disposal
 * write-off in the month of disposal.
 */
export function monthlyAfa(entries: readonly AfaEntry[]): number[] {
  const out = Array<number>(12).fill(0);
  for (const e of entries) e.months.forEach((c, m) => (out[m]! += c));
  return out;
}

export interface UnlinkedAssetExpense {
  id: number;
  number: string | null;
  supplierName: string;
  netCents: number;
}

/** An expense whose cost is deducted at once and again through the AfA of its assets. */
export interface DeductedTwice {
  id: number;
  number: string;
  assets: { id: number; number: string; name: string }[];
  /** "part" is a guess from the amounts (deductedTwice in shared/expenses.ts) */
  kind: "all" | "part";
  /** German, with both ways out */
  warning: string;
}

/** Expenses that also deduct what their assets already do (deductedTwice in shared/expenses.ts); all years. */
export function expensesDeductedTwice(db: DbOrTx, status: TaxStatusTimeline = loadTaxStatus(db)): DeductedTwice[] {
  const all = assetLinks(db);
  if (!all.length) return [];
  const ids = [...new Set(all.map((a) => a.expenseId))];
  const lines = db.select().from(expenseLines).where(inArray(expenseLines.expenseId, ids)).all();
  return db
    .select()
    .from(expenses)
    .where(inArray(expenses.id, ids))
    .orderBy(asc(expenses.issueDate), asc(expenses.id))
    .all()
    .flatMap((e) => {
      const links = all.filter((a) => a.expenseId === e.id);
      const kind = deductedTwice(lines.filter((l) => l.expenseId === e.id), e.vatTreatment as VatTreatment, status.smallBusinessAt(e.issueDate), links);
      if (!kind) return [];
      const number = e.number || e.supplierName || "Ausgabe";
      const assets = links.map((a) => ({ id: a.id, number: formatAssetNumber(a.number), name: a.name }));
      return [{ id: e.id, number, assets, kind, warning: `${number}: ${deductedTwiceText(kind, assets.map((a) => `${a.number} ${a.name}`))}` }];
    });
}

/** What to do with a supplier's credit booked as "anlagen": it lowers the cost of the asset, it isn't a new one. */
export const assetCreditText = (netCents: number) =>
  `Gutschrift über ${formatCents(-netCents)} netto zu einem Anlagegut: Kürze die Anschaffungskosten der Anlage um diesen Betrag. Von selbst ändert sich die Abschreibung nicht.`;

/** Expenses issued in [from, to] with "anlagen" lines but no linked asset (their AfA is missing). */
export function expensesWithoutAsset(db: DbOrTx, from: string, to: string): UnlinkedAssetExpense[] {
  return db
    .select({
      id: expenses.id,
      number: expenses.number,
      supplierName: expenses.supplierName,
      netCents: sql<number>`sum(${expenseLines.netCents})`,
    })
    .from(expenses)
    .innerJoin(expenseLines, and(eq(expenseLines.expenseId, expenses.id), eq(expenseLines.category, ASSET_CATEGORY)))
    .where(
      and(
        sql`${expenses.issueDate} >= ${from} and ${expenses.issueDate} <= ${to}`,
        sql`not exists (select 1 from fixed_assets fa where fa.expense_id = ${expenses.id})`,
      ),
    )
    .groupBy(expenses.id)
    .orderBy(asc(expenses.issueDate), asc(expenses.id))
    .all();
}

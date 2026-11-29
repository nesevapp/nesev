import { and, asc, eq, max, ne, sql } from "drizzle-orm";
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
  businessShareOf,
  formatAssetNumber,
  GWG_LIMIT_CENTS,
  halfYearAfa,
  isFirstHalf,
  monthlyAfaOf,
} from "../../shared/assets";
import { formatDate, todayIso } from "../../shared/dates";
import { acquisitionCostCents, FULL_BUSINESS_SHARE_BP, type VatTreatment } from "../../shared/expenses";
import type { AssetCreate, AssetDisposal, AssetUpdate } from "../../shared/schemas/asset";
import type { DbOrTx } from "../db/client";
import { expenseLines, expenses, type FixedAsset, fixedAssets } from "../db/schema";
import { csvAmount, csvRate, toCsv } from "./export";
import { taxStatusAt } from "./tax-status";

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
  };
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

export function createAsset(db: DbOrTx, data: AssetCreate): AssetDetail {
  const id = db.transaction((tx) => {
    const { number, ...rest } = data;
    if (number !== undefined) assertNumberFree(tx, number);
    assertExpense(tx, rest.expenseId);
    assertDates(rest);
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
    if (Object.keys(data).length) tx.update(fixedAssets).set({ ...data }).where(eq(fixedAssets.id, id)).run();
  });
  return getAssetDetail(db, id);
}

export function deleteAsset(db: DbOrTx, id: number): void {
  requireAsset(db, id);
  db.delete(fixedAssets).where(eq(fixedAssets.id, id)).run();
}

/** Sold or scrapped: the remaining book value is written off in the disposal year. */
export function disposeAsset(db: DbOrTx, id: number, data: AssetDisposal): AssetDetail {
  const current = requireAsset(db, id);
  assertDates({ ...current, disposalDate: data.disposalDate });
  db.update(fixedAssets).set({ ...data }).where(eq(fixedAssets.id, id)).run();
  return getAssetDetail(db, id);
}

export function undoDisposal(db: DbOrTx, id: number): AssetDetail {
  requireAsset(db, id);
  db.update(fixedAssets)
    .set({ disposalDate: null, disposalProceedsCents: null })
    .where(eq(fixedAssets.id, id))
    .run();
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

export function assetsCsv(r: AssetRegister): string {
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
    a.disposedThisYear && a.disposalProceedsCents != null ? csvAmount(a.disposalProceedsCents) : "",
    a.expense?.number ?? "",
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
    csvAmount(t.proceedsCents),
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
      "Erlös",
      "Ausgabe",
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
}

/** Assets bought with an expense (for the hints in the expense editor and list). */
export function assetLinks(db: DbOrTx): AssetLink[] {
  return db
    .select({ id: fixedAssets.id, number: fixedAssets.number, name: fixedAssets.name, expenseId: fixedAssets.expenseId, costCents: fixedAssets.costCents })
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
  businessShareBp: number;
  /** Betriebsausgabe: round(afaCents × s), round(disposalCents × s) */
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
        businessShareBp: a.businessShareBp,
        businessAfaCents: businessShareOf(afaCents, a.businessShareBp),
        businessDisposalCents: businessShareOf(disposalCents, a.businessShareBp),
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

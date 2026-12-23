import { and, asc, eq, isNotNull, isNull, lt, min, ne, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { ifbAmount, ifbRate, recapturedIn } from "../../shared/allowances";
import { todayIso } from "../../shared/dates";
import { formatAssetNumber } from "../../shared/assets";
import { mergeAnswers, type ProfitMethod, type TaxYearAnswers, taxYearDataSchema, type TaxYearPatch } from "../../shared/schemas/tax-year";
import { taxParams, unsupportedYearMessage } from "../../shared/tax-params";
import { compareInputVat, computeYearEnd as compute, type InputVatComparison, type YearEndAsset, type YearEndContext, type YearEndResult } from "../../shared/year-end";
import { filedAllowance, parseFigures, type YearFigures, yearFigures } from "../../shared/tax-filings";
import type { DbOrTx } from "../db/client";
import { documents, expenses, type FixedAsset, fixedAssets, taxFilings, taxYears } from "../db/schema";
import { smallBusinessNetTurnover } from "./small-business";
import { computeEar, type EarReport, inputVatOfYear } from "./tax";
import { computeU1 } from "./u1";

// Year-end answers (tax_years) and the calculation built on them. The rules are in src/shared/year-end.ts; this file
// loads what they need. Writing answers can change a filed year: callers go through guardFilings (routes/tax-years.ts;
// not imported here, because the lock itself computes these figures).

export function getAnswers(db: DbOrTx, year: number): TaxYearAnswers {
  const row = db.select().from(taxYears).where(eq(taxYears.year, year)).get();
  return row ? taxYearDataSchema.parse(row.data) : {};
}

/** Applies a patch (null = back to unanswered) and returns the answers. Run it inside guardFilings. */
export function patchAnswers(db: DbOrTx, year: number, patch: TaxYearPatch): TaxYearAnswers {
  if (!taxParams(year)) throw new HTTPException(422, { message: unsupportedYearMessage(year) });
  return db.transaction((tx) => {
    const next = mergeAnswers({ ...getAnswers(tx, year), version: 1 as const }, patch);
    if (next.businessFrom && Number(next.businessFrom.slice(0, 4)) !== year) throw new HTTPException(422, { message: `Der Beginn muss im Jahr ${year} liegen.` });
    if (next.businessTo && Number(next.businessTo.slice(0, 4)) !== year) throw new HTTPException(422, { message: `Das Ende muss im Jahr ${year} liegen.` });
    if (next.businessFrom && next.businessTo && next.businessTo < next.businessFrom) throw new HTTPException(422, { message: "Das Ende liegt vor dem Beginn." });
    tx.insert(taxYears).values({ year, data: next }).onConflictDoUpdate({ target: taxYears.year, set: { data: next, updatedAt: new Date().toISOString() } }).run();
    return next;
  });
}

const toAsset = (a: FixedAsset): YearEndAsset => ({
  id: a.id,
  number: formatAssetNumber(a.number),
  name: a.name,
  acquisitionDate: a.acquisitionDate,
  costCents: a.costCents,
  usefulLifeYears: a.usefulLifeYears,
  isUsed: a.isUsed,
  businessShareBp: a.businessShareBp,
  allowance: a.allowance,
  disposalDate: a.disposalDate,
  disposalKind: a.disposalKind,
});

const inYear = (column: typeof fixedAssets.acquisitionDate | typeof fixedAssets.disposalDate, year: number) => sql`substr(${column}, 1, 4) = ${String(year)}`;

/** Acquired in the year, or disposed of in it with an allowance. */
function relevantAssets(db: DbOrTx, year: number): YearEndAsset[] {
  return db
    .select()
    .from(fixedAssets)
    .where(or(inYear(fixedAssets.acquisitionDate, year), and(isNotNull(fixedAssets.disposalDate), inYear(fixedAssets.disposalDate, year), ne(fixedAssets.allowance, "none"))))
    .orderBy(asc(fixedAssets.number))
    .all()
    .map(toAsset);
}

const hasRevenue = (ear: EarReport) => ear.income.some((i) => i.e1aKz === "9040" && i.sources.length > 0);

/** The allowance frozen in the active filing of the asset's year of acquisition; null = not filed, or it doesn't say. */
function filedAmount(db: DbOrTx, a: { id: number; acquisitionDate: string }): number | null {
  const filed = db
    .select({ figures: taxFilings.figures })
    .from(taxFilings)
    .where(and(eq(taxFilings.kind, "year"), eq(taxFilings.periodKey, a.acquisitionDate.slice(0, 4)), isNull(taxFilings.reopenedAt)))
    .get();
  return filed ? filedAllowance(parseFigures("year", filed.figures), a.id) : null;
}

/** The allowance of an asset in its year of acquisition. */
export interface ClaimedAllowance {
  cents: number;
  /** computed while that year isn't finished: questions are still open, or it is still running */
  preliminary: boolean;
}

type YearLoader = (year: number) => { result: YearEndResult; revenue: boolean };

/** Year-end result per year, computed once: several assets are usually from the same year. */
function yearLoader(db: DbOrTx): YearLoader {
  const years = new Map<number, ReturnType<YearLoader>>();
  return (year) => {
    if (!years.has(year)) {
      const ear = computeEar(db, year);
      years.set(year, { result: computeYearEnd(db, year, { ear, figuresOnly: true }), revenue: hasRevenue(ear) });
    }
    return years.get(year)!;
  };
}

/**
 * The one rule for what an asset's allowance is (recapture, Anlagenverzeichnis, asset page): as filed, else computed.
 * Null = unknown. The GFB depends on the profit of its year, so it is only computed for a year with revenue in nesev:
 * a year done by a Steuerberater, with only the asset recorded here, would otherwise give 0. The IFB only depends on
 * cost and date, so it is known for years without parameters too.
 */
function allowanceOf(db: DbOrTx, a: YearEndAsset, load: YearLoader): ClaimedAllowance | null {
  const filed = filedAmount(db, a);
  if (filed !== null) return { cents: filed, preliminary: false };
  const year = Number(a.acquisitionDate.slice(0, 4));
  if (!taxParams(year)) {
    const rate = a.allowance === "gfb" ? null : ifbRate(a.acquisitionDate, a.allowance === "ifb_eco");
    return rate ? { cents: ifbAmount(a.costCents, rate.rateBp), preliminary: false } : null;
  }
  const { result, revenue } = load(year);
  if (!result.supported || (a.allowance === "gfb" && !revenue)) return null;
  return { cents: result.result.assetAllowances.find((x) => x.assetId === a.id)?.amountCents ?? 0, preliminary: !result.complete };
}

function loadContext(db: DbOrTx, year: number): YearEndContext {
  const previous = computeEar(db, year - 1).income.find((i) => i.e1aKz === "9040");
  const oldest = [
    db.select({ d: min(documents.issueDate) }).from(documents).where(and(ne(documents.type, "offer"), ne(documents.status, "draft"))).get()?.d,
    db.select({ d: min(expenses.issueDate) }).from(expenses).get()?.d,
  ].filter((d) => d != null);
  return {
    dataFrom: oldest.sort()[0] ?? null,
    previousTurnoverCents: previous?.sources.length ? previous.amountCents : null,
    smallBusinessTurnover: { currentCents: smallBusinessNetTurnover(db, year), previousCents: smallBusinessNetTurnover(db, year - 1) },
    earlierMethods: db
      .select()
      .from(taxYears)
      .where(lt(taxYears.year, year))
      .orderBy(asc(taxYears.year))
      .all()
      .flatMap((r) => {
        const method: ProfitMethod | undefined = taxYearDataSchema.parse(r.data).profitMethod;
        return method ? [{ year: r.year, method }] : [];
      }),
  };
}

/**
 * The year-end result. `ear`: the year's EAR if the caller already has it. `figuresOnly` skips what only decides
 * whether a flat rate may be used (it doesn't change an amount): for the lock and for earlier years.
 */
export function computeYearEnd(db: DbOrTx, year: number, options: { ear?: EarReport; figuresOnly?: boolean } = {}): YearEndResult {
  if (!taxParams(year)) return { supported: false, year, reason: unsupportedYearMessage(year) };
  const assets = relevantAssets(db, year);
  // recursion only ever goes to earlier years: a disposal is taxed again only for assets acquired before `year`
  const load = yearLoader(db);
  const claimedEarlier = (a: YearEndAsset): number | null => {
    const claimed = allowanceOf(db, a, load);
    // the GFB depends on that year's profit: a preliminary one is not known, so the user is asked
    return !claimed || (a.allowance === "gfb" && claimed.preliminary) ? null : claimed.cents;
  };
  return compute({
    ear: options.ear ?? computeEar(db, year),
    answers: getAnswers(db, year),
    assets,
    claimedEarlier: new Map(assets.filter((a) => recapturedIn(a, year)).map((a) => [a.id, claimedEarlier(a)])),
    context: options.figuresOnly ? null : loadContext(db, year),
  });
}

/** Everything the page „Jahresabschluss“ shows, from one read. */
export interface TaxYearView {
  year: number;
  answers: TaxYearAnswers;
  report: YearEndResult;
  ear: Pick<EarReport, "profitCents" | "warnings" | "incompleteSales">;
  /** null: Kleinunternehmer all year, or a year without parameters */
  inputVat: InputVatComparison | null;
  /** what „Als abgegeben markieren“ freezes: exactly the figures behind this response */
  figures: YearFigures;
}

export function taxYearView(db: DbOrTx, year: number): TaxYearView {
  return db.transaction((tx) => {
    const ear = computeEar(tx, year);
    const answers = getAnswers(tx, year);
    const report = computeYearEnd(tx, year, { ear });
    const p = taxParams(year);
    const subcontractors = ear.groups.flatMap((g) => g.categories).find((c) => c.key === "fremdleistungen")?.amountCents ?? 0;
    const direct = subcontractors > 0 ? Math.min(1, (answers.directSubcontractorCents ?? 0) / subcontractors) : 0;
    const vat = p && inputVatOfYear(tx, year, direct);
    return {
      year,
      answers,
      report,
      ear: { profitCents: ear.profitCents, warnings: ear.warnings, incompleteSales: ear.incompleteSales },
      inputVat: p && vat ? compareInputVat(p, vat) : null,
      figures: yearFigures(ear, report, answers, computeU1(tx, year)),
    };
  });
}

/**
 * Allowance claimed per asset id, for the Anlagenverzeichnis (§ 11 Abs 6, § 10 Abs 7 EStG) and the asset page.
 * Missing = unknown, e.g. a GFB of a year without revenue in nesev. In a running year everything is preliminary.
 */
export function registerAllowances(db: DbOrTx, assets: readonly FixedAsset[], today = todayIso()): Map<number, ClaimedAllowance> {
  const load = yearLoader(db);
  const out = new Map<number, ClaimedAllowance>();
  for (const a of assets) {
    const claimed = a.allowance === "none" ? null : allowanceOf(db, toAsset(a), load);
    if (claimed) out.set(a.id, { ...claimed, preliminary: claimed.preliminary || (today.slice(0, 4) <= a.acquisitionDate.slice(0, 4) && filedAmount(db, a) === null) });
  }
  return out;
}

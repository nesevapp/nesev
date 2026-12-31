import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { mergeAnswers, type TaxYearAnswers, taxYearDataSchema, type TaxYearPatch } from "../../shared/schemas/tax-year";
import { taxParams, unsupportedYearMessage } from "../../shared/tax-params";
import type { DbOrTx } from "../db/client";
import { taxYears } from "../db/schema";

// Year-end answers (tax_years). Writing them can change a filed year: callers go through guardFilings
// (routes/tax-years.ts, and routes/assets.ts for a disposal; not imported here, because the lock reads the answers).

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

/**
 * Removes the answers about why an asset went (höhere Gewalt or not): a later disposal is asked about again. Part of the
 * caller's guarded write, so in a filed year it is refused or rolled back together with it.
 */
export function forgetDisposalCause(db: DbOrTx, assetId: number): void {
  for (const row of db.select().from(taxYears).all()) {
    const data = taxYearDataSchema.parse(row.data);
    const without = (ids: number[] | undefined) => {
      if (!ids?.includes(assetId)) return undefined;
      const rest = ids.filter((x) => x !== assetId);
      return rest.length ? rest : null;
    };
    const patch = { forceMajeureAssetIds: without(data.forceMajeureAssetIds), ordinaryDisposalAssetIds: without(data.ordinaryDisposalAssetIds) };
    if (Object.values(patch).every((v) => v === undefined)) continue;
    db.update(taxYears).set({ data: mergeAnswers(data, patch), updatedAt: new Date().toISOString() }).where(eq(taxYears.year, row.year)).run();
  }
}

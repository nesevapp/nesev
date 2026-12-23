import { Hono } from "hono";
import { z } from "zod";
import { todayIso } from "../../shared/dates";
import { taxFilingCreateSchema, taxFilingEffectsQuerySchema, taxFilingReopenSchema, taxFilingStatusQuerySchema } from "../../shared/schemas/tax-filing";
import { db } from "../db";
import { validate } from "../lib/validate";
import { createTaxFiling, filingEffects, listTaxFilings, reopenTaxFiling, taxFilingStatus } from "../services/tax-filings";

// Filed UVA / ZM / annual returns („Als abgegeben markieren“, „Korrigieren“). Filings are never deleted: there is no
// DELETE on purpose.

const idParam = validate("param", z.object({ id: z.coerce.number().int().positive() }));
const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });

const app = new Hono()
  /** All filings of a year (default: this year), oldest first. */
  .get("/", validate("query", yearQuery), (c) => c.json(listTaxFilings(db, c.req.valid("query").year ?? Number(todayIso().slice(0, 4)))))
  /** One period: state, history and reported vs. current figures. */
  .get("/status", validate("query", taxFilingStatusQuerySchema), (c) => {
    const { kind, period } = c.req.valid("query");
    return c.json({ ...taxFilingStatus(db, kind, period), today: todayIso() });
  })
  /** Dry run: other filed reports that would change if this period were filed now, or reopened if it is filed. */
  .get("/effects", validate("query", taxFilingEffectsQuerySchema), (c) => {
    const { kind, period, euIn021 } = c.req.valid("query");
    return c.json(filingEffects(db, { kind, period, euServicesIn021: euIn021 === "1" }));
  })
  /** Freezes the current figures and locks the period (409: not over yet, already filed or overlapping). */
  .post("/", validate("json", taxFilingCreateSchema), (c) => c.json(createTaxFiling(db, c.req.valid("json")), 201))
  .post("/:id/reopen", idParam, validate("json", taxFilingReopenSchema), (c) =>
    c.json(reopenTaxFiling(db, c.req.valid("param").id, c.req.valid("json").reason)),
  );

export default app;

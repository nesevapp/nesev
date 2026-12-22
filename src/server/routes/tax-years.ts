import { Hono } from "hono";
import { z } from "zod";
import { taxYearPatchSchema } from "../../shared/schemas/tax-year";
import { db } from "../db";
import { validate } from "../lib/validate";
import { guardFilings } from "../services/tax-filings";
import { patchAnswers, taxYearView } from "../services/tax-years";

// Jahresabschluss: the answers of a year and the result computed from them. PUT is a patch (omitted = unchanged, null =
// not answered) and is guarded: answers can change a filed year.

const yearParam = validate("param", z.object({ year: z.coerce.number().int().min(2000).max(2100) }));

const app = new Hono()
  .get("/:year", yearParam, (c) => c.json(taxYearView(db, c.req.valid("param").year)))
  .put("/:year", yearParam, validate("json", taxYearPatchSchema), (c) => {
    const { year } = c.req.valid("param");
    guardFilings(db, (tx) => patchAnswers(tx, year, c.req.valid("json")));
    return c.json(taxYearView(db, year));
  });

export default app;

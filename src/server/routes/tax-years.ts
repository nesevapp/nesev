import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { taxYearPatchSchema } from "../../shared/schemas/tax-year";
import { db } from "../db";
import { validate } from "../lib/validate";
import { listLocalBackups } from "../services/backup";
import { computeE1a, e1aCsv, e1aFileName } from "../services/e1a";
import { guardFilings } from "../services/tax-filings";
import { taxYearView } from "../services/tax-years";
import { patchAnswers } from "../services/tax-answers";
import { yearChecklist } from "../services/year-checklist";

// Jahresabschluss: the answers of a year and the result computed from them. PUT is a patch (omitted = unchanged, null =
// not answered) and is guarded: answers can change a filed year.

const yearParam = validate("param", z.object({ year: z.coerce.number().int().min(2000).max(2100) }));

const app = new Hono()
  .get("/:year", yearParam, (c) => c.json(taxYearView(db, c.req.valid("param").year)))
  /** Beilage E 1a in form order, with sources and checks */
  .get("/:year/e1a", yearParam, (c) => c.json(computeE1a(db, c.req.valid("param").year)))
  .get("/:year/e1a.csv", yearParam, (c) => {
    const { year } = c.req.valid("param");
    const r = computeE1a(db, year);
    if (!r.supported) throw new HTTPException(422, { message: r.reason });
    return new Response(e1aCsv(r), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${e1aFileName(year)}"`, "Cache-Control": "no-store" },
    });
  })
  /** „Bereit für den Jahresabschluss?“ */
  .get("/:year/checklist", yearParam, (c) => c.json(yearChecklist(db, c.req.valid("param").year, { lastBackup: listLocalBackups()[0]?.date ?? null })))
  .put("/:year", yearParam, validate("json", taxYearPatchSchema), (c) => {
    const { year } = c.req.valid("param");
    guardFilings(db, (tx) => patchAnswers(tx, year, c.req.valid("json")));
    return c.json(taxYearView(db, year));
  });

export default app;

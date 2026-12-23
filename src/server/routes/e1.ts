import { Hono } from "hono";
import { z } from "zod";
import { todayIso } from "../../shared/dates";
import { db } from "../db";
import { validate } from "../lib/validate";
import { computeE1, e1FileName, e1FileWarnings, e1Xml, e1XmlErrors } from "../services/e1";
import { getSettings } from "../services/settings";
import { parseSteuernummer } from "../services/tax-xml";

// Einkommensteuererklärung (E 1) of a calendar year. Mounted next to routes/tax-years.ts at /api/tax-years. Read only:
// the answers are saved with PUT /api/tax-years/:year.

const yearParam = validate("param", z.object({ year: z.coerce.number().int().min(2000).max(2100) }));

function file(year: number) {
  const r = computeE1(db, year, todayIso());
  const fastnr = parseSteuernummer(getSettings(db).taxNumber);
  return { r, fastnr, errors: r.supported ? e1XmlErrors(r, fastnr, todayIso()) : [r.reason], fileName: e1FileName(year) };
}

const app = new Hono()
  .get("/:year/e1", yearParam, (c) => c.json(computeE1(db, c.req.valid("param").year, todayIso())))
  /** Can the FinanzOnline file be created? `errors` explain why not (German). */
  .get("/:year/e1/finanzonline", yearParam, (c) => {
    const f = file(c.req.valid("param").year);
    return c.json({ errors: f.errors, fileName: f.fileName, fastnr: f.fastnr.ok ? f.fastnr.fastnr : null, warnings: e1FileWarnings(f.r) });
  })
  .get("/:year/e1.xml", yearParam, (c) => {
    const f = file(c.req.valid("param").year);
    if (f.errors.length || !f.fastnr.ok || !f.r.supported) return c.json({ error: f.errors.join(" ") }, 422);
    // the address has umlauts: the bytes must match the declared iso-8859-1
    return new Response(Buffer.from(e1Xml(f.r, { fastnr: f.fastnr.fastnr, now: new Date() }), "latin1"), {
      headers: { "Content-Type": "application/xml", "Content-Disposition": `attachment; filename="${f.fileName}"`, "Cache-Control": "no-store" },
    });
  });

export default app;

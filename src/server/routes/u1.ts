import { Hono } from "hono";
import { z } from "zod";
import { todayIso } from "../../shared/dates";
import { db } from "../db";
import { validate } from "../lib/validate";
import { getSettings } from "../services/settings";
import { parseSteuernummer } from "../services/tax-xml";
import { computeU1, u1Csv, u1FileNames, u1View, u1Xml, u1XmlErrors } from "../services/u1";

// Umsatzsteuererklärung (U 1) of a calendar year. Mounted next to routes/tax-years.ts at /api/tax-years. Read only.

const yearParam = validate("param", z.object({ year: z.coerce.number().int().min(2000).max(2100) }));

function file(year: number) {
  const r = computeU1(db, year);
  const fastnr = parseSteuernummer(getSettings(db).taxNumber);
  return { r, fastnr, errors: u1XmlErrors(r, fastnr, todayIso()), fileName: u1FileNames.xml(year) };
}

const attachment = (body: string, type: string, fileName: string) =>
  new Response(body, { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${fileName}"`, "Cache-Control": "no-store" } });

const app = new Hono()
  .get("/:year/u1", yearParam, (c) => c.json(u1View(db, c.req.valid("param").year, todayIso())))
  .get("/:year/u1.csv", yearParam, (c) => {
    const { year } = c.req.valid("param");
    return attachment(u1Csv(u1View(db, year, todayIso())), "text/csv; charset=utf-8", u1FileNames.csv(year));
  })
  /** Can the FinanzOnline file be created? `errors` explain why not (German). */
  .get("/:year/u1/finanzonline", yearParam, (c) => {
    const f = file(c.req.valid("param").year);
    return c.json({ errors: f.errors, fileName: f.fileName, fastnr: f.fastnr.ok ? f.fastnr.fastnr : null, warnings: [...(f.r.required ? [] : [f.r.reason]), ...f.r.warnings] });
  })
  .get("/:year/u1.xml", yearParam, (c) => {
    const f = file(c.req.valid("param").year);
    if (f.errors.length || !f.fastnr.ok) return c.json({ error: f.errors.join(" ") }, 422);
    // ASCII only, so the declared iso-8859-1 always holds
    return attachment(u1Xml(f.r, { fastnr: f.fastnr.fastnr, now: new Date() }), "application/xml", f.fileName);
  });

export default app;

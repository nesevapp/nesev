import { Hono } from "hono";
import { z } from "zod";
import { todayIso } from "../../shared/dates";
import { assetCreateSchema, assetDisposalSchema, assetListQuerySchema, assetUpdateSchema } from "../../shared/schemas/asset";
import { db } from "../db";
import { validate } from "../lib/validate";
import {
  assetFileNames,
  assetLinks,
  assetPrefillFromExpense,
  assetRegister,
  assetsCsv,
  createAsset,
  deleteAsset,
  disposeAsset,
  getAssetDetail,
  nextAssetNumber,
  requireAsset,
  undoDisposal,
  updateAsset,
} from "../services/assets";
import { guardFilings } from "../services/tax-filings";
import { registerAllowances } from "../services/tax-years";

// Anlagenverzeichnis / AfA. GET / is the register of a year (default: current year).
// Writes change the AfA of every year of the asset, so they are guarded (filed periods, services/tax-filings.ts).

const idParam = validate("param", z.object({ id: z.coerce.number().int().positive() }));
const currentYear = () => Number(todayIso().slice(0, 4));

const app = new Hono()
  .get("/", validate("query", assetListQuerySchema), (c) => c.json(assetRegister(db, c.req.valid("query").year ?? currentYear())))
  .get("/register.csv", validate("query", assetListQuerySchema), (c) => {
    const year = c.req.valid("query").year ?? currentYear();
    const register = assetRegister(db, year);
    return new Response(assetsCsv(register, registerAllowances(db, register.rows)), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${assetFileNames.register(year)}"`,
        "Cache-Control": "no-store",
      },
    });
  })
  /** Assets linked to an expense: hints in the expense editor and list. */
  .get("/links", (c) => c.json(assetLinks(db)))
  .get("/next-number", (c) => c.json({ number: nextAssetNumber(db) }))
  /** Prefill for creating an asset from an expense's "anlagen" lines. */
  .get("/from-expense/:id", idParam, (c) => c.json(assetPrefillFromExpense(db, c.req.valid("param").id)))
  .get("/:id", idParam, (c) => c.json(getAssetDetail(db, c.req.valid("param").id)))
  /** Allowance claimed for the asset in its year of acquisition; null = none, or not computable for that year. */
  .get("/:id/allowance", idParam, (c) => {
    const asset = requireAsset(db, c.req.valid("param").id);
    const claimed = registerAllowances(db, [asset]).get(asset.id);
    return c.json({ amountCents: claimed?.cents ?? null, preliminary: claimed?.preliminary ?? false });
  })
  .post("/", validate("json", assetCreateSchema), (c) => c.json(guardFilings(db, (tx) => createAsset(tx, c.req.valid("json"))), 201))
  .put("/:id", idParam, validate("json", assetUpdateSchema), (c) =>
    c.json(guardFilings(db, (tx) => updateAsset(tx, c.req.valid("param").id, c.req.valid("json")))),
  )
  .post("/:id/disposal", idParam, validate("json", assetDisposalSchema), (c) =>
    c.json(guardFilings(db, (tx) => disposeAsset(tx, c.req.valid("param").id, c.req.valid("json")))),
  )
  .delete("/:id/disposal", idParam, (c) => c.json(guardFilings(db, (tx) => undoDisposal(tx, c.req.valid("param").id))))
  .delete("/:id", idParam, (c) => {
    guardFilings(db, (tx) => deleteAsset(tx, c.req.valid("param").id));
    return c.json({ ok: true });
  });

export default app;

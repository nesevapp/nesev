import { join } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { importCommitSchema, importIdsSchema, importListQuerySchema } from "../../shared/schemas/document-import";
import { db } from "../db";
import { DATA_DIR } from "../lib/paths";
import { validate } from "../lib/validate";
import {
  cancelImport,
  commitImport,
  creditTargets,
  dismissImports,
  enqueueImports,
  getImport,
  getImportWorker,
  importInfo,
  importNumbering,
  listImports,
  stageUploadedFiles,
  undoImport,
} from "../services/document-import";

// Import of earlier invoices from PDF. Upload only stages the files; analyses run only after POST /analyze (explicit
// user action) in the in-process worker. The worker's startup recovery lives in server/main.ts (app.ts stays
// side-effect free).

const idParam = validate("param", z.object({ id: z.coerce.number().int().positive() }));

/** multipart field "files" (one or more) */
const filesForm = validate(
  "form",
  z.object({
    files: z
      .union([z.instanceof(File), z.array(z.instanceof(File))], { message: "Keine Datei hochgeladen" })
      .transform((f) => (Array.isArray(f) ? f : [f]))
      .pipe(z.array(z.instanceof(File)).min(1).max(50)),
  }),
);

const uploadLimit = bodyLimit({
  maxSize: 200 * 1024 * 1024,
  onError: (c) => c.json({ error: "Zu viele Daten auf einmal (max. 200 MB) – bitte in mehreren Schritten hochladen" }, 413),
});

const app = new Hono()
  .get("/", validate("query", importListQuerySchema), (c) => c.json(listImports(db, c.req.valid("query").status)))
  /** Finalized invoices a storno can be imported for, with what their credit notes already cover. */
  .get("/credit-targets", (c) => c.json(creditTargets(db)))
  /** Highest imported number per year, incl. stornos numbered in the invoice series (numbering hint). */
  .get("/numbering", (c) => c.json(importNumbering(db)))
  /** Imported document: its import and why it can't be undone (credit notes, reminders, bank allocations). */
  .get("/documents/:id", idParam, (c) => c.json(importInfo(db, c.req.valid("param").id)))
  /** „Import rückgängig machen“: deletes the imported invoice, the PDF goes back to the import list. */
  .post("/documents/:id/undo", idParam, async (c) => c.json(await undoImport(db, c.req.valid("param").id)))
  .get("/:id", idParam, (c) => c.json(getImport(db, c.req.valid("param").id)))
  /** The staged PDF (preview next to the review form). */
  .get("/:id/file", idParam, async (c) => {
    const row = getImport(db, c.req.valid("param").id);
    const file = row.storedPath ? Bun.file(join(DATA_DIR, row.storedPath)) : null;
    if (!file || !(await file.exists())) return c.json({ error: "Datei nicht mehr vorhanden" }, 404);
    return c.body(await file.arrayBuffer(), 200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${row.fileName.replace(/[^\w.-]+/g, "_")}"`,
      "Cache-Control": "no-store",
    });
  })
  /** Upload (multipart "files"): staged as "new", duplicates reported. Never analyses. */
  .post("/upload", uploadLimit, filesForm, async (c) => c.json(await stageUploadedFiles(db, c.req.valid("form").files), 201))
  /** Explicit analysis of staged items (queued, one at a time). */
  .post("/analyze", validate("json", importIdsSchema), (c) => {
    const result = enqueueImports(db, c.req.valid("json").ids);
    if (result.queued.length) getImportWorker(db).kick();
    return c.json(result);
  })
  .post("/:id/cancel", idParam, (c) => c.json(cancelImport(db, c.req.valid("param").id)))
  .post("/dismiss", validate("json", importIdsSchema), async (c) => c.json({ dismissed: await dismissImports(db, c.req.valid("json").ids) }))
  /** Creates the finalized invoice from the reviewed values (409: number taken; 422: gross differs unless confirmed). */
  .post("/:id/import", idParam, validate("json", importCommitSchema), async (c) =>
    c.json(await commitImport(db, c.req.valid("param").id, c.req.valid("json")), 201),
  );

export default app;

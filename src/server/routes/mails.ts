import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import { validate } from "../lib/validate";
import { acceptMailAsInvoice } from "../services/mails";
import { mailEmlResponse, mailHtmlResponse, viewMail } from "../services/mail-view";

// Stored mail copies (receipts/mails/*.eml). They never change; only the "Rechnung fehlt" mark can be taken off. Their content comes from strangers.

const idParam = validate("param", z.object({ id: z.coerce.number().int().positive() }));

const app = new Hono()
  .get("/:id", idParam, async (c) => c.json(await viewMail(db, c.req.valid("param").id)))
  /** The HTML version as a page of its own for a sandboxed iframe: no scripts, no requests, no links. */
  .get("/:id/html", idParam, async (c) => mailHtmlResponse(db, c.req.valid("param").id))
  /** The unchanged original as a download. */
  .get("/:id/eml", idParam, async (c) => mailEmlResponse(db, c.req.valid("param").id))
  /** "Mail reicht als Beleg": the mail is no longer marked as a mere confirmation. */
  .post("/:id/invoice-ok", idParam, (c) => {
    acceptMailAsInvoice(db, c.req.valid("param").id);
    return c.json({ ok: true });
  });

export default app;

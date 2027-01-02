import { Hono } from "hono";
import { z } from "zod";
import { mailInboxConfigSchema, mailInboxEnabledSchema, mailInboxTestSchema, mailReviewIdsSchema } from "../../shared/mail-inbox";
import { db } from "../db";
import { noIdleTimeout } from "../lib/no-idle-timeout";
import { validate } from "../lib/validate";
import { createExpenseFromReview } from "../services/mail-expense";
import { getMailInbox } from "../services/mail-inbox";

// Receipts by mail: account, fetching and the review list. The password goes in and never comes out. The service only
// runs in the nesev server; in the MCP process, which loads this app too, everything but the status answers 409.

const idParam = validate("param", z.object({ id: z.coerce.number().int().positive() }));

const app = new Hono()
  /** Account (without the password), last fetch, error and the review list. */
  .get("/", (c) => c.json(getMailInbox(db).status()))
  /** "Verbindung testen": logs in and lists the folders; stores nothing. */
  .post("/test", noIdleTimeout, validate("json", mailInboxTestSchema), async (c) =>
    c.json({ folders: await getMailInbox(db).testConnection(c.req.valid("json")) }),
  )
  .put("/", noIdleTimeout, validate("json", mailInboxConfigSchema), async (c) => c.json(await getMailInbox(db).saveConfig(c.req.valid("json"))))
  .post("/enabled", noIdleTimeout, validate("json", mailInboxEnabledSchema), async (c) =>
    c.json(await getMailInbox(db).setEnabled(c.req.valid("json").enabled)),
  )
  /** "Jetzt abrufen", also "Erneut versuchen" after an error: one attempt. */
  .post("/fetch", noIdleTimeout, async (c) => {
    const inbox = getMailInbox(db);
    const result = await inbox.fetchNow();
    return c.json({ result, status: inbox.status() });
  })
  /** "Zugang entfernen": account, password and review list; receipts and their mails stay. */
  .delete("/", noIdleTimeout, async (c) => c.json(await getMailInbox(db).remove()))
  .post("/reviews/done", validate("json", mailReviewIdsSchema), async (c) =>
    c.json({ done: await getMailInbox(db).reviewsDone(c.req.valid("json").ids) }),
  )
  .post("/reviews/retry", validate("json", mailReviewIdsSchema), (c) =>
    c.json({ retried: getMailInbox(db).reviewsRetry(c.req.valid("json").ids) }),
  )
  /** "Ausgabe aus Mail anlegen": an expense draft with the mail as its receipt; the review entry is done. */
  .post("/reviews/:id/expense", idParam, async (c) => c.json(await createExpenseFromReview(db, c.req.valid("param").id), 201));

export default app;

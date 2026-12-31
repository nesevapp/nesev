import { existsSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { DbOrTx } from "../db/client";
import { mailInboxMessages, mailLinks, mails } from "../db/schema";
import { DATA_DIR } from "../lib/paths";
import { createExpense, type ExpenseWithLines, requireExpense, supplierSuggestions } from "./expenses";
import { finishReviews, getMailInbox, viennaDay } from "./mail-inbox";

// "Ausgabe aus Mail anlegen": for mails that are the receipt themselves (nothing attached, the invoice is in the text).

const MAX_AGE_YEARS = 10;

/** "Muster GmbH <rechnung@muster.example>" → "Muster GmbH"; "" if there is only an address. */
function senderName(sender: string): string {
  const name = sender.replace(/\s*<[^<>]*>$/, "").trim();
  return /\S@\S/.test(name) ? "" : name;
}

/** A supplier with earlier expenses comes with UID, country and tax treatment, as when picked in the form. */
function supplierOf(db: DbOrTx, name: string) {
  if (!name) return {};
  const known = supplierSuggestions(db, name, 50).find((s) => s.name.trim().toLowerCase() === name.toLowerCase());
  if (!known) return { supplierName: name };
  return { supplierName: known.name, supplierUid: known.uid, supplierCountry: known.country, vatTreatment: known.vatTreatment };
}

/** Forwarded by hand: the sender is then whoever forwarded it, not the supplier. */
const isForwarded = (subject: string) => /^(fwd?|wg|wtr)\s*:/i.test(subject);

/** The mail's day in Vienna. The sender controls the date, and the expense number takes its year from it. */
function mailDay(sentAt: string | null, now: Date): string | undefined {
  const ms = Date.parse(sentAt ?? "");
  if (!Number.isFinite(ms)) return undefined;
  const oldest = new Date(now);
  oldest.setFullYear(oldest.getFullYear() - MAX_AGE_YEARS);
  const day = viennaDay.format(ms);
  return ms >= oldest.getTime() && day <= viennaDay.format(now) ? day : undefined;
}

/**
 * Turns an open review entry into an expense draft that has the mail copy as its receipt; the entry is done. All in one
 * transaction, so a second call or a fetch reading the mail again finds the entry either untouched or finished.
 */
export async function createExpenseFromReview(db: DbOrTx, reviewId: number, dataDir = DATA_DIR): Promise<ExpenseWithLines> {
  getMailInbox(db).assertStarted();
  return db.transaction((tx) => {
    const review = tx.select({ status: mailInboxMessages.status, receivedAt: mailInboxMessages.internalDate }).from(mailInboxMessages).where(eq(mailInboxMessages.id, reviewId)).get();
    if (!review) throw new HTTPException(404, { message: "Mail nicht in der Prüfliste gefunden" });
    if (review.status === "retry") throw new HTTPException(409, { message: "Die Mail wird gerade neu abgerufen. Bitte kurz warten." });
    if (review.status !== "review") throw new HTTPException(409, { message: "Die Mail ist bereits erledigt" });

    const mail = tx
      .select({ id: mails.id, storedPath: mails.storedPath, sender: mails.sender, subject: mails.subject, sentAt: mails.sentAt })
      .from(mailLinks)
      .innerJoin(mails, eq(mails.id, mailLinks.mailId))
      .where(eq(mailLinks.messageId, reviewId))
      .get();
    if (!mail) throw new HTTPException(422, { message: "Von dieser Mail gibt es keine Kopie, die als Beleg dienen könnte" });
    if (!existsSync(join(dataDir, mail.storedPath))) throw new HTTPException(422, { message: "Die Kopie der Mail fehlt im Datenordner" });

    const { id } = createExpense(tx, {
      ...supplierOf(tx, isForwarded(mail.subject) ? "" : senderName(mail.sender)),
      description: mail.subject,
      issueDate: mailDay(mail.sentAt, new Date()) ?? mailDay(review.receivedAt, new Date()),
    });
    // before finishReviews drops the review's link: the copy is never without one
    tx.insert(mailLinks).values({ mailId: mail.id, expenseId: id }).run();
    finishReviews(tx, [reviewId]);
    return requireExpense(tx, id);
  });
}

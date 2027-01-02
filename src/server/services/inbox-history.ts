import { desc, eq, inArray } from "drizzle-orm";
import type { MailRef } from "../../shared/mail-inbox";
import type { DbOrTx } from "../db/client";
import { expenses, mailInboxMessages, receiptInboxItems } from "../db/schema";
import { mailRefs } from "./mails";

// "Verlauf" of the Belege-Eingang: what became of receipts and of mails from the review list. Read from the rows that
// stay anyway (they keep duplicates out), so there is no log of its own.

export const HISTORY_LIMIT = 200;

export interface InboxHistoryEntry {
  /** unique over both kinds */
  key: string;
  kind: "file" | "mail";
  /** file name or subject; "" = mail without one */
  title: string;
  /** sender of a mail, "" if unknown */
  sender: string;
  /** a file: came from the inbox folder */
  fromFolder: boolean;
  /** "deleted": the expense made from it is gone */
  outcome: "expense" | "deleted" | "dismissed" | "done";
  expense: { id: number; number: string | null; supplierName: string } | null;
  /** ISO timestamp */
  finishedAt: string;
  /** stored copies that still exist: those of the expense */
  mails: MailRef[];
}

/** Newest first, at most `limit`; `more` = there are older ones. */
export function inboxHistory(db: DbOrTx, limit = HISTORY_LIMIT): { entries: InboxHistoryEntry[]; more: boolean } {
  const expense = { id: expenses.id, number: expenses.number, supplierName: expenses.supplierName };
  const files = db
    .select({ item: receiptInboxItems, expense })
    .from(receiptInboxItems)
    .leftJoin(expenses, eq(expenses.id, receiptInboxItems.expenseId))
    .where(inArray(receiptInboxItems.status, ["converted", "dismissed"]))
    .orderBy(desc(receiptInboxItems.updatedAt), desc(receiptInboxItems.id))
    .limit(limit + 1)
    .all();
  const messages = db
    .select({ message: mailInboxMessages, expense })
    .from(mailInboxMessages)
    .leftJoin(expenses, eq(expenses.id, mailInboxMessages.expenseId))
    .where(inArray(mailInboxMessages.status, ["converted", "reviewed"]))
    .orderBy(desc(mailInboxMessages.updatedAt), desc(mailInboxMessages.id))
    .limit(limit + 1)
    .all();

  const converted = (e: InboxHistoryEntry["expense"]): InboxHistoryEntry["outcome"] => (e ? "expense" : "deleted");
  const all: InboxHistoryEntry[] = [
    ...files.map(({ item, expense }) => ({
      key: `file-${item.id}`,
      kind: "file" as const,
      title: item.fileName,
      sender: "",
      fromFolder: !!item.sourcePath,
      outcome: item.status === "converted" ? converted(expense) : ("dismissed" as const),
      expense,
      finishedAt: item.updatedAt,
      mails: [],
    })),
    ...messages.map(({ message, expense }) => ({
      key: `mail-${message.id}`,
      kind: "mail" as const,
      title: message.subject,
      sender: message.sender,
      fromFolder: false,
      outcome: message.status === "converted" ? converted(expense) : ("done" as const),
      expense,
      finishedAt: message.updatedAt,
      mails: [],
    })),
  ].sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));

  const entries = all.slice(0, limit);
  const refs = mailRefs(db, { expenseIds: [...new Set(entries.flatMap((e) => (e.expense ? [e.expense.id] : [])))] });
  return { entries: entries.map((e) => ({ ...e, mails: (e.expense && refs.get(e.expense.id)) ?? [] })), more: all.length > limit };
}

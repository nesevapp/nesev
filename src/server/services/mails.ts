import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { and, asc, eq, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { addDays, todayIso } from "../../shared/dates";
import type { MailRef } from "../../shared/mail-inbox";
import type { DbOrTx } from "../db/client";
import { mailLinks, mails, receiptInboxItems } from "../db/schema";
import { DATA_DIR } from "../lib/paths";

// Unchanged copies of mails (.eml) as evidence for receipts: <data dir>/receipts/mails/<year>/<sha12>.eml plus a row in
// `mails`. mail_links says what a copy belongs to (inbox item, expense, open review entry); without a link it is removed.
//
// Between writeMailFile and linkMail nothing in the DB says that the file is needed, and a cleanup (here or in the MCP
// process) may just then delete the row and file of the same mail. So files are only deleted while holding the
// database's write lock, and linkMail, holding it too, puts the file back if it is gone.

const MAILS_REL_DIR = "receipts/mails";
const OLDEST_YEAR = 1990;

export interface StoredMailFile {
  /** relative to the data dir */
  storedPath: string;
  sha256: string;
  sizeBytes: number;
}

export interface MailMeta {
  messageId: string;
  sender: string;
  subject: string;
  sentAt: string | null;
  /** only a confirmation, the invoice is elsewhere */
  invoiceMissing?: boolean;
}

export type MailLinkTarget = { inboxItemId: number } | { expenseId: number } | { messageId: number };

/** What linkMail needs to put a file back. Keyed by the object writeMailFile returned, so it goes away with it. */
const written = new WeakMap<StoredMailFile, { bytes: Uint8Array; dataDir: string }>();

/** Temp file + rename: never a half-written copy. The dot keeps a leftover temp file out of backups. */
function writeAtomic(abs: string, bytes: Uint8Array): void {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${basename(abs)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, abs);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** far longer than any write takes */
const STALE_TEMP_MS = 24 * 60 * 60_000;
const TEMP_FILE = /^\..+\.eml\.[0-9a-f-]{36}\.tmp$/;

/**
 * Server start: temp files of writeAtomic left by a crash. Complete copies without a row stay: after going back to an
 * older database they may be the receipts of the newer one.
 */
export function removeStaleTempFiles(dataDir = DATA_DIR, now = Date.now()): void {
  const root = join(dataDir, MAILS_REL_DIR);
  try {
    for (const year of readdirSync(root, { withFileTypes: true })) {
      if (!year.isDirectory()) continue;
      for (const name of readdirSync(join(root, year.name))) {
        if (!TEMP_FILE.test(name)) continue;
        const abs = join(root, year.name, name);
        try {
          const file = lstatSync(abs);
          if (file.isFile() && now - file.mtimeMs > STALE_TEMP_MS) unlinkSync(abs);
        } catch {
          // gone or not ours to delete: go on with the others
        }
      }
    }
  } catch {
    // no mails yet, or not readable: they only take up space
  }
}

/** Year of the Date header, which the sender controls: a missing, ancient or future one counts as now. */
function mailYear(sentAt: string | null): string {
  const today = todayIso();
  const day = /^\d{4}-\d{2}-\d{2}/.exec(sentAt ?? "")?.[0];
  const plausible = day && Number(day.slice(0, 4)) >= OLDEST_YEAR && day <= addDays(today, 1);
  return (plausible ? day : today).slice(0, 4);
}

const pathInUse = (db: DbOrTx, storedPath: string) =>
  !!db.select({ id: mails.id }).from(mails).where(eq(mails.storedPath, storedPath)).get();

/**
 * Writes the copy (no DB row yet). The same mail again gives the same file. Pass the returned object itself to linkMail
 * (not a copy of it): it is what lets linkMail restore the file. Never linked after all: discardMailFile.
 */
export async function writeMailFile(db: DbOrTx, bytes: Uint8Array, sentAt: string | null, dataDir = DATA_DIR): Promise<StoredMailFile> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let storedPath = db.select({ p: mails.storedPath }).from(mails).where(eq(mails.sha256, sha256)).get()?.p;
  if (!storedPath) {
    const dir = `${MAILS_REL_DIR}/${mailYear(sentAt)}`;
    storedPath = `${dir}/${sha256.slice(0, 12)}.eml`;
    // another mail with the same first 12 digits: never overwrite it
    if (pathInUse(db, storedPath)) storedPath = `${dir}/${sha256}.eml`;
  }
  // also when the file is there already: that repairs a damaged one
  writeAtomic(join(dataDir, storedPath), bytes);
  const file: StoredMailFile = { storedPath, sha256, sizeBytes: bytes.byteLength };
  written.set(file, { bytes, dataDir });
  return file;
}

/** The caller gave up before linkMail (e.g. the configuration changed): deletes the file unless a mail uses it. */
export function discardMailFile(db: DbOrTx, file: StoredMailFile, dataDir = DATA_DIR): void {
  db.transaction((tx) => {
    if (!pathInUse(tx, file.storedPath)) deleteFile(join(dataDir, file.storedPath));
  });
}

/** false if the file is still there (e.g. no permission) */
function deleteFile(abs: string): boolean {
  try {
    unlinkSync(abs);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Runs under the write lock (see the header). `storedPath` is the row's path, maybe not the one of `file`. */
function ensureFile(tx: DbOrTx, file: StoredMailFile, storedPath: string): void {
  const source = written.get(file);
  if (!source) return;
  const abs = join(source.dataDir, storedPath);
  if (statSync(abs, { throwIfNoEntry: false })?.size !== file.sizeBytes) writeAtomic(abs, source.bytes);
  // a concurrent import of the same mail chose another year folder: keep only the row's file
  if (file.storedPath !== storedPath && !pathInUse(tx, file.storedPath)) deleteFile(join(source.dataDir, file.storedPath));
}

/**
 * Where a link really has to go: the user may have converted or dismissed the inbox item since it was added, and a link
 * to such an item would never be moved or dropped again. null = nothing to link.
 */
function currentTarget(tx: DbOrTx, target: MailLinkTarget): MailLinkTarget | null {
  if (!("inboxItemId" in target)) return target;
  const item = tx
    .select({ status: receiptInboxItems.status, expenseId: receiptInboxItems.expenseId })
    .from(receiptInboxItems)
    .where(eq(receiptInboxItems.id, target.inboxItemId))
    .get();
  if (item?.status === "dismissed") return null;
  if (item?.status === "converted") return item.expenseId === null ? null : { expenseId: item.expenseId };
  return target; // a missing item fails on the foreign key
}

/**
 * Synchronous, for use inside a transaction: the `mails` row (created or existing) and its links. Returns the mail id.
 * An inbox item converted meanwhile: the expense gets the link; a dismissed one gets none.
 */
export function linkMail(db: DbOrTx, file: StoredMailFile, meta: MailMeta, targets: MailLinkTarget[]): number {
  return db.transaction((tx) => {
    tx.insert(mails)
      .values({
        storedPath: file.storedPath,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        messageId: meta.messageId,
        sender: meta.sender,
        subject: meta.subject,
        sentAt: meta.sentAt,
      })
      .onConflictDoNothing({ target: mails.sha256 })
      .run();
    // stored while the mail couldn't be read yet
    if (meta.messageId || meta.sender || meta.subject || meta.sentAt) {
      tx.update(mails)
        .set({ messageId: meta.messageId, sender: meta.sender, subject: meta.subject, sentAt: meta.sentAt })
        .where(and(eq(mails.sha256, file.sha256), eq(mails.messageId, ""), eq(mails.sender, ""), eq(mails.subject, ""), isNull(mails.sentAt)))
        .run();
    }
    // never over what the user decided ("ok")
    if (meta.invoiceMissing) tx.update(mails).set({ invoiceState: "missing" }).where(and(eq(mails.sha256, file.sha256), eq(mails.invoiceState, ""))).run();
    const mail = tx.select({ id: mails.id, storedPath: mails.storedPath }).from(mails).where(eq(mails.sha256, file.sha256)).get()!;
    for (const target of targets) {
      const current = currentTarget(tx, target);
      if (current) tx.insert(mailLinks).values({ mailId: mail.id, ...current }).onConflictDoNothing().run();
    }
    ensureFile(tx, file, mail.storedPath);
    return mail.id;
  });
}

/** The mails of inbox items or expenses, by the id of the item/expense (none = no entry). */
export function mailRefs(db: DbOrTx, of: { inboxItemIds: number[] } | { expenseIds: number[] }): Map<number, MailRef[]> {
  const [column, ids] = "inboxItemIds" in of ? [mailLinks.inboxItemId, of.inboxItemIds] : [mailLinks.expenseId, of.expenseIds];
  const refs = new Map<number, MailRef[]>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = db
      .select({ owner: column, id: mails.id, sender: mails.sender, subject: mails.subject, sentAt: mails.sentAt, invoiceState: mails.invoiceState })
      .from(mailLinks)
      .innerJoin(mails, eq(mails.id, mailLinks.mailId))
      .where(inArray(column, ids.slice(i, i + 500)))
      .orderBy(asc(mails.id))
      .all();
    for (const { owner, invoiceState, ...ref } of rows) refs.set(owner!, [...(refs.get(owner!) ?? []), { ...ref, invoiceMissing: invoiceState === "missing" }]);
  }
  return refs;
}

/**
 * The expense's only receipt is a mail that merely confirms the payment. Raw SQL with aliases, see expenses.ts. Another
 * mail that is fine, or any file, settles it.
 */
export const invoiceMissingSql = sql<number>`("expenses"."attachment_path" is null and exists (select 1 from mail_links ml join mails m on m.id = ml.mail_id where ml.expense_id = "expenses"."id" and m.invoice_state = 'missing') and not exists (select 1 from mail_links ml join mails m on m.id = ml.mail_id where ml.expense_id = "expenses"."id" and m.invoice_state <> 'missing'))`;

/** "Mail reicht als Beleg" */
export function acceptMailAsInvoice(db: DbOrTx, id: number): void {
  const row = db.update(mails).set({ invoiceState: "ok" }).where(eq(mails.id, id)).returning({ id: mails.id }).get();
  if (!row) throw new HTTPException(404, { message: "Mail nicht gefunden" });
}

/** An inbox item became an expense: its mails now belong to the expense. */
export function moveMailLinksToExpense(tx: DbOrTx, inboxItemId: number, expenseId: number): void {
  // insert + delete instead of an update: the expense may already have a link to the same mail
  const rows = tx.delete(mailLinks).where(eq(mailLinks.inboxItemId, inboxItemId)).returning({ mailId: mailLinks.mailId }).all();
  for (const { mailId } of rows) tx.insert(mailLinks).values({ mailId, expenseId }).onConflictDoNothing().run();
}

/** Drops the links of dismissed inbox items / finished review entries (the copy goes with removeUnlinkedMails). */
export function unlinkMails(tx: DbOrTx, targets: MailLinkTarget[]): void {
  for (const t of targets) {
    const where =
      "inboxItemId" in t
        ? eq(mailLinks.inboxItemId, t.inboxItemId)
        : "expenseId" in t
          ? eq(mailLinks.expenseId, t.expenseId)
          : eq(mailLinks.messageId, t.messageId);
    tx.delete(mailLinks).where(where).run();
  }
}

/**
 * Deletes copies nothing refers to any more. Returns the count. Not inside a transaction that may still roll back: the
 * files would stay deleted. A file that can't be deleted keeps its row, so the next call tries again.
 */
export async function removeUnlinkedMails(db: DbOrTx, dataDir = DATA_DIR): Promise<number> {
  // Files are deleted before the commit on purpose: after it, another process could have stored the same mail again.
  return db.transaction((tx) => {
    const unlinked = tx
      .select({ id: mails.id, storedPath: mails.storedPath })
      .from(mails)
      .where(notExists(tx.select({ id: mailLinks.id }).from(mailLinks).where(eq(mailLinks.mailId, mails.id))))
      .all();
    let removed = 0;
    for (const mail of unlinked) {
      const shared = tx
        .select({ id: mails.id })
        .from(mails)
        .where(and(eq(mails.storedPath, mail.storedPath), ne(mails.id, mail.id)))
        .get();
      if (!shared && !deleteFile(join(dataDir, mail.storedPath))) continue;
      tx.delete(mails).where(eq(mails.id, mail.id)).run();
      removed++;
    }
    return removed;
  });
}

/** removeUnlinkedMails after something else was deleted or dismissed: that is done, so a failure here is only logged. */
export async function tidyUpMails(db: DbOrTx, dataDir = DATA_DIR): Promise<void> {
  try {
    await removeUnlinkedMails(db, dataDir);
  } catch (err) {
    console.warn("nesev: unused mail copies could not be removed, trying again next time", err);
  }
}

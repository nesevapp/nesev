import type { DbOrTx } from "../db/client";

// Unchanged copies of mails (.eml) as evidence for receipts: <data dir>/receipts/mails/<year>/<sha12>.eml plus a row in
// `mails`. mail_links says what a copy belongs to (inbox item, expense, open review entry); without a link it is removed.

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
}

export type MailLinkTarget = { inboxItemId: number } | { expenseId: number } | { messageId: number };

/** Writes the copy (no DB row yet). The same mail again gives the same file. */
export async function writeMailFile(_db: DbOrTx, _bytes: Uint8Array, _sentAt: string | null, _dataDir?: string): Promise<StoredMailFile> {
  throw new Error("not implemented");
}

/** Synchronous, for use inside a transaction: the `mails` row (created or existing) and its links. Returns the mail id. */
export function linkMail(_tx: DbOrTx, _file: StoredMailFile, _meta: MailMeta, _targets: MailLinkTarget[]): number {
  throw new Error("not implemented");
}

/** An inbox item became an expense: its mails now belong to the expense. */
export function moveMailLinksToExpense(_tx: DbOrTx, _inboxItemId: number, _expenseId: number): void {
  throw new Error("not implemented");
}

/** Drops the links of dismissed inbox items / finished review entries (the copy goes with removeUnlinkedMails). */
export function unlinkMails(_tx: DbOrTx, _targets: MailLinkTarget[]): void {
  throw new Error("not implemented");
}

/** Deletes copies nothing refers to any more. Returns the count. */
export async function removeUnlinkedMails(_db: DbOrTx, _dataDir?: string): Promise<number> {
  throw new Error("not implemented");
}

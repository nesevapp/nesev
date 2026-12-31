/** What stands as the receipt of an expense: the file, else the mail it came with, else nothing. */
export type ReceiptType = "file" | "mail" | "none";

export function receiptType(expense: { attachmentPath: string | null; hasMail: boolean }): ReceiptType {
  if (expense.attachmentPath) return "file";
  return expense.hasMail ? "mail" : "none";
}

/** Sort value of the "Beleg" column: none, mail, file. */
export const receiptRank = (expense: { attachmentPath: string | null; hasMail: boolean }) =>
  ({ none: 0, mail: 1, file: 2 })[receiptType(expense)];

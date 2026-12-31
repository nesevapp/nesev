// Taking a mail apart: receipts, what is left over, sender/subject. The only module that knows postal-mime.

export interface MailReceipt {
  /** cleaned file name; the extension matches the content (addInboxFile goes by the extension) */
  name: string;
  bytes: Uint8Array;
}

export interface ParsedMail {
  messageId: string;
  /** "Name <address>", cleaned and capped, "" if missing */
  sender: string;
  subject: string;
  /** ISO timestamp of the Date header, null if missing or invalid */
  sentAt: string | null;
  receipts: MailReceipt[];
  /** German reasons why the user should look at the mail (attachments not taken, incomplete mail); empty = nothing left over */
  leftovers: string[];
}

export async function parseMail(_source: Uint8Array): Promise<ParsedMail> {
  throw new Error("not implemented");
}

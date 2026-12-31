// Belege-Eingang per E-Mail: definitions shared by server and web (see docs/architecture.md).

/**
 * State of one mail in the watched folder:
 * - "retry": started or failed, tried again on the next fetch (at most MAIL_MAX_ATTEMPTS times)
 * - "skipped": received before the start date
 * - "done": all receipts taken
 * - "review": nothing taken or something left over, the user has to look at it
 * - "reviewed": ticked off by the user
 */
export type MailMessageStatus = "retry" | "skipped" | "done" | "review" | "reviewed";

export const MAIL_MAX_ATTEMPTS = 3;
export const MAIL_IMAP_PORT = 993;
/** by the size the server reports (approximate); larger mails go to the review list without a download */
export const MAIL_MAX_BYTES = 50 * 1024 * 1024;
export const MAIL_MAX_RECEIPTS = 20;
export const MAIL_PASSWORD_MAX_LENGTH = 200;

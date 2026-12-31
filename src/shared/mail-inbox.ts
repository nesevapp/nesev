// Belege-Eingang per E-Mail: definitions shared by server and web (see docs/architecture.md).

import { z } from "./schemas/zod";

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

// --- input ---------------------------------------------------------------------------------------

/** One line without control characters. */
const plainLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001f\u007f]*$/, "Enthält unerlaubte Zeichen");

const accountShape = {
  /** plain host name; the server refuses schemes, ports and IP addresses */
  host: z.string().trim().toLowerCase().min(1).max(253),
  username: z.string().trim().pipe(plainLine(320)),
  /** may be left out while host and username are the saved ones */
  password: z.string().min(1).max(MAIL_PASSWORD_MAX_LENGTH).optional(),
};

export const mailInboxTestSchema = z.object(accountShape);
export type MailInboxTestInput = z.input<typeof mailInboxTestSchema>;

export const mailInboxConfigSchema = z.object({
  ...accountShape,
  /** as listed by the server, so not trimmed */
  folder: plainLine(1000),
  sinceDate: z.iso.date(),
  enabled: z.boolean(),
});
export type MailInboxConfigInput = z.input<typeof mailInboxConfigSchema>;

// --- status --------------------------------------------------------------------------------------

/**
 * What stopped the last fetch: the kinds of lib/imap-source.ts, plus
 * - "password": no password stored
 * - "secret-locked" | "secret-unavailable" | "secret-failed": the password store (lib/secret-store.ts)
 * - "internal": storing failed on our side (e.g. disk full)
 * After "auth", "password", "secret-locked" and "secret-unavailable" nesev doesn't try again on its own.
 */
export type MailInboxErrorKind =
  | ("auth" | "unavailable" | "folder" | "tls" | "network" | "timeout" | "aborted" | "protocol")
  | ("password" | "secret-locked" | "secret-unavailable" | "secret-failed" | "internal");

export interface MailInboxError {
  kind: MailInboxErrorKind;
  /** German */
  message: string;
}

export interface MailInboxConfig {
  enabled: boolean;
  host: string;
  username: string;
  folder: string;
  sinceDate: string;
}

/** A mail the user has to look at. */
export interface MailReview {
  id: number;
  /** German */
  reason: string;
  /** "" / null if the mail could not be read */
  sender: string;
  subject: string;
  sentAt: string | null;
  /** ISO timestamp the server received the mail, "" if unknown */
  receivedAt: string;
  /** the stored copy (`mails.id`), null if there is none */
  mailId: number | null;
}

export interface MailInboxStatus {
  /** null = not set up */
  config: MailInboxConfig | null;
  /** null = not known yet: the password store is only asked when the password is needed */
  hasPassword: boolean | null;
  running: boolean;
  /** last fetch that saw the whole folder and got through it */
  lastSuccessAt: string | null;
  error: MailInboxError | null;
  /** newest first */
  reviews: MailReview[];
  /** mails by state; "retry" = tried again on the next fetch */
  counts: Record<MailMessageStatus, number>;
}

export interface MailFetchResult {
  /** false = nothing was tried (paused, not set up, or waiting for the user after an error) */
  ran: boolean;
  /** mails finished (done or to review) */
  mails: number;
  /** new receipts in the inbox, without duplicates */
  added: number;
  /** mails put on the review list */
  reviews: number;
  error: MailInboxError | null;
}

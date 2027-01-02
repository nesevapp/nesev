// Belege-Eingang per E-Mail: definitions shared by server and web (see docs/architecture.md).

import { z } from "./schemas/zod";

/**
 * State of one mail in the watched folder:
 * - "retry": started or failed, tried again on the next fetch (at most MAIL_MAX_ATTEMPTS times)
 * - "skipped": received before the start date
 * - "done": all receipts taken
 * - "review": nothing taken or something left over, the user has to look at it
 * - "reviewed": ticked off by the user
 * - "converted": the user made an expense from the mail itself
 */
export type MailMessageStatus = "retry" | "skipped" | "done" | "review" | "reviewed" | "converted";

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

/** "Pausieren" / "Fortsetzen" */
export const mailInboxEnabledSchema = z.object({ enabled: z.boolean() });

/** entries of the review list */
export const mailReviewIdsSchema = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) });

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
  /** another receipt of this mail is in the inbox or already an expense: "Ausgabe aus Mail" may book it twice */
  receiptTaken: boolean;
  /** only a confirmation: the invoice itself has to be fetched from the supplier */
  invoiceMissing: boolean;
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
  /** mails by state; "retry" = tried again on the next fetch, "skipped" = those in the folder from before the start date */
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

// --- mails shown with receipts --------------------------------------------------------------------

/** A stored mail copy, as inbox items, reviews and expenses refer to it (`mails.id`). */
export interface MailRef {
  id: number;
  /** "Name <address>", "" if unknown */
  sender: string;
  subject: string;
  /** ISO timestamp of the Date header */
  sentAt: string | null;
  /** only a confirmation, no invoice (until the user says the mail will do) */
  invoiceMissing: boolean;
}

/** What the mail dialog shows. The HTML version comes separately (GET /api/mails/:id/html), as a sandboxed page. */
export interface MailView extends MailRef {
  /** recipients, comma-separated */
  to: string;
  /** plain text version, "" if the mail only has HTML */
  text: string;
  hasHtml: boolean;
  attachments: { name: string; mimeType: string; sizeBytes: number }[];
  /** size of the stored .eml */
  sizeBytes: number;
}

// --- problems the user has to know about ----------------------------------------------------------

const OVERDUE_MS = 24 * 60 * 60 * 1000;
/** the user has to do something: nesev waits for them, or its next tries will fail the same way ("folder", "tls") */
const NEEDS_USER = new Set<MailInboxErrorKind>(["auth", "password", "secret-locked", "secret-unavailable", "folder", "tls"]);

/**
 * German text for the warning in the Belege-Eingang, null if all is well. Errors that go away by themselves (network,
 * server busy) only count once the last complete fetch is more than 24 hours ago or there never was one.
 */
export function mailInboxProblem(status: MailInboxStatus, now = new Date()): string | null {
  if (!status.config?.enabled) return null;
  if (status.error && NEEDS_USER.has(status.error.kind)) return status.error.message;
  const last = status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : null;
  if (last !== null && now.getTime() - last <= OVERDUE_MS) return null;
  if (status.error) return status.error.message;
  return last === null ? null : "Seit mehr als 24 Stunden konnten keine Mails abgerufen werden.";
}

import { and, count, desc, eq, inArray, isNotNull, ne, not, notLike, or, type SQL, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  MAIL_MAX_ATTEMPTS,
  MAIL_MAX_BYTES,
  type MailFetchResult,
  type MailInboxConfigInput,
  mailInboxConfigSchema,
  type MailInboxError,
  type MailInboxStatus,
  type MailInboxTestInput,
  mailInboxTestSchema,
  type MailMessageStatus,
  type MailReview,
} from "../../shared/mail-inbox";
import { isInvoiceElsewhere } from "../../shared/invoice-missing";
import type { z } from "../../shared/schemas/zod";
import type { DbOrTx } from "../db/client";
import { expenses, mailInbox, mailInboxMessages, mailLinks, mails, receiptInboxItems } from "../db/schema";
import { connectImap, type ImapConnect, ImapError, type ImapFolder, type ImapMessageInfo, type ImapSession, isImapHostname } from "../lib/imap-source";
import { type ParsedMail, parseMail } from "../lib/mail-attachments";
import { mailReceiptText } from "../lib/mail-text";
import { DATA_DIR } from "../lib/paths";
import { createSecretStore, mailSecretName, type SecretStore, SecretStoreError } from "../lib/secret-store";
import { discardMailFile, linkMail, type MailLinkTarget, tidyUpMails, unlinkMails, writeMailFile } from "./mails";
import { addInboxFile, type AddFileResult, type InboxTimers } from "./receipt-inbox";

// Belege-Eingang per E-Mail: reads one IMAP folder (never changes it) and puts the attached receipts into the inbox.
// As with the inbox folder nothing is analysed and no expense is created here.
//
// The state of every mail is a row in mail_inbox_messages, not a "last UID": a broken mail blocks no others, a gap in
// the server's list heals on the next fetch, and an old mail moved into the folder later is still found. A mail is only
// ever "done" once its receipts are stored and linked; after a crash it is simply read again (sha256 stops duplicates).
//
// Works only after start(), which main.ts calls: the MCP process imports this module too and must never fetch.

const FIRST_FETCH_MS = 10_000;
const FETCH_EVERY_MS = 15 * 60_000;
const RUN_LIMIT_MS = 10 * 60_000;
const REASON_MAX_LENGTH = 2000;
/** logins in a row refused for now without a clear reason (ImapError.unclear); then it counts as a refused password */
const MAX_UNCLEAR_LOGINS = 5;

const NOT_STARTED = "Der Mail-Abruf ist nur in der laufenden nesev-App verfügbar";
const NOT_CONFIGURED = "Es ist kein Postfach eingerichtet";
const PASSWORD_MISSING = "Für das Postfach ist kein Passwort gespeichert. Bitte neu eingeben.";
const AUTH_FAILED = "Der Mailserver hat die Anmeldung abgelehnt. Bitte Benutzername und Passwort prüfen.";
const INCOMPLETE_LIST = "Der Mailserver hat die Mails im Ordner nicht vollständig aufgelistet";
const RUN_LIMIT = "Der Abruf hat das Zeitlimit von 10 Minuten erreicht, der Rest folgt beim nächsten Mal";
const INTERNAL = "Mails oder Belege konnten nicht gespeichert werden (Speicherplatz und Schreibrechte im Datenordner prüfen)";
const UNREADABLE = "Mail konnte nicht gelesen werden";
const INVOICE_MISSING = "Rechnung fehlt: Diese Mail ist nur eine Bestätigung. Die Rechnung findest du meist im Kundenkonto";

export interface MailInboxDeps {
  connect?: ImapConnect;
  parse?: (source: Uint8Array) => Promise<ParsedMail>;
  secretStore?: SecretStore;
  addFile?: typeof addInboxFile;
  dataDir?: string;
  now?: () => Date;
  timers?: InboxTimers;
  log?: (msg: string) => void;
}

const realTimers: InboxTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as Timer),
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  },
  clearInterval: (h) => clearInterval(h as Timer),
};

type ConfigRow = typeof mailInbox.$inferSelect;
type MessageRow = typeof mailInboxMessages.$inferSelect;

/** One fetch. */
interface Run {
  revision: number;
  signal: AbortSignal;
  result: MailFetchResult;
}

/** The configuration changed while a fetch was running: what it still holds is worthless. */
class Superseded extends Error {}
class PasswordMissing extends Error {}

/** `format()` gives YYYY-MM-DD */
export const viennaDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" });

/** Compared as a calendar day in Vienna: at 00:30 the UTC day is still the day before. Without a date: not before. */
function receivedBefore(mail: ImapMessageInfo, sinceDate: string): boolean {
  const ms = Date.parse(mail.internalDate);
  return Number.isFinite(ms) && viennaDay.format(ms) < sinceDate;
}

/**
 * UIDs alone aren't enough: a folder deleted and created again may reuse them under the same UIDVALIDITY. The
 * size counts only without a date: servers report it roughly, and if it ever changed, every skipped mail would be new.
 */
const isSameMail = (row: MessageRow, mail: ImapMessageInfo) =>
  row.internalDate === mail.internalDate && (mail.internalDate !== "" || row.size === mail.size);

/** The file is the problem (type, size, unreadable HEIC), not nesev. */
const isFileError = (err: unknown): err is HTTPException => err instanceof HTTPException && err.status < 500;

/** For the API: our own German messages, as an input error (the user can do something about it). */
function toHttpError(err: unknown): unknown {
  if (err instanceof PasswordMissing) return new HTTPException(422, { message: PASSWORD_MISSING });
  if (err instanceof ImapError || err instanceof SecretStoreError) return new HTTPException(422, { message: err.message });
  return err;
}

export class MailInbox {
  private readonly connect: ImapConnect;
  private readonly parse: (source: Uint8Array) => Promise<ParsedMail>;
  private readonly addFile: typeof addInboxFile;
  private readonly dataDir: string;
  private readonly now: () => Date;
  private readonly timers: InboxTimers;
  private readonly log: (msg: string) => void;
  /** created on first use: a process that only asks for the status needs none */
  private secretStore?: SecretStore;

  private interval: unknown = null;
  private firstFetch: unknown = null;
  private running: { controller: AbortController; promise: Promise<MailFetchResult> } | null = null;
  private configuring: Promise<unknown> | null = null;
  /** read once per process; undefined = not read yet, or refused by the server */
  #password: string | undefined;
  private hasPassword: boolean | null = null;
  /** no automatic fetch until the user acts (a locked keychain would open another dialog on every try) */
  private blocked = false;
  private error: MailInboxError | null = null;
  private unclearLogins = 0;

  constructor(
    private readonly db: DbOrTx,
    deps: MailInboxDeps = {},
  ) {
    this.connect = deps.connect ?? connectImap;
    this.parse = deps.parse ?? parseMail;
    this.addFile = deps.addFile ?? addInboxFile;
    this.dataDir = deps.dataDir ?? DATA_DIR;
    this.now = deps.now ?? (() => new Date());
    this.timers = deps.timers ?? realTimers;
    this.log = deps.log ?? ((m) => console.log(m));
    this.secretStore = deps.secretStore;
  }

  // --- lifecycle ---------------------------------------------------------------------------------

  get started(): boolean {
    return this.interval !== null;
  }

  /** Fetch shortly after the start, then every 15 minutes. Calling it again changes nothing. */
  start(): void {
    if (this.started) return;
    this.interval = this.timers.setInterval(() => this.poll(), FETCH_EVERY_MS);
    this.firstFetch = this.timers.setTimeout(() => this.poll(), FIRST_FETCH_MS);
  }

  stop(): void {
    if (this.interval !== null) this.timers.clearInterval(this.interval);
    if (this.firstFetch !== null) this.timers.clearTimeout(this.firstFetch);
    this.interval = this.firstFetch = null;
    this.running?.controller.abort("config");
  }

  private poll(): void {
    if (this.started) void this.fetchNow("schedule").catch(() => {}); // only rejects when stopped meanwhile
  }

  /** 409 unless this process fetches mails (not the MCP process): for everything that writes. */
  assertStarted(): void {
    if (!this.started) throw new HTTPException(409, { message: NOT_STARTED });
  }

  // --- status ------------------------------------------------------------------------------------

  status(): MailInboxStatus {
    const cfg = this.config();
    const counts: Record<MailMessageStatus, number> = { retry: 0, skipped: 0, done: 0, review: 0, reviewed: 0, converted: 0 };
    for (const row of this.db
      .select({ status: mailInboxMessages.status, n: count() })
      .from(mailInboxMessages)
      // after a new UIDVALIDITY the same mails are skipped once more
      .where(or(ne(mailInboxMessages.status, "skipped"), eq(mailInboxMessages.uidValidity, cfg?.uidValidity ?? "")))
      .groupBy(mailInboxMessages.status)
      .all()) {
      counts[row.status] = row.n;
    }
    return {
      config: cfg && { enabled: cfg.enabled, host: cfg.host, username: cfg.username, folder: cfg.folder, sinceDate: cfg.sinceDate },
      hasPassword: cfg ? this.hasPassword : false,
      running: this.running !== null,
      lastSuccessAt: cfg?.lastSuccessAt ?? null,
      error: this.currentError(cfg),
      reviews: this.openReviews(),
      counts,
    };
  }

  private config(): ConfigRow | null {
    return this.db.select().from(mailInbox).where(eq(mailInbox.id, 1)).get() ?? null;
  }

  private currentError(cfg: ConfigRow | null): MailInboxError | null {
    if (!cfg?.enabled) return null;
    // first: it is what stops the schedule, also after a restart or a later try that failed for another reason
    if (cfg.authFailedAt) return { kind: "auth", message: AUTH_FAILED };
    return this.error;
  }

  private openReviews(): MailReview[] {
    return this.db
      .select({
        id: mailInboxMessages.id,
        reason: mailInboxMessages.reason,
        sender: mailInboxMessages.sender,
        subject: mailInboxMessages.subject,
        sentAt: mailInboxMessages.sentAt,
        receivedAt: mailInboxMessages.internalDate,
        mailId: mailLinks.mailId,
        invoiceMissing: sql<number>`exists (select 1 from mails m where m.id = ${mailLinks.mailId} and m.invoice_state = 'missing')`,
        receiptTaken: sql<number>`exists (select 1 from mail_links other where other.mail_id = ${mailLinks.mailId} and other.message_id is null)`,
      })
      .from(mailInboxMessages)
      .leftJoin(mailLinks, eq(mailLinks.messageId, mailInboxMessages.id))
      .where(eq(mailInboxMessages.status, "review"))
      .orderBy(desc(mailInboxMessages.internalDate), desc(mailInboxMessages.id))
      .all()
      .map((r) => ({ ...r, receiptTaken: !!r.receiptTaken, invoiceMissing: !!r.invoiceMissing }));
  }

  // --- configuration -----------------------------------------------------------------------------

  /** Logs in and lists the folders. Stores nothing. */
  async testConnection(input: MailInboxTestInput): Promise<ImapFolder[]> {
    this.assertStarted();
    const account = parseInput(mailInboxTestSchema, input);
    try {
      return await this.withLogin(account, this.config(), (session) => session.listFolders());
    } catch (err) {
      throw toHttpError(err);
    }
  }

  /** Checks login and folder first; only then the password and the configuration are stored. */
  async saveConfig(input: MailInboxConfigInput): Promise<MailInboxStatus> {
    this.assertStarted();
    const cfg = parseInput(mailInboxConfigSchema, input);
    await this.exclusive(async () => {
      const old = this.config();
      const sameAccount = isSameAccount(old, cfg);
      const password = await this.withLogin(cfg, old, async (session, used) => {
        await session.openFolder(cfg.folder);
        return used;
      });

      if (cfg.password !== undefined) await this.secrets().set(this.secretName(cfg), password);
      if (old && !sameAccount) {
        try {
          // before the row changes: if this fails, the row still says which entry is left to delete
          await this.secrets().delete(this.secretName(old));
        } catch (err) {
          // nothing would refer to the new entry
          await this.secrets().delete(this.secretName(cfg)).catch(() => {});
          throw err;
        }
      }

      const sameFolder = sameAccount && old?.folder === cfg.folder;
      const sameStart = old?.sinceDate === cfg.sinceDate;
      const values = {
        enabled: cfg.enabled,
        host: cfg.host,
        username: cfg.username,
        folder: cfg.folder,
        sinceDate: cfg.sinceDate,
        uidValidity: sameFolder && sameStart ? old!.uidValidity : null,
        revision: (old?.revision ?? 0) + 1,
        authFailedAt: null,
        lastSuccessAt: sameFolder ? old!.lastSuccessAt : null,
      };
      this.db.transaction((tx) => {
        if (!sameFolder) {
          // two folders can have the same UIDVALIDITY, so rows of another one must not stay; what is open or in the history does
          const copies = tx.select({ id: mailLinks.messageId }).from(mailLinks).where(isNotNull(mailLinks.messageId));
          setAside(tx, or(ne(mailInboxMessages.status, "retry"), inArray(mailInboxMessages.id, copies)));
          tx.delete(mailInboxMessages).where(notLike(mailInboxMessages.uidValidity, `${GONE}%`)).run();
        }
        if (sameFolder && !sameStart) tx.delete(mailInboxMessages).where(eq(mailInboxMessages.status, "skipped")).run();
        tx.insert(mailInbox)
          .values({ id: 1, ...values })
          .onConflictDoUpdate({ target: mailInbox.id, set: values })
          .run();
      });
      this.#password = password;
      this.hasPassword = true;
      this.blocked = false;
      this.unclearLogins = 0;
      this.error = null;
      if (!sameFolder) await tidyUpMails(this.db, this.dataDir);
    });
    this.poll();
    return this.status();
  }

  /** Pause / resume; needs no connection. */
  async setEnabled(enabled: boolean): Promise<MailInboxStatus> {
    this.assertStarted();
    await this.exclusive(async () => {
      const cfg = this.requireConfig();
      this.db
        .update(mailInbox)
        .set({ enabled, revision: cfg.revision + 1 })
        .where(eq(mailInbox.id, 1))
        .run();
    });
    if (enabled) this.poll();
    return this.status();
  }

  /** Forgets the account. Receipts and the mail copies belonging to them stay. */
  async remove(): Promise<MailInboxStatus> {
    this.assertStarted();
    await this.exclusive(async () => {
      const cfg = this.config();
      if (!cfg) return;
      try {
        await this.secrets().delete(this.secretName(cfg));
      } catch (err) {
        // no store, no password in it; otherwise the entry would be left behind for good
        if (!(err instanceof SecretStoreError && err.kind === "unavailable")) throw err;
      }
      this.db.transaction((tx) => {
        tx.delete(mailInboxMessages).run();
        tx.delete(mailInbox).run();
      });
      this.#password = undefined;
      this.hasPassword = null;
      this.blocked = false;
      this.error = null;
      await tidyUpMails(this.db, this.dataDir);
    });
    return this.status();
  }

  private requireConfig(): ConfigRow {
    const cfg = this.config();
    if (!cfg) throw new HTTPException(409, { message: NOT_CONFIGURED });
    return cfg;
  }

  /** One configuration change at a time and none during a fetch: a running one is aborted, new ones wait. */
  private async exclusive(change: () => Promise<void>): Promise<void> {
    const previous = this.configuring;
    const own = (async () => {
      await previous?.catch(() => {});
      this.running?.controller.abort("config");
      await this.running?.promise.catch(() => {});
      await change();
    })();
    this.configuring = own;
    try {
      await own;
    } catch (err) {
      throw toHttpError(err);
    } finally {
      if (this.configuring === own) this.configuring = null;
    }
  }

  /** One login with the given password, or with the saved one if the account is the saved one. */
  private async withLogin<T>(
    account: { host: string; username: string; password?: string },
    saved: ConfigRow | null,
    fn: (session: ImapSession, password: string) => Promise<T>,
  ): Promise<T> {
    if (!isImapHostname(account.host)) {
      throw new HTTPException(400, { message: "Ungültiger Servername. Bitte nur den Namen eingeben, z. B. imap.example.com." });
    }
    if (account.password === undefined && !isSameAccount(saved, account)) {
      throw new HTTPException(400, { message: "Bitte das Passwort eingeben" });
    }
    const password = account.password ?? (await this.savedPassword(account));
    let session: ImapSession;
    try {
      session = await this.connect({ host: account.host, username: account.username, password });
    } catch (err) {
      if (account.password === undefined && err instanceof ImapError && err.kind === "auth") this.#password = undefined;
      throw err;
    }
    try {
      return await fn(session, password);
    } finally {
      await session.close();
    }
  }

  // --- password ----------------------------------------------------------------------------------

  private secrets(): SecretStore {
    return (this.secretStore ??= createSecretStore());
  }

  private secretName(account: { host: string; username: string }): string {
    return mailSecretName(this.dataDir, account.host, account.username);
  }

  /** `account` must be the saved one: the password in memory belongs to it. */
  private async savedPassword(account: { host: string; username: string }): Promise<string> {
    if (this.#password === undefined) {
      const stored = await this.secrets().get(this.secretName(account));
      this.hasPassword = stored !== null;
      if (stored === null) throw new PasswordMissing();
      this.#password = stored;
    }
    return this.#password;
  }

  // --- fetch -------------------------------------------------------------------------------------

  /**
   * One fetch; concurrent calls share it. Errors are part of the result, not thrown. After a refused login or a problem
   * with the password store only "manual" (the button) tries again, once per call.
   */
  async fetchNow(trigger: "manual" | "schedule" = "manual"): Promise<MailFetchResult> {
    this.assertStarted();
    while (this.configuring) await this.configuring.catch(() => {});
    this.assertStarted();
    if (this.running) return this.running.promise;
    const controller = new AbortController();
    const promise = this.runOnce(trigger, controller).finally(() => {
      this.running = null;
    });
    this.running = { controller, promise };
    return promise;
  }

  private async runOnce(trigger: "manual" | "schedule", controller: AbortController): Promise<MailFetchResult> {
    const result: MailFetchResult = { ran: false, mails: 0, added: 0, reviews: 0, error: null };
    const cfg = this.config();
    if (!cfg?.enabled) return result;
    if (trigger === "schedule" && (cfg.authFailedAt || this.blocked)) return { ...result, error: this.currentError(cfg) };

    result.ran = true;
    const run: Run = { revision: cfg.revision, signal: controller.signal, result };
    const limit = this.timers.setTimeout(() => controller.abort("limit"), RUN_LIMIT_MS);
    const before = this.error?.kind;
    try {
      await this.fetchFolder(cfg, run);
      this.updateConfig(run, { lastSuccessAt: this.now().toISOString() });
      this.error = null;
    } catch (err) {
      // cut off by a configuration change: not an error, and nothing about it is worth telling
      if (controller.signal.reason === "config" || err instanceof Superseded) return result;
      result.error = this.error = controller.signal.aborted ? { kind: "timeout", message: RUN_LIMIT } : this.runError(err, run);
    } finally {
      this.timers.clearTimeout(limit);
    }
    // counts and kinds only: subjects, senders and file names don't belong in a log
    if (result.mails) this.log(`nesev Mail-Abruf: ${result.mails} Mail(s) gelesen, ${result.added} Beleg(e) neu, ${result.reviews} zu prüfen`);
    if (result.error && result.error.kind !== before) this.log(`nesev Mail-Abruf: abgebrochen (${result.error.kind})`);
    return result;
  }

  private runError(err: unknown, run: Run): MailInboxError {
    if (err instanceof ImapError && err.unclear && ++this.unclearLogins >= MAX_UNCLEAR_LOGINS) {
      return this.runError(new ImapError("auth", AUTH_FAILED), run);
    }
    if (err instanceof ImapError) {
      if (err.kind === "auth") {
        this.#password = undefined;
        this.blocked = true;
        // kept across restarts: repeated wrong logins can lock the account
        try {
          this.updateConfig(run, { authFailedAt: this.now().toISOString() });
        } catch {
          // `blocked` still holds until the next start
        }
      }
      return { kind: err.kind, message: err.message };
    }
    if (err instanceof PasswordMissing) {
      this.blocked = true;
      return { kind: "password", message: PASSWORD_MISSING };
    }
    if (err instanceof SecretStoreError) {
      this.blocked = err.kind !== "failed";
      return { kind: `secret-${err.kind}`, message: err.message };
    }
    // the message of a database error repeats the values, i.e. sender and subject
    const { name, code } = err as { name?: string; code?: unknown };
    this.log(`nesev Mail-Abruf: interner Fehler (${name ?? "unbekannt"}${typeof code === "string" ? ` ${code}` : ""})`);
    return { kind: "internal", message: INTERNAL };
  }

  /** Returns only if every mail of the folder was handled; throws what ended the run otherwise. */
  private async fetchFolder(cfg: ConfigRow, run: Run): Promise<void> {
    const password = await this.savedPassword(cfg);
    this.blocked = false;
    const session = await this.connect({ host: cfg.host, username: cfg.username, password }, { signal: run.signal });
    this.unclearLogins = 0;
    try {
      if (cfg.authFailedAt) this.updateConfig(run, { authFailedAt: null });
      const folder = await session.openFolder(cfg.folder);
      const list = folder.exists > 0 ? await session.listMessages() : [];
      const complete = list.length >= folder.exists;
      if (cfg.uidValidity !== folder.uidValidity) {
        // from here on the start date no longer counts, so a mail missing from the list would be taken in by mistake
        if (!complete) throw new ImapError("protocol", INCOMPLETE_LIST);
        this.takeInFolder(run, folder.uidValidity, list, cfg.sinceDate);
      }
      if (complete) this.settleGoneMails(run, folder.uidValidity, list);
      await this.takeMails(run, session, folder.uidValidity, list);
      if (!complete) throw new ImapError("protocol", INCOMPLETE_LIST);
    } finally {
      await session.close();
      // replaced and re-read mails may have left copies behind
      await tidyUpMails(this.db, this.dataDir);
    }
  }

  /** Every write of a fetch: all or nothing, and only while the configuration it started with still holds. */
  private write<T>(run: Run, fn: (tx: DbOrTx) => T): T {
    return this.db.transaction((tx) => {
      const cfg = tx.select({ revision: mailInbox.revision }).from(mailInbox).where(eq(mailInbox.id, 1)).get();
      if (cfg?.revision !== run.revision) throw new Superseded();
      return fn(tx);
    });
  }

  private updateConfig(run: Run, set: Partial<Pick<ConfigRow, "uidValidity" | "authFailedAt" | "lastSuccessAt">>): void {
    this.write(run, (tx) => tx.update(mailInbox).set(set).where(eq(mailInbox.id, 1)).run());
  }

  private rowsByUid(db: DbOrTx, uidValidity: string): Map<number, MessageRow> {
    const rows = db.select().from(mailInboxMessages).where(eq(mailInboxMessages.uidValidity, uidValidity)).all();
    return new Map(rows.map((r) => [r.uid, r]));
  }

  /** New folder, account, start date or UIDVALIDITY: what arrived before the start date is never looked at. */
  private takeInFolder(run: Run, uidValidity: string, list: ImapMessageInfo[], sinceDate: string): void {
    this.write(run, (tx) => {
      const rows = this.rowsByUid(tx, uidValidity);
      const skipped: (typeof mailInboxMessages.$inferInsert)[] = [];
      for (const mail of list) {
        const row = rows.get(mail.uid);
        if (!receivedBefore(mail, sinceDate) || (row && isSameMail(row, mail))) continue;
        if (row) dropRow(tx, row);
        skipped.push({ uidValidity, uid: mail.uid, internalDate: mail.internalDate, size: mail.size, status: "skipped" });
      }
      // in batches: one by one, a folder with very many mails would block the server for seconds
      for (let i = 0; i < skipped.length; i += 500) tx.insert(mailInboxMessages).values(skipped.slice(i, i + 500)).run();
      tx.update(mailInbox).set({ uidValidity }).where(eq(mailInbox.id, 1)).run();
    });
  }

  /** A new row for the mail; one that had the same UID was another mail and makes room. */
  private addRow(tx: DbOrTx, uidValidity: string, mail: ImapMessageInfo): number {
    const other = tx
      .select()
      .from(mailInboxMessages)
      .where(and(eq(mailInboxMessages.uidValidity, uidValidity), eq(mailInboxMessages.uid, mail.uid)))
      .get();
    if (other) dropRow(tx, other);
    return tx
      .insert(mailInboxMessages)
      .values({ uidValidity, uid: mail.uid, internalDate: mail.internalDate, size: mail.size, status: "retry", attempts: 1 })
      .returning({ id: mailInboxMessages.id })
      .get().id;
  }

  /** Mails to be tried again that are no longer in the (completely listed) folder would otherwise wait forever. */
  private settleGoneMails(run: Run, uidValidity: string, list: ImapMessageInfo[]): void {
    const uids = new Set(list.map((m) => m.uid));
    const gone = this.db
      .select()
      .from(mailInboxMessages)
      .where(eq(mailInboxMessages.status, "retry"))
      .all()
      .filter((row) => row.uidValidity !== uidValidity || !uids.has(row.uid));
    if (!gone.length) return;
    // After a new UIDVALIDITY most are still there under another UID: this fetch reads them as new mails. Not so if they
    // are skipped for the start date now, hence only mails without a row.
    const known = this.rowsByUid(this.db, uidValidity);
    const unread = list.filter((m) => m.internalDate !== "" && !known.has(m.uid));
    for (const row of gone) {
      const same = row.uidValidity === uidValidity ? -1 : unread.findIndex((m) => m.internalDate === row.internalDate && m.size === row.size);
      if (same !== -1 && this.dropWithoutCopy(run, row.id)) unread.splice(same, 1);
      else this.settleGone(run, row.id);
    }
  }

  /** false if there is a copy: that one stays on the review list until the mail has been read again (dropOldReviews) */
  private dropWithoutCopy(run: Run, id: number): boolean {
    return this.write(run, (tx) => {
      if (tx.select({ id: mailLinks.id }).from(mailLinks).where(eq(mailLinks.messageId, id)).get()) return false;
      tx.delete(mailInboxMessages).where(eq(mailInboxMessages.id, id)).run();
      return true;
    });
  }

  /** Seen before but never read completely: the user has to know, whether or not there is a copy. */
  private settleGone(run: Run, id: number): void {
    this.write(run, (tx) => this.finish(tx, run, id, { status: "review", reason: "Mail ist nicht mehr im Ordner" }));
  }

  /** Without sender etc. a review entry keeps those of an earlier fetch; "done" clears them. */
  private finish(
    tx: DbOrTx,
    run: Run,
    id: number,
    set: { status: "done" } | { status: "review"; reason: string; sender?: string; subject?: string; sentAt?: string | null },
  ): void {
    tx.update(mailInboxMessages)
      .set(set.status === "done" ? { status: "done", reason: "", sender: "", subject: "", sentAt: null } : set)
      .where(eq(mailInboxMessages.id, id))
      .run();
    run.result.mails++;
    if (set.status === "review") run.result.reviews++;
  }

  private async takeMails(run: Run, session: ImapSession, uidValidity: string, list: ImapMessageInfo[]): Promise<void> {
    const rows = this.rowsByUid(this.db, uidValidity);
    const work: { mail: ImapMessageInfo; row: MessageRow | null }[] = [];
    for (const mail of list) {
      const known = rows.get(mail.uid);
      const row = known && isSameMail(known, mail) ? known : null;
      if (row && row.status !== "retry") continue;
      if (row && row.attempts >= MAIL_MAX_ATTEMPTS) {
        // the third attempt broke the connection or the process: a fourth would do the same
        this.write(run, (tx) => this.finish(tx, run, row.id, { status: "review", reason: UNREADABLE }));
        continue;
      }
      work.push({ mail, row });
    }
    // fewest attempts first, so that a mail that ends the run doesn't keep the others waiting
    work.sort((a, b) => (a.row?.attempts ?? 0) - (b.row?.attempts ?? 0) || a.mail.uid - b.mail.uid);
    for (const { mail, row } of work) {
      if (run.signal.aborted) throw new ImapError("aborted", "Der Abruf wurde abgebrochen");
      await this.takeMail(run, session, uidValidity, mail, row);
    }
  }

  /**
   * Reads one mail. A problem of the mail itself leaves it at "retry" (at the last attempt: "review") and returns;
   * everything else (connection, disk, database) throws and ends the run, or it would use up the attempts of all mails.
   */
  private async takeMail(run: Run, session: ImapSession, uidValidity: string, mail: ImapMessageInfo, row: MessageRow | null): Promise<void> {
    const attempt = (row?.attempts ?? 0) + 1;
    // stored before the download: this has to be on record if the mail takes the process down
    const id = this.write(run, (tx) => {
      if (!row) return this.addRow(tx, uidValidity, mail);
      tx.update(mailInboxMessages).set({ attempts: attempt }).where(eq(mailInboxMessages.id, row.id)).run();
      return row.id;
    });
    if (mail.size > MAIL_MAX_BYTES) {
      const reason = `Mail ist zu groß (max. ${MAIL_MAX_BYTES / 1024 / 1024} MB)`;
      this.write(run, (tx) => this.finish(tx, run, id, { status: "review", reason }));
      return;
    }
    const source = await session.fetchSource(mail.uid);
    if (!source) {
      if (row) return this.settleGone(run, id);
      // moved away since the list was made; forgotten, so that it counts as new should it turn up again
      this.write(run, (tx) => tx.delete(mailInboxMessages).where(eq(mailInboxMessages.id, id)).run());
      return;
    }

    const failures: string[] = [];
    const parsed = await this.parse(source).catch(() => {
      failures.push(UNREADABLE);
      return null;
    });
    const files: AddFileResult[] = [];
    for (const receipt of parsed?.receipts ?? []) {
      try {
        const file = await this.addFile(this.db, receipt, { dataDir: this.dataDir, reviveDismissed: false });
        if (file.kind === "added") run.result.added++;
        files.push(file);
      } catch (err) {
        if (!isFileError(err)) throw err;
        failures.push(`„${receipt.name}“: ${err.message}`);
      }
    }
    // the copy is stored all the same: the mail may be gone by the next attempt
    const again = failures.length > 0 && attempt < MAIL_MAX_ATTEMPTS;

    const reasons = [...failures, ...(parsed?.leftovers ?? [])];
    const invoiceMissing = !!parsed && !parsed.receipts.length && (await this.isConfirmation(source, parsed.subject));
    if (parsed && !parsed.receipts.length) reasons.unshift(invoiceMissing ? INVOICE_MISSING : "Kein Beleg im Anhang");
    const { messageId, sender, subject, sentAt } = parsed ?? { messageId: "", sender: "", subject: "", sentAt: null };
    const copy = await writeMailFile(this.db, source, sentAt, this.dataDir);
    try {
      this.write(run, (tx) => {
        const targets: MailLinkTarget[] = [];
        for (const file of files) {
          const target = currentTarget(tx, file);
          if (typeof target === "string") reasons.push(target);
          else targets.push(target);
        }
        // the user made an expense from this mail itself: read again (other folder), it must not be offered once more
        if (!parsed?.receipts.length && hasExpense(tx, copy.sha256)) reasons.length = 0;
        if (reasons.length) targets.push({ messageId: id });
        unlinkMails(tx, [{ messageId: id }]); // of an earlier fetch
        const mailId = linkMail(tx, copy, { messageId, sender, subject, sentAt, invoiceMissing }, targets);
        dropOldReviews(tx, mailId, uidValidity);
        if (again) {
          tx.update(mailInboxMessages).set({ sender, subject, sentAt }).where(eq(mailInboxMessages.id, id)).run();
          return;
        }
        const reason = [...new Set(reasons)].join("; ").slice(0, REASON_MAX_LENGTH);
        this.finish(tx, run, id, reasons.length ? { status: "review", reason, sender, subject, sentAt } : { status: "done" });
      });
    } catch (err) {
      try {
        discardMailFile(this.db, copy, this.dataDir);
      } catch {
        // the reason above matters more
      }
      throw err;
    }
  }

  /** Only a hint, so a mail whose text can't be read is none. */
  private async isConfirmation(source: Uint8Array, subject: string): Promise<boolean> {
    try {
      return isInvoiceElsewhere(subject, (await mailReceiptText(source)).text);
    } catch {
      return false;
    }
  }

  // --- review list -------------------------------------------------------------------------------

  /** Ticks off open reviews; their mail copies go unless a receipt needs them. Returns the count. */
  async reviewsDone(ids: number[]): Promise<number> {
    this.assertStarted();
    const done = this.db.transaction((tx) => finishReviews(tx, ids));
    if (done) await tidyUpMails(this.db, this.dataDir);
    return done;
  }

  /** Has open reviews read again, in a fetch that starts now (or after the running one). Returns the count. */
  reviewsRetry(ids: number[]): number {
    this.assertStarted();
    // paused, they would only disappear from the list
    if (!this.requireConfig().enabled) throw new HTTPException(409, { message: "Der Mail-Abruf ist pausiert. Bitte zuerst fortsetzen." });
    const reset = this.db
      .update(mailInboxMessages)
      .set({ status: "retry", attempts: 0 })
      .where(and(inArray(mailInboxMessages.id, ids), eq(mailInboxMessages.status, "review")))
      .returning({ id: mailInboxMessages.id })
      .all().length;
    // a running fetch has already chosen its mails
    const fetch = () => this.fetchNow().catch(() => {});
    if (reset) void (this.running ? this.running.promise.then(fetch) : fetch());
    return reset;
  }
}

/** `uidValidity` of open rows whose mail can't be fetched any more (another folder, or its UID now is another mail) */
const GONE = "gone-";

/** Open or in the history. Retry rows are open too: settleGoneMails() puts those set aside on the review list. */
const isKept = inArray(mailInboxMessages.status, ["review", "retry", "reviewed", "converted"]);

/** Takes these rows out of the folder's numbering, so that review entries, their mail copies and the history stay. */
function setAside(tx: DbOrTx, which: SQL | undefined): void {
  tx.update(mailInboxMessages)
    // updatedAt is when the entry was finished, for the history
    .set({ uidValidity: sql`${GONE} || ${mailInboxMessages.id}`, updatedAt: sql`${mailInboxMessages.updatedAt}` })
    .where(and(isKept, which))
    .run();
}

/** The row's UID belongs to another mail now. */
function dropRow(tx: DbOrTx, row: MessageRow): void {
  setAside(tx, eq(mailInboxMessages.id, row.id));
  tx.delete(mailInboxMessages).where(and(eq(mailInboxMessages.id, row.id), not(isKept))).run();
}

/** The same mail was read again under another numbering: its new result replaces an old review entry. */
function dropOldReviews(tx: DbOrTx, mailId: number, uidValidity: string): void {
  const linked = tx.select({ id: mailLinks.messageId }).from(mailLinks).where(and(eq(mailLinks.mailId, mailId), isNotNull(mailLinks.messageId)));
  tx.delete(mailInboxMessages)
    .where(and(inArray(mailInboxMessages.id, linked), ne(mailInboxMessages.uidValidity, uidValidity)))
    .run();
}

function isSameAccount(cfg: ConfigRow | null, account: { host: string; username: string }): boolean {
  return cfg?.host === account.host && cfg.username === account.username;
}

function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  // the issues' messages never repeat the input, which holds the password
  if (!parsed.success) throw new HTTPException(400, { message: `Ungültige Eingabe: ${parsed.error.issues[0]?.message ?? ""}` });
  return parsed.data;
}

/**
 * What the mail belongs to, looked up in the transaction that links it: the user may have converted or dismissed the
 * item since addInboxFile answered. A string is the reason why there is nothing to link.
 */
function currentTarget(tx: DbOrTx, file: AddFileResult): MailLinkTarget | string {
  let expenseId = file.kind === "duplicate" && file.cause === "expense" ? file.expenseId : null;
  if (expenseId == null) {
    const item = file.item && tx.select().from(receiptInboxItems).where(eq(receiptInboxItems.id, file.item.id)).get();
    if (!item) return "Beleg ist nicht mehr im Eingang";
    if (item.status === "dismissed") return "Beleg wurde bereits verworfen";
    if (item.status !== "converted") return { inboxItemId: item.id };
    expenseId = item.expenseId;
  }
  const expense = expenseId != null && tx.select({ id: expenses.id }).from(expenses).where(eq(expenses.id, expenseId)).get();
  return expense ? { expenseId: expense.id } : "Beleg war schon übernommen, die Ausgabe dazu wurde aber gelöscht";
}

function hasExpense(tx: DbOrTx, sha256: string): boolean {
  return !!tx
    .select({ id: mailLinks.id })
    .from(mailLinks)
    .innerJoin(mails, eq(mails.id, mailLinks.mailId))
    .where(and(eq(mails.sha256, sha256), isNotNull(mailLinks.expenseId)))
    .get();
}

/**
 * Finishes the open reviews among `ids` and drops their links to mail copies: ticked off, or turned into `expenseId`.
 * Sender and subject stay for the history. Returns the count.
 */
export function finishReviews(tx: DbOrTx, ids: number[], expenseId: number | null = null): number {
  const rows = tx
    .update(mailInboxMessages)
    .set({ status: expenseId === null ? "reviewed" : "converted", reason: "", expenseId })
    .where(and(inArray(mailInboxMessages.id, ids), eq(mailInboxMessages.status, "review")))
    .returning({ id: mailInboxMessages.id })
    .all();
  unlinkMails(tx, rows.map((r) => ({ messageId: r.id })));
  return rows.length;
}

export function countOpenReviews(db: DbOrTx): number {
  return db.select({ n: count() }).from(mailInboxMessages).where(eq(mailInboxMessages.status, "review")).get()?.n ?? 0;
}

const MAIL_INBOX_KEY = Symbol.for("nesev.mailInbox");

/** The process-wide instance (one per server; survives `bun --hot` reloads). */
export function getMailInbox(db: DbOrTx): MailInbox {
  const g = globalThis as { [MAIL_INBOX_KEY]?: MailInbox };
  return (g[MAIL_INBOX_KEY] ??= new MailInbox(db));
}

/** Server start (main.ts): fetch periodically. A hot reload finds the instance running and starts no second timer. */
export function startMailInbox(db: DbOrTx): void {
  getMailInbox(db).start();
}

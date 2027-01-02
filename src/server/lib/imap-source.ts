import { ImapFlow } from "imapflow";
import { MAIL_IMAP_PORT } from "../../shared/mail-inbox";

// Reading a mailbox over IMAP. The only module that knows imapflow. Strictly read-only (EXAMINE, BODY.PEEK).

export interface ImapAccount {
  host: string;
  username: string;
  password: string;
}

export interface ImapFolder {
  /** as the server lists it; what openFolder() takes */
  path: string;
  inbox: boolean;
}

export interface ImapFolderState {
  uidValidity: string;
  /** number of mails when the folder was opened */
  exists: number;
}

export interface ImapMessageInfo {
  uid: number;
  /** ISO timestamp the server received the mail; "" if it gave none */
  internalDate: string;
  /** as reported, approximate (some servers report 5-15 % too little) */
  size: number;
}

/** One connection. Every method throws ImapError; a refusal is never reported as "nothing there". */
export interface ImapSession {
  listFolders(): Promise<ImapFolder[]>;
  /** opens the folder read-only */
  openFolder(path: string): Promise<ImapFolderState>;
  /** all mails of the open folder, by UID; may be fewer than `exists` if the server's answer was incomplete */
  listMessages(): Promise<ImapMessageInfo[]>;
  /** the complete mail; null only if a search confirms that it is no longer in the folder */
  fetchSource(uid: number): Promise<Uint8Array | null>;
  /** logs out; never throws */
  close(): Promise<void>;
}

/**
 * - "auth": login refused (don't retry on your own), "unavailable": refused for now (retry later)
 * - "folder": the folder doesn't exist, "tls": certificate or encryption problem
 * - "network" | "timeout" | "aborted": connection problems, "protocol": unusable answer or a refused command
 */
export type ImapErrorKind = "auth" | "unavailable" | "folder" | "tls" | "network" | "timeout" | "aborted" | "protocol";

/** `message` is our own German text, never the server's. */
export class ImapError extends Error {
  constructor(
    readonly kind: ImapErrorKind,
    message: string,
    /** "unavailable" at the login, but the server wasn't clear about it: may also be the password, so don't retry without end */
    readonly unclear = false,
  ) {
    super(message);
    this.name = "ImapError";
  }
}

export type ImapConnect = (account: ImapAccount, opts?: { signal?: AbortSignal }) => Promise<ImapSession>;

const MB = 1024 * 1024;
// Well above the 50 MB a mail may have: the size a server reports beforehand isn't exact.
const MAX_LITERAL_BYTES = 75 * MB;
const CONNECT_TIMEOUT_MS = 15_000;
const GREETING_TIMEOUT_MS = 10_000;
/** Without any traffic for this long the connection is given up, also between two commands. */
const SOCKET_TIMEOUT_MS = 60_000;
const LOGOUT_TIMEOUT_MS = 3_000;

/** A plain DNS name: no scheme, port, path or IP address (the last label starts with a letter). */
export function isImapHostname(host: string): boolean {
  return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i.test(host);
}

// ---- errors ----
// imapflow's errors carry server text and the user name, so they are never passed on (not even as `cause`).

const MESSAGES: Record<ImapErrorKind, string> = {
  auth: "Der Mailserver hat die Anmeldung abgelehnt. Bitte Benutzername und Passwort prüfen (viele Anbieter verlangen ein App-Passwort).",
  unavailable: "Der Mailserver nimmt gerade keine Anfragen an. Bitte später erneut versuchen.",
  folder: "Der Ordner wurde im Postfach nicht gefunden oder lässt sich nicht öffnen.",
  tls: "Keine sichere Verbindung zum Mailserver möglich: Das Zertifikat oder die Verschlüsselung passt nicht. Bitte den Servernamen prüfen.",
  network: "Keine Verbindung zum Mailserver oder die Verbindung wurde unterbrochen. Bitte Servername und Internetverbindung prüfen.",
  timeout: "Der Mailserver hat nicht rechtzeitig geantwortet.",
  aborted: "Der Abruf wurde abgebrochen.",
  protocol: "Der Mailserver hat eine Anfrage abgelehnt oder unverständlich geantwortet.",
};

const imapError = (kind: ImapErrorKind, message = MESSAGES[kind]) => new ImapError(kind, message);

/** Response codes (RFC 5530) that mean "not now", also as the answer to a login with the right password. */
const RETRY_LATER = new Set(["UNAVAILABLE", "INUSE", "LIMIT"]);

/** What a server says about a problem of its own or about too many connections, whole phrases only. */
const SERVER_PROBLEM = new RegExp(
  [
    String.raw`\btoo many (?:(?:simultaneous|concurrent|open|active|imap) ){0,3}(?:connections|sessions)\b`,
    String.raw`\bmaximum number of connections\b`,
    String.raw`\b(?:temporary|internal) (?:(?:authentication|login|server|system) )?(?:failure|problem|error)\b`,
    String.raw`\b(?:service|server|system|backend) (?:is )?(?:temporarily|currently) (?:unavailable|busy|overloaded)\b`,
    String.raw`\bserver error\b`,
  ].join("|"),
  "gi",
);
/** Words about the login data, a refusal or a lock (English and German): then it is the password, whatever else is said. */
const ABOUT_LOGIN_DATA =
  /pass|credential|user ?name|\bwrong|invalid|incorrect|fail|reject|den(?:y|ied)|refus|attempt|unsuccess|logins|lock|\bbann?(?:ed)?\b|suspend|disabl|deactivat|restrict|froze|expire|\bPIN\b|kennwort|zugangsdaten|benutzer|falsch|fehlgeschlagen|ungültig|gesperrt|abgelehnt/i;

/**
 * A login refused for now although the password may be right. Strict on purpose: a wrong password must not be tried
 * again, every try can lock the account. "clear" = the server says so with a response code.
 */
function refusedForNow(e: RawError): "clear" | "unclear" | null {
  const code = e.serverResponseCode ?? "";
  // INUSE is about the mailbox, its text may well speak of a lock
  if (code === "INUSE") return "clear";
  const text = e.responseText ?? "";
  // Gmail ends every refusal with "(Failure)"
  const rest = text.replace(/\(failure\)\s*$/i, "").replace(SERVER_PROBLEM, " ");
  if (ABOUT_LOGIN_DATA.test(rest)) return null;
  if (RETRY_LATER.has(code)) return "clear";
  // any other code says what it is; ALERT only that the text is meant for the user
  if (code && code !== "ALERT" && code !== "SERVERBUG") return null;
  return text.search(SERVER_PROBLEM) !== -1 ? "unclear" : null;
}

const TIMEOUT_CODES = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "ETIMEOUT", "ETIMEDOUT"]);
const NETWORK_CODES = new Set([
  ...["NoConnection", "EConnectionClosed", "StateLogout", "ClosedAfterConnectTLS", "ClosedAfterConnectText"],
  ...["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"],
]);
const TOO_LARGE_CODES = new Set(["LiteralTooLarge", "ResponseTooLarge", "LineTooLarge"]);

/** The fields imapflow and node set on their errors. */
interface RawError {
  code?: unknown;
  authenticationFailed?: boolean;
  serverResponseCode?: string;
  /** the server's text, without the code */
  responseText?: string;
  responseStatus?: string;
  executedCommand?: string;
}

function toImapError(err: unknown): ImapError {
  if (err instanceof ImapError) return err;
  const e = (err ?? {}) as RawError;
  const code = typeof e.code === "string" ? e.code : "";
  if (code === "ETHROTTLE") return imapError("unavailable");
  if (e.authenticationFailed) {
    const forNow = refusedForNow(e);
    return forNow ? new ImapError("unavailable", MESSAGES.unavailable, forNow === "unclear") : imapError("auth");
  }
  if (RETRY_LATER.has(e.serverResponseCode ?? "")) return imapError("unavailable");
  if (TIMEOUT_CODES.has(code)) return imapError("timeout");
  if (code === "ENOTFOUND") return imapError("network", "Der Mailserver wurde nicht gefunden. Bitte Servername und Internetverbindung prüfen.");
  if (NETWORK_CODES.has(code)) return imapError("network");
  // OpenSSL's verify codes (CERT_HAS_EXPIRED, DEPTH_ZERO_SELF_SIGNED_CERT, UNABLE_TO_GET_ISSUER_CERT, ...)
  if (/^(ERR_TLS|ERR_SSL|EPROTO$|UNABLE_TO_)|CERT|HOSTNAME_MISMATCH/.test(code)) return imapError("tls");
  if (TOO_LARGE_CODES.has(code)) return imapError("protocol", "Die Antwort des Mailservers ist zu groß, vermutlich wegen einer sehr großen Mail.");
  return imapError("protocol");
}

/** Only the refusal of EXAMINE itself says something about the folder; imapflow also sends LIST around it. */
function isMissingFolder(err: unknown): boolean {
  const e = (err ?? {}) as RawError;
  return e.responseStatus === "NO" && /^\S+ EXAMINE\b/.test(e.executedCommand ?? "") && !RETRY_LATER.has(e.serverResponseCode ?? "");
}

// ---- connection ----

/** Only for tests: nothing in nesev passes these from settings, env or the API. */
export interface ImapTestOverrides {
  port?: number;
  /** a certificate to trust instead of the system's */
  ca?: string;
  /** where to connect to; the certificate still has to be valid for account.host */
  address?: string;
  /** replaces all timeouts */
  timeoutMs?: number;
}

export function createImapConnect(test: ImapTestOverrides = {}): ImapConnect {
  return async (account, { signal } = {}) => {
    if (signal?.aborted) throw imapError("aborted");
    if (!isImapHostname(account.host)) throw imapError("network", "Der Servername ist ungültig. Bitte nur den Namen eingeben, z. B. imap.example.com.");
    if (!account.username || !account.password) throw imapError("auth", "Benutzername oder Passwort fehlt.");

    const client = new ImapFlow({
      host: test.address ?? account.host,
      servername: account.host,
      port: test.port ?? MAIL_IMAP_PORT,
      secure: true,
      auth: { user: account.username, pass: account.password },
      // explicit, so that NODE_TLS_REJECT_UNAUTHORIZED=0 can't switch the check off
      tls: { rejectUnauthorized: true, minVersion: "TLSv1.2", ...(test.ca ? { ca: [test.ca] } : {}) },
      logger: false, // stdout belongs to the desktop app and the MCP server
      disableAutoIdle: true,
      disableCompression: true,
      connectionTimeout: test.timeoutMs ?? CONNECT_TIMEOUT_MS,
      greetingTimeout: test.timeoutMs ?? GREETING_TIMEOUT_MS,
      socketTimeout: test.timeoutMs ?? SOCKET_TIMEOUT_MS,
      maxLiteralSize: MAX_LITERAL_BYTES,
      maxResponseSize: MAX_LITERAL_BYTES + MB,
      // imapflow would add its own name, version and the OS
      clientInfo: { name: "nesev", version: "", vendor: "", "support-url": "", os: "", "os-version": "" },
    });

    let dead = false;
    let connectionError: unknown;
    // Without a listener a connection error would end the process. The command it interrupts only
    // rejects with "no connection", so the cause is kept for it.
    client.on("error", (err: unknown) => {
      connectionError ??= err;
    });
    const onAbort = () => client.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    client.on("close", () => {
      dead = true;
      signal?.removeEventListener("abort", onAbort);
    });

    /** Runs one step on the connection; everything it throws becomes an ImapError. */
    const run = async <T>(step: () => Promise<T>): Promise<T> => {
      if (signal?.aborted) throw imapError("aborted");
      // the cause belongs to the command it interrupted, not to later ones
      if (dead) throw imapError("network");
      try {
        return await step();
      } catch (err) {
        if (signal?.aborted) throw imapError("aborted");
        throw toImapError(connectionError ?? err);
      }
    };

    try {
      await run(async () => {
        await client.connect(); // includes the login: one attempt
        if (!client.tls || (client.tls as { authorized?: boolean }).authorized !== true) throw imapError("tls");
      });
    } catch (err) {
      client.close();
      throw err;
    }

    const openBox = () => {
      if (!client.mailbox) throw imapError(dead ? "network" : "protocol");
      return client.mailbox;
    };

    return {
      listFolders: () =>
        run(async () => {
          const folders = await client.list();
          return folders
            .filter((f) => f.path && ![...f.flags].some((flag) => /^\\(noselect|nonexistent)$/i.test(flag)))
            .map((f) => ({ path: f.path, inbox: f.specialUse === "\\Inbox" }));
        }),

      openFolder: (path) =>
        run(async () => {
          const box = await client.mailboxOpen(path, { readOnly: true }).catch((err: unknown) => {
            throw isMissingFolder(err) ? imapError("folder") : err;
          });
          // imapflow sent EXAMINE; readOnly is undefined if the server didn't confirm it, which is fine
          if (box.readOnly === false) {
            client.close();
            throw imapError("protocol", "Der Mailserver hat den Ordner nicht schreibgeschützt geöffnet.");
          }
          if (box.uidValidity === undefined || box.exists === undefined) throw imapError("protocol");
          return { uidValidity: String(box.uidValidity), exists: box.exists };
        }),

      listMessages: () =>
        run(async () => {
          // some servers refuse 1:* in an empty folder
          if (!openBox().exists) return [];
          const found = new Map<number, ImapMessageInfo>();
          for await (const row of client.fetch("1:*", { uid: true, internalDate: true, size: true }, { uid: true })) {
            // a row without a size is a flag change the server mixed in
            if (!row.uid || row.size === undefined) continue;
            const date = row.internalDate instanceof Date ? row.internalDate.toISOString() : "";
            found.set(row.uid, { uid: row.uid, internalDate: date, size: row.size });
          }
          return [...found.values()].sort((a, b) => a.uid - b.uid);
        }),

      fetchSource: (uid) =>
        run(async () => {
          openBox();
          // never with maxLength: a shortened mail would look complete
          const mail = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
          if (mail && mail.source?.length) return mail.source;
          // "nothing" can also be a broken answer: only a search tells whether the mail is gone
          const hits: unknown = await client.search({ uid: String(uid) }, { uid: true, strict: true });
          if (!Array.isArray(hits)) throw imapError("protocol"); // imapflow's answer to a refused search is false
          if (hits.includes(uid)) throw imapError("protocol", "Der Mailserver hat die Mail nicht geliefert.");
          return null;
        }),

      close: async () => {
        if (!dead) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const limit = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, test.timeoutMs ?? LOGOUT_TIMEOUT_MS);
          });
          await Promise.race([client.logout().catch(() => {}), limit]);
          clearTimeout(timer);
        }
        client.close();
      },
    };
  };
}

export const connectImap: ImapConnect = createImapConnect();

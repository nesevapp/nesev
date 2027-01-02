import type { MailFetchResult, MailInboxConfig, MailInboxStatus, MailInboxTestInput } from "@shared/mail-inbox";

// Logic of the settings block "Rechnungen per E-Mail": what is complete, what has changed, when a password is needed.

export interface MailFolder {
  path: string;
  inbox: boolean;
}

export interface MailInboxDraft {
  host: string;
  username: string;
  password: string;
  folder: string;
  sinceDate: string;
}

export interface DraftContext {
  /** null = not set up yet */
  saved: MailInboxConfig | null;
  /** false = the password store has none, null = not known */
  hasPassword: boolean | null;
  /** from the last successful test with exactly these account fields, null = none */
  folders: MailFolder[] | null;
}

export const newDraft = (saved: MailInboxConfig | null, today: string): MailInboxDraft => ({
  host: saved?.host ?? "",
  username: saved?.username ?? "",
  password: "",
  folder: saved?.folder ?? "",
  sinceDate: saved?.sinceDate ?? today,
});

/** Compared the way the server stores them. */
const isSavedAccount = (d: MailInboxDraft, saved: MailInboxConfig | null): boolean =>
  d.host.trim().toLowerCase() === saved?.host && d.username.trim() === saved.username;

export interface DraftState {
  passwordRequired: boolean;
  canTest: boolean;
  /** the folder can't be chosen or saved before "Verbindung testen" */
  needsTest: boolean;
  canSave: boolean;
  /** what saving a change does, "" if there is nothing to say */
  hint: string;
}

export function draftState(d: MailInboxDraft, { saved, hasPassword, folders }: DraftContext): DraftState {
  const sameAccount = isSavedAccount(d, saved);
  const sameFolder = sameAccount && d.folder === saved?.folder;
  const sameStart = d.sinceDate === saved?.sinceDate;
  const passwordRequired = !sameAccount || hasPassword === false;
  const canTest = !!d.host.trim() && !!d.username.trim() && (!!d.password || !passwordRequired);
  const needsTest = !folders && (!sameFolder || !!d.password || passwordRequired);
  const changed = !sameFolder || !sameStart || !!d.password;

  let hint = "";
  if (saved && !sameFolder && d.folder) {
    hint = "nesev liest im neuen Ordner alle Mails ab dem Startdatum. Übernommene Belege und offene Einträge in „Mails prüfen“ bleiben.";
  } else if (saved && sameFolder && !sameStart && d.sinceDate) {
    hint = "Bisher übersprungene Mails werden mit dem neuen Startdatum noch einmal geprüft. Schon gelesene Mails bleiben, wie sie sind.";
  }
  return { passwordRequired, canTest, needsTest, canSave: canTest && !needsTest && changed && !!d.folder && !!d.sinceDate, hint };
}

/** The password only goes along when one was typed: without it the server uses the saved one. */
export const accountInput = (d: MailInboxDraft): MailInboxTestInput => ({
  host: d.host,
  username: d.username,
  ...(d.password ? { password: d.password } : {}),
});

/** The chosen folder if the server still has it, otherwise "" (choose again). */
export const keepFolder = (folder: string, folders: MailFolder[]): string => (folders.some((f) => f.path === folder) ? folder : "");

/** Inbox first, then by name; every word of the search has to occur in the path. */
export function filterFolders(folders: MailFolder[], search: string): MailFolder[] {
  const words = search.toLocaleLowerCase("de").split(/\s+/).filter(Boolean);
  return folders
    .filter((f) => {
      // "Posteingang" also finds an inbox the server calls INBOX
      const text = `${f.path}${f.inbox ? " posteingang" : ""}`.toLocaleLowerCase("de");
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => Number(b.inbox) - Number(a.inbox) || a.path.localeCompare(b.path, "de", { numeric: true }));
}

export const countText = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export interface FetchMessage {
  kind: "success" | "error";
  text: string;
  description?: string;
}

/**
 * Toast after "Jetzt abrufen". null = nothing to report: the fetch was cut off by a change of the settings (paused,
 * removed, saved), which the server doesn't treat as an error; only a complete fetch moves `lastSuccessAt`.
 */
export function fetchMessage(result: MailFetchResult, status: MailInboxStatus, lastSuccessBefore: string | null): FetchMessage | null {
  const news: string[] = [];
  if (result.added) news.push(countText(result.added, "neuer Beleg", "neue Belege"));
  if (result.reviews) news.push(`${countText(result.reviews, "Mail", "Mails")} zu prüfen`);
  const found = news.join(", ");
  if (result.error) return { kind: "error", text: result.error.message, description: found || undefined };
  if (found) return { kind: "success", text: found };
  if (!status.config?.enabled || status.lastSuccessAt === lastSuccessBefore) return null;
  // e.g. receipts that nesev already has
  if (result.mails) return { kind: "success", text: `${countText(result.mails, "Mail", "Mails")} gelesen, keine neuen Belege` };
  return { kind: "success", text: "Keine neuen Mails" };
}

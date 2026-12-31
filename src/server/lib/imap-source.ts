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
  /** as reported, approximate (some report 5-15 % too little) */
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
  ) {
    super(message);
    this.name = "ImapError";
  }
}

export type ImapConnect = (account: ImapAccount, opts?: { signal?: AbortSignal }) => Promise<ImapSession>;

export const connectImap: ImapConnect = async () => {
  throw new Error("not implemented");
};

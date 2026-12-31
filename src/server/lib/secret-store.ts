// The IMAP password: macOS keychain via /usr/bin/security, elsewhere Bun.secrets. Never in the DB, a backup or a log.

/**
 * - "locked": the store did not answer in time (locked keychain, dialog on screen): no automatic retry
 * - "unavailable": there is no usable store on this system
 * - "failed": anything else
 */
export type SecretStoreErrorKind = "locked" | "unavailable" | "failed";

/** `message` is our own German text; it never contains the secret or the store's output. */
export class SecretStoreError extends Error {
  constructor(
    readonly kind: SecretStoreErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "SecretStoreError";
  }
}

export interface SecretStore {
  /** null = no entry */
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  /** a missing entry is fine */
  delete(name: string): Promise<void>;
}

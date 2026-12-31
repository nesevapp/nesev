import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { MAIL_PASSWORD_MAX_LENGTH } from "../../shared/mail-inbox";

// The IMAP password: macOS keychain via /usr/bin/security, elsewhere Bun.secrets. Never in the DB, a backup or a log.
// Not Bun.secrets on macOS: the keychain ties its entries to the exact build, so every update would ask for the login
// password. /usr/bin/security stays the same program.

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

const SERVICE = "app.nesev.imap";
const SECURITY = "/usr/bin/security";
const TIMEOUT_MS = 10_000;

/**
 * Entry name for a mailbox. Bound to the real path of the data dir, host and user: a copy of the data finds no password.
 */
export function mailSecretName(dataDir: string, host: string, username: string): string {
  const parts = [realpathSync.native(dataDir), host.toLowerCase(), username];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A started process. Its stderr is never read: `security` may repeat the whole command there, secret included. */
export interface SecretProcess {
  result: Promise<{ exitCode: number; stdout: string }>;
  kill(): void;
}
export type SecretProcessRunner = (cmd: string[], stdin: string | null) => SecretProcess;

const runProcess: SecretProcessRunner = (cmd, stdin) => {
  const proc = Bun.spawn(cmd, {
    stdin: stdin === null ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "ignore",
  });
  return {
    result: Promise.all([proc.exited, new Response(proc.stdout).text()]).then(([exitCode, stdout]) => ({ exitCode, stdout })),
    kill: () => proc.kill("SIGKILL"),
  };
};

/** The part of Bun.secrets used here. */
export interface SystemSecrets {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string; persist?: "local" | "enterprise" }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
}

export interface SecretStoreOptions {
  platform?: NodeJS.Platform;
  /** macOS */
  spawn?: SecretProcessRunner;
  /** other systems; null = none */
  secrets?: SystemSecrets | null;
  timeoutMs?: number;
}

// Errors are built from these texts only. No `cause` either: it could end up in a log with the secret in it.
const lockedError = () =>
  new SecretStoreError("locked", "Der Passwortspeicher des Systems antwortet nicht oder ist gesperrt. Bitte entsperren und erneut versuchen.");
const unavailableError = () => new SecretStoreError("unavailable", "Auf diesem System ist kein Passwortspeicher verfügbar.");
const failedError = (action: "gelesen" | "gespeichert" | "gelöscht") =>
  new SecretStoreError("failed", `Das Passwort konnte nicht im Passwortspeicher des Systems ${action} werden.`);

function checkValue(value: string): void {
  if (!value) throw new SecretStoreError("failed", "Das Passwort ist leer.");
  if (value.length > MAIL_PASSWORD_MAX_LENGTH) {
    throw new SecretStoreError("failed", `Das Passwort ist zu lang (max. ${MAIL_PASSWORD_MAX_LENGTH} Zeichen).`);
  }
}

/** The name becomes part of a `security -i` command line: nothing that could end the argument or start an option. */
function checkName(name: string): void {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new SecretStoreError("failed", "Ungültiger Name für den Passwortspeicher.");
}

/** Parallel writes fail in the keychain, so all stores of this process share one queue. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

/** No retry after a timeout: macOS leaves its unlock dialog on screen, and every further try would add one. */
async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void = () => {}): Promise<T> {
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(lockedError());
      onTimeout();
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const EXIT_NOT_FOUND = 44;
/** OSStatus & 255: interaction not allowed (locked, no dialog possible), wrong password in the dialog, dialog cancelled */
const EXIT_LOCKED = new Set([36, 51, 128]);

function keychainStore(spawn: SecretProcessRunner, timeoutMs: number): SecretStore {
  async function security(args: string[], stdin: string | null = null) {
    let result: { exitCode: number; stdout: string };
    try {
      const proc = spawn([SECURITY, ...args], stdin);
      result = await withTimeout(proc.result, timeoutMs, () => proc.kill());
    } catch (err) {
      throw err instanceof SecretStoreError ? err : unavailableError();
    }
    if (EXIT_LOCKED.has(result.exitCode)) throw lockedError();
    return result;
  }

  async function read(name: string): Promise<string | null> {
    const { exitCode, stdout } = await security(["find-generic-password", "-s", SERVICE, "-a", name, "-w"]);
    if (exitCode === EXIT_NOT_FOUND) return null;
    const encoded = stdout.trim();
    const value = Buffer.from(encoded, "base64");
    // not written by us, or damaged
    if (exitCode !== 0 || !encoded || value.toString("base64") !== encoded) throw failedError("gelesen");
    return value.toString("utf8");
  }

  return {
    get: (name) =>
      serialized(async () => {
        checkName(name);
        return read(name);
      }),
    set: (name, value) =>
      serialized(async () => {
        checkName(name);
        checkValue(value);
        const encoded = Buffer.from(value, "utf8").toString("base64");
        // -i takes the command from stdin, so the secret never shows up in the process list. Without the newline at the
        // end it exits with 0 and writes nothing, hence also the check by reading back.
        const { exitCode } = await security(["-i"], `add-generic-password -U -s ${SERVICE} -a ${name} -w ${encoded}\n`);
        if (exitCode !== 0 || (await read(name)) !== value) throw failedError("gespeichert");
      }),
    delete: (name) =>
      serialized(async () => {
        checkName(name);
        const { exitCode } = await security(["delete-generic-password", "-s", SERVICE, "-a", name]);
        if (exitCode !== 0 && exitCode !== EXIT_NOT_FOUND) throw failedError("gelöscht");
      }),
  };
}

function systemStore(secrets: SystemSecrets | null, platform: NodeJS.Platform, timeoutMs: number): SecretStore {
  /** Bun reports a missing secret service only as an error of the call itself. */
  function call<T>(fn: (s: SystemSecrets) => Promise<T>): Promise<T> {
    return serialized(async () => {
      if (!secrets) throw unavailableError();
      try {
        return await withTimeout(fn(secrets), timeoutMs);
      } catch (err) {
        throw err instanceof SecretStoreError ? err : unavailableError();
      }
    });
  }
  return {
    get: (name) => call((s) => s.get({ service: SERVICE, name })),
    async set(name, value) {
      checkValue(value); // Bun.secrets takes an empty value as "delete"
      // Windows: the default would roam to the user's other computers
      await call((s) => s.set({ service: SERVICE, name, value, ...(platform === "win32" ? { persist: "local" as const } : {}) }));
    },
    async delete(name) {
      await call((s) => s.delete({ service: SERVICE, name }));
    },
  };
}

export function createSecretStore(opts: SecretStoreOptions = {}): SecretStore {
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  if (platform === "darwin") return keychainStore(opts.spawn ?? runProcess, timeoutMs);
  return systemStore(opts.secrets === undefined ? (Bun.secrets ?? null) : opts.secrets, platform, timeoutMs);
}

/** For tests: same rules for values, nothing leaves the process. */
export class MemorySecretStore implements SecretStore {
  readonly entries = new Map<string, string>();

  async get(name: string): Promise<string | null> {
    return this.entries.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    checkValue(value);
    this.entries.set(name, value);
  }

  async delete(name: string): Promise<void> {
    this.entries.delete(name);
  }
}

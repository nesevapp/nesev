import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { MAIL_MAX_BYTES, type MailInboxConfigInput } from "../../shared/mail-inbox";
import { createTestDb, type Db } from "../db/client";
import { expenses, mailInbox, mailInboxMessages, mailLinks, mails, receiptAnalyses, receiptInboxItems } from "../db/schema";
import { type ImapAccount, type ImapConnect, ImapError, type ImapMessageInfo } from "../lib/imap-source";
import { parseMail } from "../lib/mail-attachments";
import { mailSecretName, MemorySecretStore, SecretStoreError } from "../lib/secret-store";
import { createExpense, deleteExpense, setExpenseAttachment } from "./expenses";
import { finishReviews, getMailInbox, MailInbox, type MailInboxDeps, startMailInbox } from "./mail-inbox";
import { acceptMailAsInvoice } from "./mails";
import { addInboxFile, convertInboxItems, dismissInboxItems, type InboxTimers, listInboxItems } from "./receipt-inbox";

const root = mkdtempSync(join(tmpdir(), "nesev-mail-inbox-test-"));
const started: MailInbox[] = [];
afterEach(() => {
  for (const inbox of started.splice(0)) inbox.stop();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PASSWORD = "geheim-4711-app";
const CONFIG = {
  host: "imap.example.com",
  username: "eva@example.com",
  password: PASSWORD,
  folder: "INBOX/Rechnungen",
  sinceDate: "2026-10-01",
  enabled: true,
} satisfies MailInboxConfigInput;

// --- fakes ---------------------------------------------------------------------------------------

/** Nothing fires unless the test calls `fire`. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  const timers: InboxTimers = {
    setTimeout: (fn, ms) => {
      const own = ++id;
      pending.set(own, { fn: () => (pending.delete(own), fn()), ms });
      return own;
    },
    clearTimeout: (h) => void pending.delete(h as number),
    setInterval: (fn, ms) => (pending.set(++id, { fn, ms }), id),
    clearInterval: (h) => void pending.delete(h as number),
  };
  const fire = (ms: number) => {
    const hits = [...pending.values()].filter((p) => p.ms === ms);
    if (!hits.length) throw new Error(`no timer with ${ms} ms`);
    for (const p of hits) p.fn();
  };
  return { timers, pending, fire };
}

interface FakeMail extends ImapMessageInfo {
  source: Uint8Array;
}

/** A mailbox. `on…` hooks run before the answer, e.g. to throw or to change something in the middle of a fetch. */
class FakeServer {
  password = PASSWORD;
  folders = new Map<string, { uidValidity: string; mails: FakeMail[] }>([[CONFIG.folder, { uidValidity: "2", mails: [] }]]);
  accounts: ImapAccount[] = [];
  open = 0;
  fetched: number[] = [];
  /** what listMessages leaves out */
  hidden = new Set<number>();
  onConnect: () => void | Promise<void> = () => {};
  onFetch: (uid: number, signal?: AbortSignal) => void | Promise<void> = () => {};

  get folder() {
    return this.folders.get(CONFIG.folder)!;
  }

  add(uid: number, source: Uint8Array, over: Partial<ImapMessageInfo> = {}) {
    this.folder.mails.push({ uid, internalDate: "2026-10-05T10:00:00.000Z", size: source.byteLength, source, ...over });
  }

  connect: ImapConnect = async (account, { signal } = {}) => {
    this.accounts.push(account);
    await this.onConnect();
    if (account.password !== this.password) throw new ImapError("auth", "Anmeldung abgelehnt");
    this.open++;
    let current: { uidValidity: string; mails: FakeMail[] } | undefined;
    return {
      listFolders: async () => [...this.folders.keys()].map((path) => ({ path, inbox: false })),
      openFolder: async (path) => {
        current = this.folders.get(path);
        if (!current) throw new ImapError("folder", "Ordner nicht gefunden");
        return { uidValidity: current.uidValidity, exists: current.mails.length };
      },
      listMessages: async () =>
        current!.mails.filter((m) => !this.hidden.has(m.uid)).map(({ uid, internalDate, size }) => ({ uid, internalDate, size })),
      fetchSource: async (uid) => {
        this.fetched.push(uid);
        await this.onFetch(uid, signal);
        if (signal?.aborted) throw new ImapError("aborted", "abgebrochen");
        return current!.mails.find((m) => m.uid === uid)?.source ?? null;
      },
      close: async () => void this.open--,
    };
  };
}

class CountingSecrets extends MemorySecretStore {
  reads = 0;
  fail: SecretStoreError | null = null;
  override async get(name: string) {
    this.reads++;
    if (this.fail) throw this.fail;
    return super.get(name);
  }
  override async delete(name: string) {
    if (this.fail) throw this.fail;
    return super.delete(name);
  }
}

const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n% ${text}\n%%EOF\n`);

interface EmlOptions {
  text?: string;
  subject?: string;
  messageId?: string;
  files?: { name: string; bytes: Uint8Array; type?: string }[];
}

function eml({ subject = "Rechnung Oktober", messageId = "<m1@example.com>", text = "Anbei die Rechnung.", files = [] }: EmlOptions = {}): Uint8Array {
  const lines = [
    "From: Muster Hosting <rechnung@muster.example>",
    "To: eva@example.com",
    `Subject: ${subject}`,
    "Date: Mon, 05 Oct 2026 12:00:00 +0200",
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    text,
  ];
  for (const f of files) {
    lines.push("--b", `Content-Type: ${f.type ?? "application/pdf"}; name="${f.name}"`);
    lines.push(`Content-Disposition: attachment; filename="${f.name}"`, "Content-Transfer-Encoding: base64", "");
    lines.push(Buffer.from(f.bytes).toString("base64"));
  }
  return new TextEncoder().encode([...lines, "--b--", ""].join("\r\n"));
}

const invoice = (text: string, over: EmlOptions = {}) => eml({ files: [{ name: `${text}.pdf`, bytes: pdf(text) }], ...over });

let n = 0;
function setup(deps: MailInboxDeps = {}) {
  const dataDir = join(root, `case-${++n}`);
  mkdirSync(dataDir, { recursive: true });
  const db = createTestDb();
  const server = new FakeServer();
  const secrets = new CountingSecrets();
  const logs: string[] = [];
  /** another one = the server after a restart */
  const create = (more: MailInboxDeps = {}) => {
    const t = fakeTimers();
    const inbox = new MailInbox(db, {
      connect: server.connect,
      secretStore: secrets,
      dataDir,
      timers: t.timers,
      now: () => new Date("2026-10-20T08:00:00Z"),
      log: (m) => logs.push(m),
      ...deps,
      ...more,
    });
    started.push(inbox);
    return { inbox, ...t };
  };
  return { db, dataDir, server, secrets, logs, create };
}

/** Started and configured; the fetch that saving triggers has run. */
async function ready(prepare: (server: FakeServer) => void = () => {}, deps: MailInboxDeps = {}, config: Partial<MailInboxConfigInput> = {}) {
  const s = setup(deps);
  prepare(s.server);
  const c = s.create();
  c.inbox.start();
  await c.inbox.saveConfig({ ...CONFIG, ...config });
  const first = c.inbox.status().running ? await c.inbox.fetchNow() : null;
  return { ...s, ...c, first };
}

const rows = (db: Db) => db.select().from(mailInboxMessages).orderBy(mailInboxMessages.uid).all();
const row = (db: Db, uid: number) => rows(db).find((r) => r.uid === uid)!;
const links = (db: Db) =>
  db
    .select({ item: mailLinks.inboxItemId, expense: mailLinks.expenseId, message: mailLinks.messageId })
    .from(mailLinks)
    .all();
const mailFiles = (dataDir: string) => {
  const dir = join(dataDir, "receipts/mails");
  return existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".eml")) : [];
};
async function rejection(promise: Promise<unknown>): Promise<HTTPException> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HTTPException);
  return err as HTTPException;
}

// --- tests ---------------------------------------------------------------------------------------

describe("lifecycle", () => {
  test("before start() nothing connects, writes or touches the password", async () => {
    const { db, server, secrets, create } = setup();
    const { inbox } = create();
    const calls = [
      () => inbox.testConnection(CONFIG),
      () => inbox.saveConfig(CONFIG),
      () => inbox.setEnabled(true),
      () => inbox.remove(),
      () => inbox.fetchNow(),
      () => inbox.reviewsDone([1]),
      async () => inbox.reviewsRetry([1]),
    ];
    for (const call of calls) expect((await rejection(call())).status).toBe(409);
    expect(server.accounts).toHaveLength(0);
    expect(secrets.reads).toBe(0);
    expect(db.select().from(mailInbox).all()).toHaveLength(0);
    expect(inbox.status()).toMatchObject({ config: null, hasPassword: false, running: false, error: null, reviews: [] });
  });

  test("fetches 10 s after the start, then every 15 minutes; start() twice sets the timers once", async () => {
    const { server, create } = await ready();
    const { inbox, pending, fire } = create();
    inbox.start();
    inbox.start();
    expect([...pending.values()].map((p) => p.ms).sort((a, b) => a - b)).toEqual([10_000, 900_000]);
    const before = server.accounts.length;
    fire(10_000);
    await inbox.fetchNow();
    expect(server.accounts).toHaveLength(before + 1);
    fire(900_000);
    await inbox.fetchNow();
    expect(server.accounts).toHaveLength(before + 2);
    inbox.stop();
    expect(pending.size).toBe(0);
  });

  test("a hot reload finds the running instance", () => {
    const key = Symbol.for("nesev.mailInbox");
    const g = globalThis as { [key]?: MailInbox };
    const before = g[key];
    const { create } = setup();
    const { inbox, pending } = create();
    try {
      g[key] = inbox;
      const db = createTestDb();
      startMailInbox(db);
      startMailInbox(db);
      expect(getMailInbox(db)).toBe(inbox);
      expect(pending.size).toBe(2);
    } finally {
      g[key] = before;
    }
  });

  test("not set up or paused: no connection, no access to the password store", async () => {
    const { server, secrets, create } = setup();
    const a = create();
    a.inbox.start();
    expect(await a.inbox.fetchNow()).toMatchObject({ ran: false, error: null });
    expect(server.accounts).toHaveLength(0);

    await a.inbox.saveConfig({ ...CONFIG, enabled: false });
    const connects = server.accounts.length;
    const b = create(); // after a restart, so that the password isn't in memory
    b.inbox.start();
    b.fire(10_000);
    expect(await b.inbox.fetchNow()).toMatchObject({ ran: false });
    expect(b.inbox.status().hasPassword).toBeNull();
    expect(server.accounts).toHaveLength(connects);
    expect(secrets.reads).toBe(0);
  });

  test("concurrent calls share one run", async () => {
    const { inbox, server } = await ready();
    const before = server.accounts.length;
    const [a, b] = await Promise.all([inbox.fetchNow(), inbox.fetchNow("schedule")]);
    expect(a).toBe(b);
    expect(server.accounts).toHaveLength(before + 1);
    expect(server.open).toBe(0);
  });
});

describe("configuration", () => {
  test("testConnection lists the folders and stores nothing; without a password only for the saved account", async () => {
    const { db, secrets, server, create } = setup();
    const { inbox } = create();
    inbox.start();
    expect(await inbox.testConnection(CONFIG)).toEqual([{ path: "INBOX/Rechnungen", inbox: false }]);
    expect(secrets.entries.size).toBe(0);
    expect(db.select().from(mailInbox).all()).toHaveLength(0);
    const { password: _, ...account } = CONFIG;
    expect((await rejection(inbox.testConnection(account))).status).toBe(400);

    await inbox.saveConfig(CONFIG);
    expect(await inbox.testConnection(account)).toHaveLength(1);
    expect(await inbox.testConnection({ ...account, host: " IMAP.example.com " })).toHaveLength(1);
    const connects = server.accounts.length;
    expect((await rejection(inbox.testConnection({ ...account, username: "max@example.com" }))).status).toBe(400);
    expect((await rejection(inbox.testConnection({ ...account, host: "evil.example.net" }))).status).toBe(400);
    expect(server.accounts).toHaveLength(connects);
  });

  test("invalid input is refused before connecting", async () => {
    const { server, create } = setup();
    const { inbox } = create();
    inbox.start();
    const bad: Partial<MailInboxConfigInput>[] = [
      { host: "https://imap.example.com" },
      { host: "imap.example.com:993" },
      { host: "192.168.1.10" },
      { host: "" },
      { username: " " },
      { username: "a\r\nb" },
      { password: "" },
      { password: "x".repeat(201) },
      { folder: "" },
      { sinceDate: "2026-02-30" },
      { sinceDate: "01.10.2026" },
    ];
    for (const over of bad) expect((await rejection(inbox.saveConfig({ ...CONFIG, ...over }))).status).toBe(400);
    expect(server.accounts).toHaveLength(0);
  });

  test("a refused login or a missing folder changes nothing", async () => {
    const { db, inbox, secrets } = await ready();
    const before = db.select().from(mailInbox).all();
    const entries = [...secrets.entries];
    expect((await rejection(inbox.saveConfig({ ...CONFIG, password: "falsch" }))).status).toBe(422);
    expect((await rejection(inbox.saveConfig({ ...CONFIG, folder: "Weg" }))).message).toBe("Ordner nicht gefunden");
    expect(db.select().from(mailInbox).all()).toEqual(before);
    expect([...secrets.entries]).toEqual(entries);
  });

  test("another account: old password deleted, mails forgotten, open reviews stay with their copies", async () => {
    const { db, dataDir, inbox, secrets } = await ready((s) => {
      s.add(1, invoice("a"));
      s.add(2, eml());
    });
    expect(links(db)).toHaveLength(2);
    await inbox.setEnabled(false);
    await inbox.saveConfig({ ...CONFIG, username: "max@example.com", enabled: false });
    expect([...secrets.entries.keys()]).toEqual([mailSecretName(dataDir, CONFIG.host, "max@example.com")]);
    expect(rows(db).map((r) => r.status)).toEqual(["review"]);
    expect(db.select().from(mailInbox).get()).toMatchObject({ uidValidity: null, lastSuccessAt: null, authFailedAt: null });
    expect(links(db)).toHaveLength(2);
    expect(mailFiles(dataDir)).toHaveLength(2);
  });

  test("another account, but the old password can't be deleted: nothing changes, the new one isn't left behind", async () => {
    const { db, dataDir, inbox, secrets } = await ready();
    const old = mailSecretName(dataDir, CONFIG.host, CONFIG.username);
    const del = spyOn(secrets, "delete").mockImplementationOnce(async () => {
      throw new SecretStoreError("failed", "geht nicht");
    });
    await rejection(inbox.saveConfig({ ...CONFIG, username: "max@example.com" }));
    del.mockRestore();
    expect([...secrets.entries.keys()]).toEqual([old]);
    expect(db.select().from(mailInbox).get()!.username).toBe(CONFIG.username);
  });

  test("folder renamed: an open review stays with its copy, and the same mail read again replaces it", async () => {
    const { db, dataDir, inbox, server } = await ready((s) => {
      s.add(1, eml());
      s.add(2, eml({ subject: "Andere Mail", messageId: "<m2@example.com>" }));
    });
    const [again] = server.folder.mails;
    server.folders.set("Neu", { uidValidity: "2", mails: [again!] });
    const { password: _, ...rest } = CONFIG;
    await inbox.saveConfig({ ...rest, folder: "Neu" });
    await inbox.fetchNow();
    expect(inbox.status().reviews.map((r) => r.subject).sort()).toEqual(["Andere Mail", "Rechnung Oktober"]);
    expect(mailFiles(dataDir)).toHaveLength(2);
    // what is no longer in the folder can't be read again, but isn't lost either
    const gone = inbox.status().reviews.find((r) => r.subject === "Andere Mail")!;
    inbox.reviewsRetry([gone.id]);
    await inbox.fetchNow();
    expect(inbox.status().reviews.find((r) => r.id === gone.id)).toMatchObject({ reason: "Mail ist nicht mehr im Ordner", mailId: gone.mailId });
    await inbox.reviewsDone(inbox.status().reviews.map((r) => r.id));
    expect(mailFiles(dataDir)).toHaveLength(0);
    expect(links(db)).toHaveLength(0);
  });

  test("another folder forgets all mails, another start date only the skipped ones", async () => {
    const { db, inbox, server } = await ready((s) => {
      s.add(1, invoice("alt"), { internalDate: "2026-09-10T10:00:00.000Z" });
      s.add(2, invoice("neu"));
    });
    expect(rows(db).map((r) => r.status)).toEqual(["skipped", "done"]);
    const revision = db.select().from(mailInbox).get()!.revision;

    const { password: _, ...rest } = CONFIG;
    await inbox.saveConfig({ ...rest, sinceDate: "2026-09-01" });
    await inbox.fetchNow();
    expect(rows(db).map((r) => r.status)).toEqual(["done", "done"]);
    expect(server.fetched).toEqual([2, 1]);
    expect(db.select().from(mailInbox).get()!.revision).toBe(revision + 1);

    server.folders.set("Andere", { uidValidity: "2", mails: [] }); // same UIDVALIDITY, as some servers have it
    await inbox.saveConfig({ ...rest, folder: "Andere" });
    await inbox.fetchNow();
    expect(rows(db)).toHaveLength(0);
    expect(listInboxItems(db)).toHaveLength(2);
  });

  test("pausing works without a connection", async () => {
    const { inbox, server } = await ready();
    server.onConnect = () => {
      throw new ImapError("network", "offline");
    };
    const connects = server.accounts.length;
    expect((await inbox.setEnabled(false)).config).toMatchObject({ enabled: false });
    expect(server.accounts).toHaveLength(connects);
  });

  test("remove() deletes password, account and mails; receipts and their mail copies stay", async () => {
    const { db, dataDir, inbox, secrets } = await ready((s) => {
      s.add(1, invoice("a"));
      s.add(2, eml());
    });
    expect(mailFiles(dataDir)).toHaveLength(2);
    expect(await inbox.remove()).toMatchObject({ config: null, hasPassword: false });
    expect(secrets.entries.size).toBe(0);
    expect(rows(db)).toHaveLength(0);
    expect(listInboxItems(db)).toHaveLength(1);
    expect(links(db)).toHaveLength(1);
    expect(mailFiles(dataDir)).toHaveLength(1);
  });

  test("remove() keeps everything while the password store is locked, but works where there is none", async () => {
    const { db, inbox, secrets } = await ready();
    secrets.fail = new SecretStoreError("locked", "gesperrt");
    expect((await rejection(inbox.remove())).message).toBe("gesperrt");
    expect(db.select().from(mailInbox).all()).toHaveLength(1);
    secrets.fail = new SecretStoreError("unavailable", "keiner da");
    expect((await inbox.remove()).config).toBeNull();
  });

  test("a change in the middle of a fetch aborts it, and nothing of it is kept", async () => {
    const { db, inbox, server } = await ready();
    server.add(1, invoice("a"));
    server.folders.set("Andere", { uidValidity: "2", mails: [] });
    let saving: Promise<unknown> | undefined;
    server.onFetch = async () => {
      saving = inbox.saveConfig({ ...CONFIG, folder: "Andere" });
      await Bun.sleep(1); // the abort arrives while the mail is on its way
    };
    const result = await inbox.fetchNow();
    await saving;
    await inbox.fetchNow();
    expect(result).toMatchObject({ added: 0, error: null });
    expect(rows(db)).toHaveLength(0);
    expect(inbox.status()).toMatchObject({ config: { folder: "Andere" }, error: null });
    expect(server.open).toBe(0);
  });

  test("a fetch with an outdated revision discards its result", async () => {
    let db!: Db;
    const s = await ready(undefined, {
      parse: async (source) => {
        db.update(mailInbox).set({ revision: 99 }).run();
        return parseMail(source);
      },
    });
    db = s.db;
    s.server.add(1, invoice("a"));
    expect(await s.inbox.fetchNow()).toMatchObject({ mails: 0, error: null });
    expect(row(db, 1).status).toBe("retry");
    expect(db.select().from(mails).all()).toHaveLength(0);
    expect(mailFiles(s.dataDir)).toHaveLength(0);
  });
});

describe("password", () => {
  test("is read once per process and shows up nowhere", async () => {
    const { db, server, secrets, logs, create } = await ready((s) => s.add(1, eml()));
    const console_ = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { inbox } = create();
      inbox.start();
      await inbox.fetchNow();
      await inbox.fetchNow();
      expect(secrets.reads).toBe(1);
      expect(inbox.status().hasPassword).toBe(true);
      server.password = "anders";
      await inbox.fetchNow();
      server.password = PASSWORD;

      const tables = db.$client.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const seen = [
        ...tables.map(({ name }) => JSON.stringify(db.$client.query(`SELECT * FROM "${name}"`).all())),
        JSON.stringify(inbox.status()),
        JSON.stringify(console_.mock.calls),
        ...logs,
      ].join("\n");
      expect(seen).toContain(CONFIG.username); // it did look at the configuration
      expect(seen).not.toContain(PASSWORD);
    } finally {
      console_.mockRestore();
    }
  });

  test("a refused login is tried once, also after a restart; the button tries once per click", async () => {
    const { db, inbox, server, fire, create } = await ready();
    server.password = "neu";
    const connects = server.accounts.length;
    fire(900_000);
    await inbox.fetchNow();
    expect(server.accounts).toHaveLength(connects + 1);
    expect(db.select().from(mailInbox).get()!.authFailedAt).not.toBeNull();
    expect(inbox.status().error?.kind).toBe("auth");
    expect(await inbox.fetchNow("schedule")).toMatchObject({ ran: false, error: { kind: "auth" } });

    const after = create();
    after.inbox.start();
    after.fire(10_000);
    after.fire(900_000);
    expect(await after.inbox.fetchNow("schedule")).toMatchObject({ ran: false, error: { kind: "auth" } });
    expect(after.inbox.status().error?.kind).toBe("auth");
    expect(server.accounts).toHaveLength(connects + 1);

    expect(await after.inbox.fetchNow()).toMatchObject({ ran: true, error: { kind: "auth" } });
    expect(server.accounts).toHaveLength(connects + 2);

    server.password = PASSWORD;
    expect((await after.inbox.fetchNow()).error).toBeNull();
    expect(after.inbox.status().error).toBeNull();
    expect(await after.inbox.fetchNow("schedule")).toMatchObject({ ran: true, error: null });
  });

  test("refused for now without a clear reason: five tries in a row, then it waits for the user", async () => {
    const { inbox, server, create } = await ready();
    const refuse = (unclear: boolean) => () => {
      throw new ImapError("unavailable", "gerade nicht", unclear);
    };
    const kinds = async (times: number) => {
      const seen: (string | undefined)[] = [];
      for (let i = 0; i < times; i++) seen.push((await inbox.fetchNow("schedule")).error?.kind);
      return seen;
    };
    server.onConnect = refuse(true);
    expect(await kinds(4)).toEqual(Array(4).fill("unavailable"));
    server.onConnect = () => {};
    expect(await kinds(1)).toEqual([undefined]); // a login starts the count again
    server.onConnect = refuse(true);
    const connects = server.accounts.length;
    expect(await kinds(7)).toEqual([...Array(4).fill("unavailable"), ...Array(3).fill("auth")]);
    expect(server.accounts).toHaveLength(connects + 5);
    const after = create();
    after.inbox.start();
    expect(await after.inbox.fetchNow("schedule")).toMatchObject({ ran: false, error: { kind: "auth" } });
    server.onConnect = () => {};
    expect((await inbox.fetchNow()).error).toBeNull();
    expect((await inbox.fetchNow("schedule")).ran).toBe(true);

    server.onConnect = refuse(false); // the server said so itself: no limit
    expect(await kinds(8)).toEqual(Array(8).fill("unavailable"));
  });

  test("a new password lifts the block", async () => {
    const { inbox, server } = await ready();
    server.password = "neu";
    await inbox.fetchNow();
    await inbox.saveConfig({ ...CONFIG, password: "neu" });
    expect(await inbox.fetchNow("schedule")).toMatchObject({ ran: true, error: null });
  });

  for (const kind of ["locked", "unavailable"] as const) {
    test(`password store ${kind}: no automatic retry`, async () => {
      const { create, secrets, server } = await ready();
      secrets.fail = new SecretStoreError(kind, "Speicher");
      const { inbox } = create();
      inbox.start();
      const connects = server.accounts.length;
      expect((await inbox.fetchNow("schedule")).error?.kind).toBe(`secret-${kind}`);
      expect(await inbox.fetchNow("schedule")).toMatchObject({ ran: false, error: { kind: `secret-${kind}` } });
      expect(secrets.reads).toBe(1);
      expect(server.accounts).toHaveLength(connects);
      secrets.fail = null;
      expect((await inbox.fetchNow()).error).toBeNull();
      expect((await inbox.fetchNow("schedule")).ran).toBe(true);
    });
  }

  test("missing password (e.g. a copied data folder): no automatic retry", async () => {
    const { create, secrets, server } = await ready();
    secrets.entries.clear();
    const { inbox } = create();
    inbox.start();
    const connects = server.accounts.length;
    expect((await inbox.fetchNow("schedule")).error?.kind).toBe("password");
    expect(inbox.status().hasPassword).toBe(false);
    expect((await inbox.fetchNow("schedule")).ran).toBe(false);
    expect(secrets.reads).toBe(1);
    expect(server.accounts).toHaveLength(connects);
  });

  test("a network error is retried on schedule", async () => {
    const { inbox, server } = await ready();
    server.onConnect = () => {
      throw new ImapError("network", "offline");
    };
    expect((await inbox.fetchNow("schedule")).error).toEqual({ kind: "network", message: "offline" });
    server.onConnect = () => {};
    expect(await inbox.fetchNow("schedule")).toMatchObject({ ran: true, error: null });
    expect(inbox.status().error).toBeNull();
  });
});

describe("which mails are read", () => {
  test("the start date is a day in Vienna: 00:30 on it counts, although UTC is still the day before", async () => {
    const { db, server } = await ready((s) => {
      s.add(1, invoice("vor"), { internalDate: "2026-09-30T21:59:59.000Z" });
      s.add(2, invoice("nach"), { internalDate: "2026-09-30T22:30:00.000Z" });
      s.add(3, invoice("ohne-datum"), { internalDate: "" });
    });
    expect(rows(db).map((r) => r.status)).toEqual(["skipped", "done", "done"]);
    expect(server.fetched).toEqual([2, 3]);
  });

  test("an old mail moved into the folder later is taken", async () => {
    const { db, inbox, server } = await ready((s) => s.add(1, invoice("a")));
    server.add(2, invoice("alt"), { internalDate: "2025-01-02T10:00:00.000Z" });
    expect(await inbox.fetchNow()).toMatchObject({ mails: 1, added: 1 });
    expect(row(db, 2).status).toBe("done");
  });

  test("nothing is read twice", async () => {
    const { inbox, server } = await ready((s) => s.add(1, invoice("a")));
    expect(await inbox.fetchNow()).toMatchObject({ ran: true, mails: 0 });
    expect(server.fetched).toEqual([1]);
  });

  test("the server reports another size for a known mail: still the same mail", async () => {
    const { db, inbox, server } = await ready((s) => {
      s.add(1, invoice("a"));
      s.add(2, invoice("alt"), { internalDate: "2026-09-10T10:00:00.000Z" });
    });
    for (const mail of server.folder.mails) mail.size += 100;
    expect(await inbox.fetchNow()).toMatchObject({ ran: true, mails: 0, error: null });
    expect(server.fetched).toEqual([1]);
    expect(rows(db).map((r) => r.status)).toEqual(["done", "skipped"]);
  });

  test("folder deleted and created again with the same UIDVALIDITY and UIDs from 1: new mails, not known ones", async () => {
    const { db, dataDir, inbox, server } = await ready((s) => {
      s.add(1, invoice("a"));
      s.add(2, eml());
    });
    expect(row(db, 2).status).toBe("review");
    server.folder.mails = [];
    server.add(1, invoice("b"), { internalDate: "2026-10-18T09:00:00.000Z" });
    server.add(2, invoice("c"), { internalDate: "2026-10-18T09:05:00.000Z" });
    expect(await inbox.fetchNow()).toMatchObject({ mails: 2, added: 2 });
    expect(rows(db).filter((r) => r.uidValidity === "2").map((r) => r.status)).toEqual(["done", "done"]);
    // the old mail is gone from the server: its review entry and copy are all that is left
    expect(inbox.status().reviews).toMatchObject([{ subject: "Rechnung Oktober" }]);
    expect(links(db).filter((l) => l.message !== null)).toHaveLength(1);
    expect(mailFiles(dataDir)).toHaveLength(4);
  });

  test("new UIDVALIDITY: the start date counts again, receipts don't come twice", async () => {
    const { db, inbox, server } = await ready((s) => {
      s.add(1, invoice("alt"), { internalDate: "2026-09-10T10:00:00.000Z" });
      s.add(2, invoice("neu"));
    });
    server.folder.uidValidity = "3";
    expect(await inbox.fetchNow()).toMatchObject({ mails: 1, added: 0, error: null });
    const current = rows(db).filter((r) => r.uidValidity === "3");
    expect(current.map((r) => r.status)).toEqual(["skipped", "done"]);
    expect(inbox.status().counts.skipped).toBe(1); // not once per numbering
    expect(listInboxItems(db)).toHaveLength(1);
  });

  test("first time with an incomplete list: error, nothing marked; the next complete one counts", async () => {
    const { db, first, inbox, server } = await ready((s) => {
      s.add(1, invoice("alt"), { internalDate: "2026-09-10T10:00:00.000Z" });
      s.add(2, invoice("neu"));
      s.hidden.add(1);
    });
    expect(first?.error?.kind).toBe("protocol");
    expect(rows(db)).toHaveLength(0);
    expect(db.select().from(mailInbox).get()).toMatchObject({ uidValidity: null, lastSuccessAt: null });
    server.hidden.clear();
    expect((await inbox.fetchNow()).error).toBeNull();
    expect(rows(db).map((r) => r.status)).toEqual(["skipped", "done"]);
  });

  test("a later incomplete list: what is there is taken, but it is no success", async () => {
    const { db, inbox, server } = await ready();
    db.update(mailInbox).set({ lastSuccessAt: "2026-10-01T00:00:00.000Z" }).run();
    server.add(1, invoice("a"));
    server.add(2, invoice("b"));
    server.hidden.add(1);
    expect(await inbox.fetchNow()).toMatchObject({ added: 1, error: { kind: "protocol" } });
    expect(rows(db).map((r) => r.uid)).toEqual([2]);
    expect(inbox.status().lastSuccessAt).toBe("2026-10-01T00:00:00.000Z");
    server.hidden.clear();
    expect(await inbox.fetchNow()).toMatchObject({ added: 1, error: null });
    expect(inbox.status().lastSuccessAt).toBe("2026-10-20T08:00:00.000Z");
  });

  test("time limit: the rest follows next time", async () => {
    const { db, inbox, server, fire } = await ready();
    for (const uid of [1, 2, 3]) server.add(uid, invoice(`t${uid}`));
    server.onFetch = (uid) => {
      if (uid === 2) fire(600_000);
    };
    const result = await inbox.fetchNow();
    expect(result).toMatchObject({ added: 1, error: { kind: "timeout" } });
    expect(rows(db).map((r) => [r.uid, r.status])).toEqual([[1, "done"], [2, "retry"]]);
    server.onFetch = () => {};
    expect(await inbox.fetchNow()).toMatchObject({ added: 2, error: null });
    expect(server.fetched).toEqual([1, 2, 3, 2]);
  });
});

describe("attempts", () => {
  test("time limit while a receipt is being stored: that mail is finished, the next one keeps its attempts", async () => {
    let atLimit = () => {};
    const { db, inbox, server, fire } = await ready(undefined, {
      addFile: async (...args) => {
        atLimit();
        return addInboxFile(...args);
      },
    });
    server.add(1, invoice("a"));
    server.add(2, invoice("b"));
    atLimit = () => fire(600_000);
    expect(await inbox.fetchNow()).toMatchObject({ added: 1, error: { kind: "timeout" } });
    expect(rows(db).map((r) => [r.uid, r.status])).toEqual([[1, "done"]]);
  });

  test("an unreadable mail: three attempts, then the review list with its copy; the others are handled", async () => {
    const parse: MailInboxDeps["parse"] = async (source) => {
      if (new TextDecoder().decode(source).includes("Subject: kaputt")) throw new Error("bad mail");
      return parseMail(source);
    };
    const { db, dataDir, inbox, server } = await ready(
      (s) => {
        s.add(1, invoice("x", { subject: "kaputt" }));
        s.add(2, invoice("a"));
      },
      { parse },
    );
    expect(rows(db).map((r) => [r.status, r.attempts])).toEqual([["retry", 1], ["done", 1]]);
    expect(inbox.status()).toMatchObject({ error: null, lastSuccessAt: "2026-10-20T08:00:00.000Z", counts: { retry: 1 } });
    server.add(3, invoice("b"));
    await inbox.fetchNow();
    expect(server.fetched).toEqual([1, 2, 3, 1]); // new mails first
    expect(await inbox.fetchNow()).toMatchObject({ reviews: 1 });
    expect(row(db, 1)).toMatchObject({ status: "review", attempts: 3, reason: "Mail konnte nicht gelesen werden" });
    expect(inbox.status().reviews[0]!.mailId).not.toBeNull();
    expect(mailFiles(dataDir)).toHaveLength(3);
    await inbox.fetchNow();
    expect(server.fetched).toHaveLength(5);
  });

  test("a mail that breaks the connection ends the run, isn't tried a fourth time, and lets the others through", async () => {
    const { db, inbox, server } = await ready();
    server.add(1, invoice("a"));
    server.add(2, invoice("b"));
    server.onFetch = (uid) => {
      if (uid === 1) throw new ImapError("network", "Verbindung unterbrochen");
    };
    expect((await inbox.fetchNow()).error?.kind).toBe("network");
    expect(rows(db).map((r) => [r.uid, r.status, r.attempts])).toEqual([[1, "retry", 1]]);
    expect((await inbox.fetchNow()).added).toBe(1);
    expect((await inbox.fetchNow()).error?.kind).toBe("network");
    expect(row(db, 1)).toMatchObject({ status: "retry", attempts: 3 });
    expect(await inbox.fetchNow()).toMatchObject({ reviews: 1, error: null });
    expect(row(db, 1)).toMatchObject({ status: "review", reason: "Mail konnte nicht gelesen werden" });
    expect(server.fetched).toEqual([1, 2, 1, 1]);
  });

  test("a receipt that is refused: the others of the mail are kept, the third attempt goes to review", async () => {
    const addFile: typeof addInboxFile = async (db, input, opts) => {
      if (input.name === "defekt.pdf") throw new HTTPException(422, { message: "nicht lesbar" });
      return addInboxFile(db, input, opts);
    };
    const { db, inbox } = await ready(
      (s) => s.add(1, eml({ files: [{ name: "defekt.pdf", bytes: pdf("x") }, { name: "gut.pdf", bytes: pdf("y") }] })),
      { addFile },
    );
    expect(row(db, 1).status).toBe("retry");
    await inbox.fetchNow();
    await inbox.fetchNow();
    expect(row(db, 1)).toMatchObject({ status: "review", reason: "„defekt.pdf“: nicht lesbar", subject: "Rechnung Oktober" });
    expect(listInboxItems(db)).toHaveLength(1);
    expect(links(db)).toHaveLength(2);
  });

  test("a full disk ends the run instead of using up the attempts of all mails", async () => {
    let full = true;
    const { db, inbox, logs } = await ready(
      (s) => {
        for (const uid of [1, 2, 3]) s.add(uid, invoice(`d${uid}`));
      },
      {
        addFile: async (db, input, opts) => {
          if (full) throw Object.assign(new Error("ENOSPC: Rechnung Oktober"), { code: "ENOSPC" });
          return addInboxFile(db, input, opts);
        },
      },
    );
    expect(inbox.status().error?.kind).toBe("internal");
    expect(rows(db).map((r) => [r.uid, r.attempts])).toEqual([[1, 1]]);
    expect(inbox.status().lastSuccessAt).toBeNull();
    full = false;
    expect(await inbox.fetchNow()).toMatchObject({ added: 3, error: null });
    expect(logs.join("\n")).toContain("ENOSPC");
    expect(logs.join("\n")).not.toContain("Rechnung Oktober");
  });

  test("too large: review without a download", async () => {
    const { db, server } = await ready((s) => s.add(1, invoice("a"), { size: MAIL_MAX_BYTES + 1 }));
    expect(server.fetched).toHaveLength(0);
    expect(row(db, 1)).toMatchObject({ status: "review", reason: "Mail ist zu groß (max. 50 MB)" });
  });

  test("a mail that disappeared since the list was made is forgotten, and read should it come back", async () => {
    const { db, inbox, server } = await ready();
    server.add(1, invoice("a"));
    server.onFetch = () => void (server.folder.mails = []);
    expect(await inbox.fetchNow()).toMatchObject({ mails: 0, reviews: 0, error: null });
    expect(rows(db)).toHaveLength(0);
    server.onFetch = () => {};
    server.add(1, invoice("a"));
    expect(await inbox.fetchNow()).toMatchObject({ added: 1 });
  });

  test("a mail waiting for its next attempt that is no longer in the folder goes to review", async () => {
    const { db, inbox, server } = await ready();
    server.add(1, invoice("a"));
    server.onFetch = () => {
      throw new ImapError("network", "weg");
    };
    await inbox.fetchNow();
    server.folder.mails = [];
    await inbox.fetchNow();
    expect(row(db, 1)).toMatchObject({ status: "review", reason: "Mail ist nicht mehr im Ordner" });
  });

  test("new UIDVALIDITY while mails wait without a copy: the same mail is simply read again, one that is gone goes to review", async () => {
    const { db, inbox, server } = await ready();
    const brokenOff = () => {
      throw new ImapError("network", "weg");
    };
    server.add(1, invoice("a"));
    server.onFetch = brokenOff;
    await inbox.fetchNow();
    server.add(2, invoice("bb"));
    await inbox.fetchNow();
    // arrived before the start date, moved in later: it will be skipped under the new numbering, so the user has to know
    server.add(3, invoice("ccc"), { internalDate: "2026-08-05T10:00:00.000Z" });
    await inbox.fetchNow();
    expect(rows(db).map((r) => r.status)).toEqual(["retry", "retry", "retry"]);

    server.onFetch = () => {};
    server.folder.uidValidity = "3";
    server.folder.mails = server.folder.mails.filter((m) => m.uid !== 2).map((m) => ({ ...m, uid: m.uid + 10 }));
    expect(await inbox.fetchNow()).toMatchObject({ added: 1, reviews: 2, error: null });
    expect(rows(db).map((r) => [r.uid, r.status])).toEqual([
      [2, "review"],
      [3, "review"],
      [11, "done"],
      [13, "skipped"],
    ]);
  });

  test("a mail with a refused receipt that leaves the folder: review with sender, subject and copy", async () => {
    const { db, dataDir, inbox, server } = await ready((s) => s.add(1, invoice("a")), {
      addFile: async () => {
        throw new HTTPException(422, { message: "nicht lesbar" });
      },
    });
    expect(row(db, 1)).toMatchObject({ status: "retry", attempts: 1 });
    expect(mailFiles(dataDir)).toHaveLength(1);
    server.folder.mails = [];
    expect(await inbox.fetchNow()).toMatchObject({ reviews: 1, error: null });
    expect(inbox.status().reviews).toMatchObject([{ subject: "Rechnung Oktober", reason: "Mail ist nicht mehr im Ordner" }]);
    expect(inbox.status().reviews[0]!.mailId).not.toBeNull();
  });

  test("crash before storing: read again after the restart", async () => {
    const { db, dataDir, server, create } = await ready();
    server.add(1, invoice("a"));
    const crashed = create({ addFile: () => new Promise(() => {}) }); // never comes back
    crashed.inbox.start();
    void crashed.inbox.fetchNow();
    while (!server.fetched.length) await Bun.sleep(1);
    expect(row(db, 1)).toMatchObject({ status: "retry", attempts: 1 });

    const { inbox } = create();
    inbox.start();
    expect(await inbox.fetchNow()).toMatchObject({ added: 1, error: null });
    expect(row(db, 1)).toMatchObject({ status: "done", attempts: 2 });
    expect(links(db)).toHaveLength(1);
    expect(mailFiles(dataDir)).toHaveLength(1);
  });

  test("crash after storing the receipt: no second one, and it gets its mail", async () => {
    const { db, server, create } = await ready();
    server.add(1, invoice("a"));
    let stored = false;
    const crashed = create({
      addFile: async (...args) => {
        await addInboxFile(...args);
        stored = true;
        return new Promise(() => {});
      },
    });
    crashed.inbox.start();
    void crashed.inbox.fetchNow();
    while (!stored) await Bun.sleep(1);

    const { inbox } = create();
    inbox.start();
    expect(await inbox.fetchNow()).toMatchObject({ mails: 1, added: 0, error: null });
    const items = listInboxItems(db);
    expect(items).toHaveLength(1);
    expect(links(db)).toEqual([{ item: items[0]!.id, expense: null, message: null }]);
  });
});

describe("what becomes of a mail", () => {
  test("receipts go to the inbox with an unchanged copy of the mail; no analysis, no expense", async () => {
    const source = invoice("a");
    const { db, dataDir, first, logs } = await ready((s) => s.add(1, source));
    expect(first).toEqual({ ran: true, mails: 1, added: 1, reviews: 0, error: null });
    const [item] = listInboxItems(db);
    expect(item).toMatchObject({ fileName: "a.pdf", status: "new" });
    expect(links(db)).toEqual([{ item: item!.id, expense: null, message: null }]);
    const [mail] = db.select().from(mails).all();
    expect(mail).toMatchObject({ messageId: "<m1@example.com>", subject: "Rechnung Oktober", sender: "Muster Hosting <rechnung@muster.example>" });
    expect(readFileSync(join(dataDir, mail!.storedPath)).equals(source)).toBe(true);
    // only mails to review carry sender and subject here
    expect(row(db, 1)).toMatchObject({ status: "done", sender: "", subject: "", sentAt: null, reason: "" });
    expect(db.select().from(expenses).all()).toHaveLength(0);
    expect(db.select().from(receiptAnalyses).all()).toHaveLength(0);
    expect(logs.join("\n")).not.toMatch(/Rechnung Oktober|muster\.example|a\.pdf|eva@/);
  });

  test("two mails with the same Message-ID are two mails", async () => {
    const { db } = await ready((s) => {
      s.add(1, invoice("a"));
      s.add(2, invoice("b"));
    });
    expect(listInboxItems(db)).toHaveLength(2);
    expect(db.select().from(mails).all()).toHaveLength(2);
  });

  test("no receipt or something left over: review list, newest first, with the copy", async () => {
    const { db, inbox } = await ready((s) => {
      s.add(1, eml());
      const files = [{ name: "a.pdf", bytes: pdf("a") }, { name: "daten.zip", bytes: new Uint8Array([80, 75, 3, 4]), type: "application/zip" }];
      s.add(2, eml({ files, subject: "Mit ZIP" }), { internalDate: "2026-10-06T10:00:00.000Z" });
    });
    const { reviews, counts } = inbox.status();
    expect(reviews.map((r) => r.subject)).toEqual(["Mit ZIP", "Rechnung Oktober"]);
    expect(reviews[0]!.reason).toContain("daten.zip");
    expect(reviews[1]).toMatchObject({
      reason: "Kein Beleg im Anhang",
      sender: "Muster Hosting <rechnung@muster.example>",
      sentAt: "2026-10-05T10:00:00.000Z",
      receivedAt: "2026-10-05T10:00:00.000Z",
    });
    expect(reviews.every((r) => r.mailId !== null)).toBe(true);
    expect(counts).toEqual({ retry: 0, skipped: 0, done: 0, review: 2, reviewed: 0, converted: 0 });
    expect(listInboxItems(db)).toHaveLength(1);
    expect(links(db)).toHaveLength(3);
  });

  test("a payment confirmation: the invoice is missing, a later reading doesn't undo what the user decided", async () => {
    const text = "Danke! Gesamt: 24,00 EUR\nDeine Rechnungen findest du jederzeit in deinem Kundenkonto.";
    const { db, inbox } = await ready((s) => s.add(1, eml({ subject: "Danke", text })));
    const [review] = inbox.status().reviews;
    expect(review).toMatchObject({ invoiceMissing: true, reason: expect.stringContaining("Rechnung fehlt") });
    acceptMailAsInvoice(db, review!.mailId!);
    expect(inbox.status().reviews[0]!.invoiceMissing).toBe(false);
    inbox.reviewsRetry([review!.id]);
    await inbox.fetchNow();
    expect(inbox.status().reviews).toMatchObject([{ invoiceMissing: false }]);
  });

  test("duplicates: linked to the open item, the converted item's expense or the expense that has the file", async () => {
    const { db, dataDir, inbox, server } = await ready();
    const add = (text: string) => addInboxFile(db, { name: `${text}.pdf`, bytes: pdf(text) }, { dataDir });
    const open = await add("offen");
    const taken = await add("uebernommen");
    const [converted] = await convertInboxItems(db, [taken.item!.id], dataDir);
    const manual = createExpense(db, {});
    await setExpenseAttachment(db, manual.id, new File([Buffer.from(pdf("manuell"))], "manuell.pdf", { type: "application/pdf" }), dataDir);
    ["offen", "uebernommen", "manuell"].forEach((text, i) => server.add(i + 1, invoice(text)));

    expect(await inbox.fetchNow()).toMatchObject({ mails: 3, added: 0, reviews: 0 });
    expect(links(db)).toEqual([
      { item: open.item!.id, expense: null, message: null },
      { item: null, expense: converted!.id, message: null },
      { item: null, expense: manual.id, message: null },
    ]);
  });

  test("dismissed before, or converted and the expense deleted: review with the reason, nothing comes back", async () => {
    const { db, dataDir, inbox, server } = await ready();
    const dismissed = await addInboxFile(db, { name: "a.pdf", bytes: pdf("a") }, { dataDir });
    await dismissInboxItems(db, [dismissed.item!.id], dataDir);
    const taken = await addInboxFile(db, { name: "b.pdf", bytes: pdf("b") }, { dataDir });
    const [expense] = await convertInboxItems(db, [taken.item!.id], dataDir);
    await deleteExpense(db, expense!.id, dataDir);
    server.add(1, invoice("a"));
    server.add(2, invoice("b"));
    expect(await inbox.fetchNow()).toMatchObject({ added: 0, reviews: 2 });
    expect(row(db, 1).reason).toBe("Beleg wurde bereits verworfen");
    expect(row(db, 2).reason).toBe("Beleg war schon übernommen, die Ausgabe dazu wurde aber gelöscht");
    expect(listInboxItems(db)).toHaveLength(0);
    expect(links(db).every((l) => l.message !== null)).toBe(true);
  });

  test("an item converted or dismissed while its mail is still being handled", async () => {
    let act: (id: number) => Promise<unknown> = async () => {};
    const { db, dataDir, inbox, server } = await ready(undefined, {
      addFile: async (db, input, opts) => {
        const result = await addInboxFile(db, input, opts);
        await act(result.item!.id);
        return result;
      },
    });
    act = (id) => convertInboxItems(db, [id], dataDir);
    server.add(1, invoice("a"));
    await inbox.fetchNow();
    const [expense] = db.select().from(expenses).all();
    expect(row(db, 1).status).toBe("done");
    expect(links(db)).toEqual([{ item: null, expense: expense!.id, message: null }]);

    act = (id) => dismissInboxItems(db, [id], dataDir);
    server.add(2, invoice("b"));
    await inbox.fetchNow();
    expect(row(db, 2)).toMatchObject({ status: "review", reason: "Beleg wurde bereits verworfen" });
  });
});

describe("review list", () => {
  test("done: ticked off, the copy goes unless a receipt needs it", async () => {
    const { db, dataDir, inbox } = await ready((s) => {
      s.add(1, eml());
      s.add(2, eml({ files: [{ name: "a.pdf", bytes: pdf("a") }, { name: "b.zip", bytes: new Uint8Array([80, 75, 3, 4]) }] }));
    });
    const ids = inbox.status().reviews.map((r) => r.id);
    expect(ids).toHaveLength(2);
    expect(await inbox.reviewsDone([...ids, 999])).toBe(2);
    expect(rows(db).map((r) => [r.status, r.subject])).toEqual([["reviewed", "Rechnung Oktober"], ["reviewed", "Rechnung Oktober"]]);
    expect(links(db)).toEqual([{ item: listInboxItems(db)[0]!.id, expense: null, message: null }]);
    expect(mailFiles(dataDir)).toHaveLength(1);
    expect(await inbox.reviewsDone(ids)).toBe(0);
    expect(await inbox.fetchNow()).toMatchObject({ mails: 0 });
  });

  test("an expense was made from the mail itself: read again in another folder, it is done and not offered again", async () => {
    const { db, inbox, server } = await ready((s) => s.add(1, eml()));
    const [review] = inbox.status().reviews;
    const expense = createExpense(db, {});
    db.transaction((tx) => {
      tx.insert(mailLinks).values({ mailId: review!.mailId!, expenseId: expense.id }).run();
      finishReviews(tx, [review!.id], expense.id);
    });
    server.folders.set("Neu", { uidValidity: "2", mails: server.folder.mails });
    const { password: _, ...rest } = CONFIG;
    await inbox.saveConfig({ ...rest, folder: "Neu" });
    await inbox.fetchNow();
    expect(server.fetched).toEqual([1, 1]);
    expect(rows(db).map((r) => r.status).sort()).toEqual(["converted", "done"]);
    expect(links(db)).toEqual([{ item: null, expense: expense.id, message: null }]);
  });

  test("the history outlives another folder with its dates, and goes with the account", async () => {
    const { db, inbox, server } = await ready((s) => (s.add(1, eml({ subject: "Newsletter" })), s.add(2, invoice("a"))));
    await inbox.reviewsDone(inbox.status().reviews.map((r) => r.id));
    const finished = "2026-10-05T12:00:00.000Z";
    db.update(mailInboxMessages).set({ updatedAt: finished }).where(eq(mailInboxMessages.status, "reviewed")).run();
    server.folders.set("Neu", { uidValidity: "2", mails: [] });
    const { password: _, ...rest } = CONFIG;
    await inbox.saveConfig({ ...rest, folder: "Neu" });
    expect(rows(db)).toMatchObject([{ status: "reviewed", subject: "Newsletter", updatedAt: finished }]);
    expect(rows(db)[0]!.uidValidity).toStartWith("gone-");
    await inbox.remove();
    expect(rows(db)).toEqual([]);
  });

  test("retry: read again right away with fresh attempts", async () => {
    let broken = true;
    const { db, inbox, server } = await ready((s) => s.add(1, invoice("a")), {
      parse: async (source) => {
        if (broken) throw new Error("bad");
        return parseMail(source);
      },
    });
    await inbox.fetchNow();
    await inbox.fetchNow();
    expect(row(db, 1).status).toBe("review");
    broken = false;
    expect(inbox.reviewsRetry([row(db, 1).id])).toBe(1);
    expect(inbox.status().running).toBe(true);
    await inbox.fetchNow();
    expect(row(db, 1)).toMatchObject({ status: "done", attempts: 1, reason: "" });
    expect(db.select().from(mails).get()).toMatchObject({ subject: "Rechnung Oktober", messageId: "<m1@example.com>" });
    expect(links(db)).toEqual([{ item: listInboxItems(db)[0]!.id, expense: null, message: null }]);
    expect(server.fetched).toHaveLength(4);
  });

  test("retry during a fetch: another one follows", async () => {
    const { db, inbox, server } = await ready((s) => s.add(1, eml()));
    server.add(2, invoice("b"));
    server.onFetch = (uid) => {
      if (uid === 2) inbox.reviewsRetry([row(db, 1).id]);
    };
    await inbox.fetchNow();
    await Bun.sleep(0);
    if (inbox.status().running) await inbox.fetchNow();
    expect(server.fetched).toEqual([1, 2, 1]);
    expect(row(db, 1)).toMatchObject({ status: "review", attempts: 1 });
  });

  test("retry of a mail that left the folder: back on the list, its copy is kept", async () => {
    const { db, dataDir, inbox, server } = await ready((s) => s.add(1, eml()));
    server.folder.mails = [];
    inbox.reviewsRetry([row(db, 1).id]);
    await inbox.fetchNow();
    expect(inbox.status().reviews).toMatchObject([{ subject: "Rechnung Oktober", reason: "Mail ist nicht mehr im Ordner" }]);
    expect(inbox.status().reviews[0]!.mailId).not.toBeNull();
    expect(mailFiles(dataDir)).toHaveLength(1);
  });

  test("retry while paused is refused", async () => {
    const { db, inbox } = await ready((s) => s.add(1, eml()));
    await inbox.setEnabled(false);
    expect(() => inbox.reviewsRetry([row(db, 1).id])).toThrow(HTTPException);
    expect(row(db, 1).status).toBe("review");
  });
});

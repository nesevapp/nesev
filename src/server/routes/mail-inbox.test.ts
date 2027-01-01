import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { sameTimeZone } from "../../mcp/test/client";
import type { MailInboxStatus, MailRef } from "../../shared/mail-inbox";
import { createDb } from "../db/client";
import { mails } from "../db/schema";
import { startImapServer, TEST_HOST, type TestServerOptions } from "../lib/imap-test/server";
import { PROJECT_ROOT } from "../lib/paths";
import { restoreIntoEmptyDir } from "../services/restore";

// The routes of the mail inbox in the real app (a subprocess, see lib/imap-test/app-server.ts) against the TLS test
// server, and that the password shows up nowhere.

const root = mkdtempSync(join(tmpdir(), "nesev-mail-routes-test-"));
const cleanups: (() => unknown)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
  rmSync(root, { recursive: true, force: true });
});

interface Answer {
  status: number;
  text: string;
  /** checked field by field */
  body: any;
}

let n = 0;
/** `imapPort` undefined = without the mail service */
async function startApp({ imapPort, dataDir = join(root, `data-${++n}`) }: { imapPort?: number; dataDir?: string } = {}) {
  const configDir = join(root, `config-${++n}`);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configDir);
  const proc = Bun.spawn([process.execPath, "src/server/lib/imap-test/app-server.ts", ...(imapPort ? [String(imapPort)] : [])], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...sameTimeZone(), NESEV_DATA_DIR: dataDir, NESEV_CONFIG_DIR: configDir, NESEV_API_URL: "http://127.0.0.1:9" },
    stdout: "pipe",
    stderr: "pipe",
  });
  let log = "";
  const ready = Promise.withResolvers<number>();
  const collect = async (stream: ReadableStream<Uint8Array>, onText = () => {}) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      log += decoder.decode(chunk, { stream: true });
      onText();
    }
  };
  const output = Promise.all([
    collect(proc.stdout, () => {
      const port = /^(\d+)\n/m.exec(log)?.[1];
      if (port) ready.resolve(Number(port));
    }),
    collect(proc.stderr),
  ]).then(() => ready.reject(new Error(`the app ended: ${log}`)));
  ready.promise.catch(() => {});
  const stop = async () => {
    proc.kill();
    await proc.exited;
    await output;
    return log;
  };
  cleanups.push(stop);
  const base = `http://127.0.0.1:${await ready.promise}/api`;

  /** everything the API ever answered, headers included */
  const answers: string[] = [];
  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    answers.push(JSON.stringify([...res.headers]) + text);
    return { status: res.status, text, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null };
  };
  const get = async (path: string) => (await request("GET", path)).body;
  return { dataDir, configDir, base, request, get, answers, stop };
}

const USER = "eva@example.com";
const PASSWORD = "Geheim-4711-Kennwort";
const FOLDER = "Rechnungen";
const ACCOUNT = { host: TEST_HOST, username: USER, password: PASSWORD };
const CONFIG = { ...ACCOUNT, folder: FOLDER, sinceDate: "2026-10-01", enabled: true };

const pdf = (text: string) => `%PDF-1.4\n% ${text}\n%%EOF\n`;

function eml(subject: string, files: string[] = []): string {
  const parts = files.flatMap((name) => [
    ...["--b", `Content-Type: application/pdf; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`],
    ...["Content-Transfer-Encoding: base64", "", Buffer.from(pdf(name)).toString("base64")],
  ]);
  return [
    ...["From: Muster Cloud <billing@muster.example>", `To: ${USER}`, `Subject: ${subject}`, "Date: Mon, 05 Oct 2026 12:00:00 +0200"],
    ...[`Message-ID: <${subject.replaceAll(" ", "-")}@muster.example>`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', ""],
    ...["--b", "Content-Type: text/plain", "", "Betrag: 9,99 Euro", ...parts, "--b--", ""],
  ].join("\r\n");
}

const TWO_FILES = eml("Your invoice", ["invoice.pdf", "receipt.pdf"]);
const NO_FILE = eml("Deine Rechnung");

async function startMailServer() {
  const options: TestServerOptions = {
    user: USER,
    password: PASSWORD,
    folders: { INBOX: { mails: [] }, [FOLDER]: { mails: [{ uid: 1, raw: TWO_FILES }, { uid: 2, raw: NO_FILE }] } },
  };
  const server = await startImapServer(options);
  cleanups.push(() => server.stop());
  return Object.assign(server, { options });
}

/** Every writing route with input it accepts. */
const WRITES: [method: string, path: string, body?: unknown][] = [
  ["POST", "/test", ACCOUNT],
  ["PUT", "/", CONFIG],
  ["POST", "/enabled", { enabled: true }],
  ["POST", "/fetch"],
  ["DELETE", "/"],
  ["POST", "/reviews/done", { ids: [1] }],
  ["POST", "/reviews/retry", { ids: [1] }],
  ["POST", "/reviews/:id/expense"],
];
const url = (path: string) => `/mail-inbox${path === "/" ? "" : path.replace(":id", "1")}`;

test("WRITES lists every writing route", () => {
  const source = readFileSync(join(import.meta.dir, "mail-inbox.ts"), "utf8");
  const routes = [...source.matchAll(/^\s*\.(post|put|patch|delete)\(\s*"([^"]+)"/gm)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`);
  expect(WRITES.map(([method, path]) => `${method} ${path}`).sort()).toEqual(routes.sort());
});

describe("without the mail service (as in the MCP process)", () => {
  test("the status is available, every writing route answers 409", async () => {
    const app = await startApp();
    expect(await app.get("/mail-inbox")).toMatchObject({ config: null, hasPassword: false, running: false, error: null, reviews: [] });
    for (const [method, path, body] of WRITES) {
      const res = await app.request(method, url(path), body);
      expect({ path, status: res.status, error: res.body.error }).toEqual({ path, status: 409, error: "Der Mail-Abruf ist nur in der laufenden nesev-App verfügbar" });
      expect(res.text).not.toContain(PASSWORD);
    }
    expect((await app.get("/mail-inbox")).config).toBeNull();
    expect(await app.get("/receipt-inbox/count")).toEqual({ count: 0, items: 0, reviews: 0 });
  }, 30_000);
});

describe("requests that are refused", () => {
  test("invalid input is a 400 that doesn't repeat it, and no connection is made", async () => {
    const server = await startMailServer();
    const app = await startApp({ imapPort: server.port });
    const X = "MARKER-0815";
    const bad: [method: string, path: string, body: unknown][] = [
      ["PUT", "/", { ...CONFIG, password: X.repeat(30) }],
      ["PUT", "/", { ...CONFIG, password: { value: X } }],
      ["PUT", "/", { ...CONFIG, password: X, username: `${X}\r\nA1 LOGOUT` }],
      ["PUT", "/", { ...CONFIG, password: X, folder: `${X}\n` }],
      ["PUT", "/", { ...CONFIG, password: X, sinceDate: X }],
      ["PUT", "/", { ...CONFIG, password: X, enabled: X }],
      ["PUT", "/", { password: X }],
      ["PUT", "/", `{"password":"${X}"`],
      ["POST", "/test", { ...ACCOUNT, password: X, host: `https://${X}.example.com` }],
      ["POST", "/test", { ...ACCOUNT, password: X, host: "192.168.1.10" }],
      ["POST", "/test", { ...ACCOUNT, password: X.repeat(30) }],
      ["POST", "/enabled", { enabled: X }],
      ["POST", "/reviews/done", { ids: [X] }],
      ["POST", "/reviews/retry", { ids: [] }],
    ];
    for (const [method, path, body] of bad) {
      const res = await app.request(method, url(path), body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(res.text.toUpperCase()).not.toContain(X);
    }
    expect((await app.request("POST", "/mail-inbox/reviews/abc/expense")).status).toBe(400);
    expect((await app.request("POST", "/mail-inbox/reviews/0/expense")).status).toBe(400);
    expect(server.connections).toBe(0);
    expect((await app.get("/mail-inbox")).config).toBeNull();
    expect((await app.stop()).toUpperCase()).not.toContain(X);
  }, 30_000);

  test("the origin guard: no other site can write, no other host name can read", async () => {
    const server = await startMailServer();
    const app = await startApp({ imapPort: server.port });
    const foreign: Record<string, string>[] = [{ Origin: "https://evil.example" }, { Origin: "null" }, { "Sec-Fetch-Site": "cross-site" }, { Host: "evil.example" }];
    for (const [method, path, body] of WRITES) {
      for (const headers of foreign) {
        const res = await app.request(method, url(path), body, headers);
        expect({ path, headers, status: res.status }).toEqual({ path, headers, status: 403 });
      }
    }
    for (const path of ["/mail-inbox", "/receipt-inbox", "/receipt-inbox/count"]) {
      expect((await app.request("GET", path, undefined, { Host: "evil.example" })).status).toBe(403);
    }
    expect(server.connections).toBe(0);
    expect((await app.request("POST", "/mail-inbox/test", ACCOUNT, { Origin: app.base.replace("/api", "") })).status).toBe(200);
  }, 30_000);
});

/** Plain, percent-encoded, and in base64 at any of the three offsets, e.g. inside AUTHENTICATE PLAIN. */
function spellings(secret: string): string[] {
  const inside = [0, 1, 2].map((pad) => {
    const all = Buffer.concat([Buffer.alloc(pad), Buffer.from(secret)]);
    // without the characters that also depend on the neighbouring bytes
    return all.toString("base64").slice(pad ? 4 : 0, Math.floor(all.length / 3) * 4);
  });
  return [...new Set([secret, encodeURIComponent(secret), Buffer.from(secret).toString("hex"), ...inside])];
}

const contains = (haystack: string | Uint8Array, needles: string[]) => {
  const bytes = Buffer.from(haystack as Uint8Array);
  return needles.filter((needle) => bytes.includes(needle));
};

/** relative path → content */
function filesIn(dir: string): Map<string, Buffer> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return new Map(files.map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name))]));
}

test("spellings() finds the password in what an IMAP login sends", () => {
  for (const user of ["a", "ab", "abc"]) {
    const sent = Buffer.from(`\0${user}\0${PASSWORD}`).toString("base64");
    expect(contains(sent, spellings(PASSWORD))).toHaveLength(1);
  }
  expect(contains("nothing here", spellings(PASSWORD))).toEqual([]);
});

test("set up, fetch, review list, backup and restore: the receipts arrive, the password stays inside", async () => {
  const server = await startMailServer();
  const app = await startApp({ imapPort: server.port });
  const WRONG = "Falsch-0815-Kennwort";

  // --- set up ---
  const tested = await app.request("POST", "/mail-inbox/test", ACCOUNT);
  expect(tested.body.folders.map((f: { path: string }) => f.path).sort()).toEqual(["INBOX", FOLDER]);
  expect((await app.request("POST", "/mail-inbox/test", { ...ACCOUNT, password: WRONG })).status).toBe(422);
  expect((await app.request("PUT", "/mail-inbox", { ...CONFIG, password: WRONG })).status).toBe(422);
  const saved = await app.request("PUT", "/mail-inbox", CONFIG);
  expect(saved.status).toBe(200);
  const { password: _, ...shown } = CONFIG;
  expect(saved.body.config).toEqual({ host: shown.host, username: shown.username, folder: shown.folder, sinceDate: shown.sinceDate, enabled: true });
  expect(saved.body.hasPassword).toBe(true);

  // --- fetch: saving started one, this joins it or finds nothing new ---
  const fetched = await app.request("POST", "/mail-inbox/fetch");
  expect(fetched.body.result).toMatchObject({ ran: true, error: null });
  const status: MailInboxStatus = await app.get("/mail-inbox");
  expect(status).toMatchObject({ hasPassword: true, error: null, counts: { done: 1, review: 1, retry: 0 } });
  expect(status.lastSuccessAt).toBeString();
  expect(status.reviews).toMatchObject([{ reason: "Kein Beleg im Anhang", sender: "Muster Cloud <billing@muster.example>", subject: "Deine Rechnung" }]);

  // --- the inbox shows where the receipts come from ---
  const items: { fileName: string; mails: MailRef[] }[] = await app.get("/receipt-inbox");
  expect(items.map((i) => i.fileName).sort()).toEqual(["invoice.pdf", "receipt.pdf"]);
  expect(items[0]!.mails).toEqual([
    { id: expect.any(Number), sender: "Muster Cloud <billing@muster.example>", subject: "Your invoice", sentAt: "2026-10-05T10:00:00.000Z", invoiceMissing: false },
  ]);
  expect(items[1]!.mails).toEqual(items[0]!.mails);
  expect(await app.get("/receipt-inbox/count")).toEqual({ count: 3, items: 2, reviews: 1 });
  expect(await app.get("/receipt-inbox?status=all")).toHaveLength(2);

  // --- review list ---
  const review = status.reviews[0]!;
  const retried = await app.request("POST", "/mail-inbox/reviews/retry", { ids: [review.id] });
  expect(retried.body).toEqual({ retried: 1 });
  await app.request("POST", "/mail-inbox/fetch");
  expect((await app.get("/mail-inbox")).reviews).toHaveLength(1);
  const created = await app.request("POST", `/mail-inbox/reviews/${review.id}/expense`);
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ supplierName: "Muster Cloud", description: "Deine Rechnung", issueDate: "2026-10-05", lines: [], mails: [{ subject: "Deine Rechnung" }] });
  expect((await app.request("POST", `/mail-inbox/reviews/${review.id}/expense`)).status).toBe(409);
  expect((await app.request("POST", "/mail-inbox/reviews/9999/expense")).status).toBe(404);
  expect((await app.request("POST", "/mail-inbox/reviews/done", { ids: [review.id] })).body).toEqual({ done: 0 });
  expect(await app.get("/receipt-inbox/count")).toEqual({ count: 2, items: 2, reviews: 0 });
  expect((await app.get(`/expenses/${created.body.id}`)).mails).toHaveLength(1);

  // --- the password was changed at the provider, then back; paused ---
  server.options.password = "Neu-1234-Kennwort";
  expect((await app.request("POST", "/mail-inbox/fetch")).body).toMatchObject({ result: { error: { kind: "auth" } }, status: { error: { kind: "auth" } } });
  server.options.password = PASSWORD;
  expect((await app.request("POST", "/mail-inbox/fetch")).body).toMatchObject({ result: { error: null }, status: { error: null } });
  expect((await app.request("POST", "/mail-inbox/enabled", { enabled: false })).body.config.enabled).toBe(false);
  expect((await app.request("POST", "/mail-inbox/fetch")).body.result).toMatchObject({ ran: false });

  // --- what else could give it away ---
  for (const path of ["/settings", "/expenses", "/export/backups", "/search?q=imap"]) await app.get(path);
  const res = await fetch(`${app.base}/export/backup`);
  expect(res.status).toBe(200);
  const zip = await res.bytes();
  const entries = unzipSync(zip);
  const needles = [...spellings(PASSWORD), ...spellings(WRONG)];
  expect(app.answers.length).toBeGreaterThan(15);
  for (const answer of app.answers) expect(contains(answer, needles)).toEqual([]);
  expect(contains(zip, needles)).toEqual([]);
  for (const [name, bytes] of Object.entries(entries)) expect({ name, found: contains(bytes, needles) }).toEqual({ name, found: [] });
  // while the app runs, so that the WAL is there too
  const files = filesIn(app.dataDir);
  expect([...files.keys()]).toContain("nesev.db");
  for (const [name, bytes] of [...files, ...filesIn(app.configDir)]) expect({ name, found: contains(bytes, needles) }).toEqual({ name, found: [] });
  const log = await app.stop();
  expect(log).toContain("nesev Mail-Abruf");
  expect(contains(log, [...needles, USER, "muster.example", "Rechnung"])).toEqual([]);

  // --- the mails survive backup and restore, byte for byte ---
  const originals = [TWO_FILES, NO_FILE].sort();
  const inZip = Object.keys(entries).filter((name) => name.endsWith(".eml"));
  expect(inZip.map((name) => Buffer.from(entries[name]!).toString()).sort()).toEqual(originals);
  const restored = join(root, "restored");
  restoreIntoEmptyDir(restored, zip);
  const db = createDb(join(restored, "nesev.db"));
  const rows = db.select().from(mails).all();
  db.$client.close();
  expect(rows.map((r) => readFileSync(join(restored, r.storedPath), "utf8")).sort()).toEqual(originals);

  const again = await startApp({ imapPort: server.port, dataDir: restored });
  expect((await again.get("/receipt-inbox")).map((i: { mails: MailRef[] }) => i.mails.length)).toEqual([1, 1]);
  expect((await again.get(`/expenses/${created.body.id}`)).mails).toHaveLength(1);
  // the copy of the data has the account but not its password
  const before = server.connections;
  await again.request("POST", "/mail-inbox/enabled", { enabled: true });
  expect((await again.request("POST", "/mail-inbox/fetch")).body.result.error).toMatchObject({ kind: "password" });
  expect(server.connections).toBe(before);
}, 60_000);

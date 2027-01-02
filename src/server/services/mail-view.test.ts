import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb, createTestDb, type Db, runMigrations } from "../db/client";
import { mails } from "../db/schema";
import { MAIL_CSP } from "../lib/mail-html";
import { PROJECT_ROOT } from "../lib/paths";
import { SANDBOX_CSP } from "../lib/static";
import { createExpense } from "./expenses";
import { mailEmlResponse, mailHtmlResponse, viewMail } from "./mail-view";
import { linkMail, type MailMeta, writeMailFile } from "./mails";

const root = mkdtempSync(join(tmpdir(), "nesev-mail-view-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PNG = Buffer.from("\x89PNG\r\n\x1a\nabc", "latin1");
const NO_META: MailMeta = { messageId: "", sender: "", subject: "", sentAt: null };
const META: MailMeta = { messageId: "<1@example.com>", sender: "Muster GmbH <rechnung@example.com>", subject: "Rechnung 17", sentAt: "2026-10-05T08:00:00.000Z" };

const HEADERS = "From: Muster GmbH <rechnung@example.com>\r\nTo: Büro <a@example.com>, b@example.com\r\nSubject: Rechnung 17\r\nDate: Mon, 5 Oct 2026 10:00:00 +0200\r\nMIME-Version: 1.0\r\n";
const plain = (body: string) => Buffer.from(`${HEADERS}Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`);
const part = (headers: string, body: string | Buffer) => `--b\r\n${headers}\r\n\r\n${typeof body === "string" ? body : body.toString("base64")}\r\n`;
const html = (body: string) => Buffer.from(`${HEADERS}Content-Type: text/html; charset=utf-8\r\n\r\n${body}`);
const FULL = Buffer.from(
  `${HEADERS}Content-Type: multipart/mixed; boundary=b\r\n\r\n` +
    "--b\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n" +
    part("Content-Type: text/plain; charset=utf-8", "Grüße\r\n\r\nanbei die Rechnung").replace("--b", "--a") +
    part("Content-Type: text/html; charset=utf-8", '<p>Hallo</p><img src="cid:logo"><script>alert(1)</script>').replace("--b", "--a") +
    "--a--\r\n" +
    part("Content-Type: image/png; name=logo.png\r\nContent-Disposition: inline\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64", PNG) +
    part('Content-Type: application/pdf\r\nContent-Disposition: attachment; filename="../Rechnung 17.pdf"\r\nContent-Transfer-Encoding: base64', Buffer.from("%PDF-1.4")) +
    part("Content-Type: message/rfc822\r\nContent-Disposition: attachment", "Subject: Alt\r\n\r\nText") +
    "--b--\r\n",
);

let count = 0;
async function setup(bytes: Uint8Array, meta = META, db: Db = createTestDb()) {
  const dir = join(root, String(++count));
  const file = await writeMailFile(db, bytes, null, dir);
  const id = linkMail(db, file, meta, [{ expenseId: createExpense(db, { supplierName: "Muster GmbH" }).id }]);
  return { db, dir, id, path: join(dir, file.storedPath) };
}
/** [status, message] */
const errorOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => null,
    (err: HTTPException) => [err.status, err.message],
  );

describe("viewMail", () => {
  test("text, recipients and attachments; images of the HTML text aren't attachments", async () => {
    const { db, dir, id } = await setup(FULL);
    expect(await viewMail(db, id, dir)).toEqual({
      id,
      sender: META.sender,
      subject: META.subject,
      sentAt: META.sentAt,
      invoiceMissing: false,
      to: "Büro <a@example.com>, b@example.com",
      text: "Grüße\n\nanbei die Rechnung",
      hasHtml: true,
      attachments: [
        { name: "Rechnung 17.pdf", mimeType: "application/pdf", sizeBytes: 8 },
        { name: "Weitergeleitete Mail", mimeType: "message/rfc822", sizeBytes: 20 },
      ],
      sizeBytes: FULL.byteLength,
    });
  });

  test("text or HTML only; sender, subject and date from the mail if the row has none", async () => {
    const text = await setup(plain("Hallo\u202e\u0007\tWelt"), NO_META);
    expect(await viewMail(text.db, text.id, text.dir)).toMatchObject({ sender: META.sender, subject: "Rechnung 17", sentAt: META.sentAt, text: "Hallo\tWelt", hasHtml: false });
    const page = await setup(html("<p>Hallo</p>"));
    expect(await viewMail(page.db, page.id, page.dir)).toMatchObject({ text: "", hasHtml: true, attachments: [] });
  });

  test("long text is cut", async () => {
    const { db, dir, id } = await setup(plain("Zeile\r\n".repeat(100_000)));
    const { text } = await viewMail(db, id, dir);
    expect(text.length).toBeLessThan(200_100);
    expect(text).toEndWith("… (gekürzt)");
  });

  test("unreadable mail: what the row knows, no error", async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from(`X-A: ${"x".repeat(3 * 1024 * 1024)}\r\n\r\nText`)]) {
      const { db, dir, id } = await setup(bytes);
      expect(await viewMail(db, id, dir)).toEqual({ id, sender: META.sender, subject: META.subject, sentAt: META.sentAt, invoiceMissing: false, to: "", text: "", hasHtml: false, attachments: [], sizeBytes: bytes.byteLength });
      expect(await errorOf(mailHtmlResponse(db, id, dir))).toEqual([404, "Diese Mail hat keine HTML-Version"]);
      expect((await mailEmlResponse(db, id, dir)).status).toBe(200);
    }
  });

  test("404: unknown mail, missing file, path outside the data dir", async () => {
    const { db, dir, id, path } = await setup(FULL);
    for (const fn of [viewMail, mailHtmlResponse, mailEmlResponse]) expect(await errorOf(fn(db, 999, dir))).toEqual([404, "Mail nicht gefunden"]);
    rmSync(path);
    const gone = [404, "Die gespeicherte Mail fehlt im Datenordner"];
    for (const fn of [viewMail, mailHtmlResponse, mailEmlResponse]) expect(await errorOf(fn(db, id, dir))).toEqual(gone);
    writeFileSync(join(root, "secret.eml"), "x");
    for (const storedPath of ["../secret.eml", join(root, "secret.eml")]) {
      db.update(mails).set({ storedPath }).where(eq(mails.id, id)).run();
      expect(await errorOf(mailEmlResponse(db, id, dir))).toEqual(gone);
    }
  });
});

describe("mailHtmlResponse", () => {
  test("rewritten document under a CSP at least as strict as the one for files", async () => {
    const { db, dir, id } = await setup(FULL);
    const res = await mailHtmlResponse(db, id, dir);
    expect(Object.fromEntries(res.headers)).toMatchObject({ "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" });
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toStartWith(SANDBOX_CSP);
    expect(csp).not.toMatch(/allow-|https?:|\*|script-src/);
    const body = await res.text();
    expect(body).toContain(`</style><p>Hallo</p><img src="data:image/png;base64,${PNG.toString("base64")}">`);
  });

  test("decoded by the charset of the mail", async () => {
    const latin = Buffer.concat([Buffer.from("Subject: x\r\nContent-Type: text/html; charset=iso-8859-1\r\n\r\n"), Buffer.from('<meta charset="utf-8"><p>Gebühr</p>', "latin1")]);
    const { db, dir, id } = await setup(latin);
    expect(await (await mailHtmlResponse(db, id, dir)).text()).toContain("</style><p>Gebühr</p>");
  });
});

describe("mailEmlResponse", () => {
  const ALL_BYTES = Buffer.concat([Buffer.from("Subject: x\r\n\r\n"), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from("\n\r\r\n")]);

  test("unchanged bytes as a download", async () => {
    const { db, dir, id } = await setup(ALL_BYTES);
    const res = await mailEmlResponse(db, id, dir);
    expect(Buffer.from(await res.arrayBuffer()).equals(ALL_BYTES)).toBe(true);
    expect(Object.fromEntries(res.headers)).toMatchObject({ "content-type": "message/rfc822", "x-content-type-options": "nosniff", "cache-control": "no-store" });
  });

  test("file name from the subject can't break out of the header or the folder", async () => {
    const { db, dir, id } = await setup(ALL_BYTES);
    const name = async (subject: string) => {
      db.update(mails).set({ subject }).where(eq(mails.id, id)).run();
      return (await mailEmlResponse(db, id, dir)).headers.get("content-disposition");
    };
    expect(await name("Rechnung 17")).toBe(`attachment; filename="Rechnung_17.eml"; filename*=UTF-8''Rechnung%2017.eml`);
    expect(await name("Größe: 5 €")).toBe(`attachment; filename="Grosse_5_.eml"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%205%20%E2%82%AC.eml`);
    expect(await name('a"\r\nSet-Cookie: x=1; filename=b.html')).toBe(`attachment; filename="a_Set-Cookie_x_1_filename_b.html.eml"; filename*=UTF-8''a%20Set-Cookie%20x%3D1%3B%20filename%3Db.html.eml`);
    expect(await name("../../etc/passwd")).toBe(`attachment; filename="passwd.eml"; filename*=UTF-8''passwd.eml`);
    expect(await name('"../')).toBe(`attachment; filename="Mail-${id}.eml"; filename*=UTF-8''Mail-${id}.eml`);
    expect(await name("")).toBe(`attachment; filename="Mail-${id}.eml"; filename*=UTF-8''Mail-${id}.eml`);
    expect((await name("😀".repeat(200)))!.length).toBeLessThan(1100);
  });
});

test("routes: the security headers of the app keep the mail's CSP and allow framing by nesev", async () => {
  const dataDir = join(root, "server");
  mkdirSync(dataDir);
  const db = createDb(join(dataDir, "nesev.db"));
  runMigrations(db);
  const file = await writeMailFile(db, FULL, null, dataDir);
  const id = linkMail(db, file, META, [{ expenseId: createExpense(db, { supplierName: "X" }).id }]);
  db.$client.close();
  // the app opens the data dir on import, so it runs in a process of its own
  const script = `
    const { app } = await import("./src/server/app.ts");
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const out = [];
    for (const path of ["${id}", "${id}/html", "${id}/eml", "999", "999/html", "x"]) {
      const res = await fetch("http://127.0.0.1:" + server.port + "/api/mails/" + path);
      out.push({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()).toString("base64") });
    }
    console.log(JSON.stringify(out));
    process.exit(0);`;
  const env = { ...process.env, NESEV_DATA_DIR: dataDir, NESEV_CONFIG_DIR: join(dataDir, "cfg"), NESEV_API_URL: "http://127.0.0.1:9" };
  const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: PROJECT_ROOT, env });
  expect(run.stderr.toString()).toBe("");
  const [view, page, eml, ...errors] = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!);
  const text = (r: { body: string }) => Buffer.from(r.body, "base64").toString();
  expect(JSON.parse(text(view))).toMatchObject({ id, subject: "Rechnung 17", hasHtml: true });
  expect(page.headers).toMatchObject({ "content-type": "text/html; charset=utf-8", "content-security-policy": MAIL_CSP, "x-frame-options": "SAMEORIGIN", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "no-store" });
  expect(MAIL_CSP).toContain("frame-ancestors 'self'");
  expect(text(page)).not.toContain("<script");
  expect(eml.body).toBe(FULL.toString("base64"));
  expect(eml.headers["content-disposition"]).toStartWith("attachment;");
  expect(errors.map((e: { status: number }) => e.status)).toEqual([404, 404, 400]);
  expect(JSON.parse(text(errors[0]))).toEqual({ error: "Mail nicht gefunden" });
}, 30_000);

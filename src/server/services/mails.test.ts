import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { unzipSync } from "fflate";
import { createDb, createTestDb, type Db, runMigrations } from "../db/client";
import { mailInboxMessages, mailLinks, mails, receiptInboxItems } from "../db/schema";
import { createBackupZip } from "./backup";
import { createExpense, deleteExpense, listExpenses } from "./expenses";
import { discardMailFile, linkMail, type MailMeta, moveMailLinksToExpense, removeStaleTempFiles, removeUnlinkedMails, unlinkMails, writeMailFile } from "./mails";
import { addInboxFile, convertInboxItems, dismissInboxItems } from "./receipt-inbox";
import { inspectBackupZip, restoreIntoEmptyDir } from "./restore";

const root = mkdtempSync(join(tmpdir(), "nesev-mails-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function setup() {
  const dataDir = join(root, `case-${++n}`);
  mkdirSync(dataDir, { recursive: true });
  return { db: createTestDb(), dataDir };
}

const THIS_YEAR = String(new Date().getFullYear());
const META: MailMeta = { messageId: "<1@example.com>", sender: "Muster GmbH <rechnung@example.com>", subject: "Rechnung 1", sentAt: "2025-03-01T08:00:00.000Z" };
/** CRLF, a bare LF, a NUL and a non-UTF-8 byte: nothing may be normalized */
const eml = (text = "eins") =>
  new Uint8Array(Buffer.concat([Buffer.from(`Subject: Rechnung\r\n\r\n${text}\nEnde\r\n`), Buffer.from([0, 0xff, 0xe4])]));
const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n% ${text}\n%%EOF\n`);

const message = (db: Db, uid = 1) =>
  db.insert(mailInboxMessages).values({ uidValidity: "1", uid, status: "review" }).returning().get().id;
const links = (db: Db) =>
  db.select({ item: mailLinks.inboxItemId, expense: mailLinks.expenseId, message: mailLinks.messageId }).from(mailLinks).all();
const files = (dataDir: string) =>
  existsSync(join(dataDir, "receipts/mails"))
    ? readdirSync(join(dataDir, "receipts/mails"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
    : [];

async function addItem(db: Db, dataDir: string, text: string): Promise<number> {
  const r = await addInboxFile(db, { name: `${text}.pdf`, bytes: pdf(text) }, { dataDir });
  if (r.kind !== "added") throw new Error("not added");
  return r.item.id;
}

describe("writeMailFile", () => {
  test("stores the bytes unchanged under the year of the mail; the same mail again gives the same file", async () => {
    const { db, dataDir } = setup();
    const file = await writeMailFile(db, eml(), META.sentAt, dataDir);
    expect(file).toEqual({
      storedPath: `receipts/mails/2025/${file.sha256.slice(0, 12)}.eml`,
      sha256: new Bun.CryptoHasher("sha256").update(eml()).digest("hex"),
      sizeBytes: eml().byteLength,
    });
    expect(new Uint8Array(readFileSync(join(dataDir, file.storedPath)))).toEqual(eml());
    expect(await writeMailFile(db, eml(), META.sentAt, dataDir)).toEqual(file);
    expect(files(dataDir)).toHaveLength(1); // no temp file left either
    expect(db.select().from(mails).all()).toEqual([]);
  });

  test("a missing, broken, ancient or future date counts as now", async () => {
    const { db, dataDir } = setup();
    for (const sentAt of [null, "", "gestern", "1899-01-01T00:00:00.000Z", "9999-01-01T00:00:00.000Z"]) {
      expect((await writeMailFile(db, eml(), sentAt, dataDir)).storedPath).toStartWith(`receipts/mails/${THIS_YEAR}/`);
    }
  });

  test("another mail's file with the same short name is not overwritten", async () => {
    const { db, dataDir } = setup();
    const own = await writeMailFile(db, eml(), META.sentAt, dataDir);
    db.insert(mails).values({ storedPath: own.storedPath, sha256: "f".repeat(64) }).run();
    const file = await writeMailFile(db, eml(), META.sentAt, dataDir);
    expect(file.storedPath).toBe(`receipts/mails/2025/${file.sha256}.eml`);
  });

  test("discardMailFile removes a file that was never linked, but not a used one", async () => {
    const { db, dataDir } = setup();
    const file = await writeMailFile(db, eml(), null, dataDir);
    discardMailFile(db, file, dataDir);
    expect(files(dataDir)).toEqual([]);
    const again = await writeMailFile(db, eml(), null, dataDir);
    linkMail(db, again, META, [{ messageId: message(db) }]);
    discardMailFile(db, again, dataDir);
    expect(files(dataDir)).toHaveLength(1);
  });
});

test("removeStaleTempFiles: only temp files of a write that was cut off long ago", async () => {
  const { db, dataDir } = setup();
  removeStaleTempFiles(dataDir); // no mails yet
  const { storedPath } = await writeMailFile(db, eml(), META.sentAt, dataDir);
  const dir = join(dataDir, "receipts/mails/2025");
  const temp = (name: string) => `.${name}.eml.${crypto.randomUUID()}.tmp`;
  const [stale, fresh] = [temp("aaa"), temp("bbb")];
  for (const name of [stale, fresh, "notiz.tmp", ".ccc.eml"]) writeFileSync(join(dir, name), "x");
  const [folder, link] = [temp("000"), temp("001")]; // oddities before the real ones don't stop the cleanup
  mkdirSync(join(dir, folder));
  symlinkSync(join(dir, "nirgends"), join(dir, link));
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  for (const name of readdirSync(dir)) if (name !== fresh && name !== link) utimesSync(join(dir, name), old, old);
  removeStaleTempFiles(dataDir);
  expect(readdirSync(dir).sort()).toEqual([folder, link, fresh, "notiz.tmp", ".ccc.eml", storedPath.split("/").at(-1)!].sort());
});

describe("linkMail", () => {
  test("one row per mail, links only once", async () => {
    const { db, dataDir } = setup();
    const item = await addItem(db, dataDir, "a");
    const msg = message(db);
    const file = await writeMailFile(db, eml(), META.sentAt, dataDir);
    const id = db.transaction((tx) => linkMail(tx, file, META, [{ inboxItemId: item }, { messageId: msg }]));
    expect(linkMail(db, file, META, [{ inboxItemId: item }])).toBe(id);
    expect(db.select().from(mails).all()).toMatchObject([{ id, ...file, ...META }]);
    expect(links(db)).toEqual([
      { item, expense: null, message: null },
      { item: null, expense: null, message: msg },
    ]);
  });

  test("a row with another path keeps its file; no stray file stays", async () => {
    const { db, dataDir } = setup();
    // both imports wrote before either linked, with different dates
    const first = await writeMailFile(db, eml(), "2024-05-01T00:00:00.000Z", dataDir);
    const second = await writeMailFile(db, eml(), "2025-05-01T00:00:00.000Z", dataDir);
    expect(files(dataDir)).toHaveLength(2);
    const id = linkMail(db, first, META, [{ messageId: message(db, 1) }]);
    expect(linkMail(db, second, META, [{ messageId: message(db, 2) }])).toBe(id);
    expect(existsSync(join(dataDir, first.storedPath))).toBe(true);
    expect(existsSync(join(dataDir, second.storedPath))).toBe(false);
    // from now on the date doesn't matter
    expect((await writeMailFile(db, eml(), null, dataDir)).storedPath).toBe(first.storedPath);
  });

  test("the item was converted or dismissed since it was added", async () => {
    const { db, dataDir } = setup();
    const [converted, dismissed] = [await addItem(db, dataDir, "a"), await addItem(db, dataDir, "b")];
    const file = await writeMailFile(db, eml(), null, dataDir);
    const [expense] = await convertInboxItems(db, [converted], dataDir);
    await dismissInboxItems(db, [dismissed], dataDir);
    linkMail(db, file, META, [{ inboxItemId: converted }, { inboxItemId: dismissed }]);
    expect(links(db)).toEqual([{ item: null, expense: expense!.id, message: null }]);
  });

  test("foreign keys are on: an unknown target fails and leaves no row", async () => {
    const { db, dataDir } = setup();
    const file = await writeMailFile(db, eml(), null, dataDir);
    for (const target of [{ inboxItemId: 99 }, { expenseId: 99 }, { messageId: 99 }]) {
      expect(() => linkMail(db, file, META, [target])).toThrow();
    }
    expect(db.select().from(mails).all()).toEqual([]);
  });
});

describe("removeUnlinkedMails", () => {
  test("removes row and file with the last link only", async () => {
    const { db, dataDir } = setup();
    const [a, b] = [message(db, 1), message(db, 2)];
    const file = await writeMailFile(db, eml(), null, dataDir);
    linkMail(db, file, META, [{ messageId: a }, { messageId: b }]);
    unlinkMails(db, [{ messageId: a }]);
    expect(await removeUnlinkedMails(db, dataDir)).toBe(0);
    expect(files(dataDir)).toHaveLength(1);
    // deleting the review entry itself cascades
    db.delete(mailInboxMessages).where(eq(mailInboxMessages.id, b)).run();
    expect(await removeUnlinkedMails(db, dataDir)).toBe(1);
    expect(files(dataDir)).toEqual([]);
    expect(db.select().from(mails).all()).toEqual([]);
  });

  test("keeps a file another row uses; a missing file is fine", async () => {
    const { db, dataDir } = setup();
    const file = await writeMailFile(db, eml(), null, dataDir);
    const id = linkMail(db, file, META, []);
    const other = db.insert(mails).values({ storedPath: file.storedPath, sha256: "f".repeat(64) }).returning().get();
    db.insert(mailLinks).values({ mailId: other.id, messageId: message(db) }).run();
    expect(await removeUnlinkedMails(db, dataDir)).toBe(1);
    expect(db.select({ id: mails.id }).from(mails).all()).toEqual([{ id: other.id }]);
    expect(other.id).not.toBe(id);
    expect(files(dataDir)).toHaveLength(1);

    rmSync(join(dataDir, file.storedPath));
    db.delete(mailLinks).run();
    expect(await removeUnlinkedMails(db, dataDir)).toBe(1);
  });

  test.skipIf(process.getuid?.() === 0)("a file that can't be deleted keeps its row for the next try", async () => {
    const { db, dataDir } = setup();
    const file = await writeMailFile(db, eml(), null, dataDir);
    linkMail(db, file, META, []);
    const dir = join(dataDir, file.storedPath, "..");
    chmodSync(dir, 0o500);
    try {
      expect(await removeUnlinkedMails(db, dataDir)).toBe(0);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(db.select().from(mails).all()).toHaveLength(1);
    expect(await removeUnlinkedMails(db, dataDir)).toBe(1);
  });

  test("a cleanup in another process between writeMailFile and linkMail doesn't lose the copy", async () => {
    const { dataDir } = setup();
    // two connections to one database, like the server and the MCP process
    const db = createDb(join(dataDir, "nesev.db"));
    runMigrations(db);
    const other = createDb(join(dataDir, "nesev.db"));

    linkMail(db, await writeMailFile(db, eml(), null, dataDir), META, []); // its last link is gone
    const file = await writeMailFile(db, eml(), null, dataDir); // the same mail arrives again
    expect(await removeUnlinkedMails(other, dataDir)).toBe(1);
    expect(files(dataDir)).toEqual([]);

    linkMail(db, file, META, [{ messageId: message(db) }]);
    expect(new Uint8Array(readFileSync(join(dataDir, file.storedPath)))).toEqual(eml());
    expect(await removeUnlinkedMails(other, dataDir)).toBe(0);

    // a mail nobody has linked yet has no row, so a cleanup doesn't see its file
    const fresh = await writeMailFile(db, eml("zwei"), null, dataDir);
    await removeUnlinkedMails(other, dataDir);
    expect(existsSync(join(dataDir, fresh.storedPath))).toBe(true);
  });
});

describe("life of a copy", () => {
  /** One mail with two receipts, both in the inbox. */
  async function twoItems() {
    const { db, dataDir } = setup();
    const [a, b] = [await addItem(db, dataDir, "a"), await addItem(db, dataDir, "b")];
    linkMail(db, await writeMailFile(db, eml(), null, dataDir), META, [{ inboxItemId: a }, { inboxItemId: b }]);
    return { db, dataDir, a, b };
  }

  test("survives the conversion and goes with the expense", async () => {
    const { db, dataDir, a, b } = await twoItems();
    const [expense] = await convertInboxItems(db, [a], dataDir);
    expect(links(db)).toContainEqual({ item: null, expense: expense!.id, message: null });
    expect(links(db)).toHaveLength(2);
    expect(files(dataDir)).toHaveLength(1);

    await dismissInboxItems(db, [b], dataDir);
    expect(links(db)).toEqual([{ item: null, expense: expense!.id, message: null }]);
    expect(files(dataDir)).toHaveLength(1);

    await deleteExpense(db, expense!.id, dataDir);
    expect(links(db)).toEqual([]);
    expect(files(dataDir)).toEqual([]);
  });

  test("goes when the last item is dismissed", async () => {
    const { db, dataDir, a, b } = await twoItems();
    await dismissInboxItems(db, [a], dataDir);
    expect(files(dataDir)).toHaveLength(1);
    await dismissInboxItems(db, [b], dataDir);
    expect(files(dataDir)).toEqual([]);
    expect(db.select().from(mails).all()).toEqual([]);
  });

  test("moving a link the expense already has", async () => {
    const { db, dataDir, a } = await twoItems();
    const e = createExpense(db, {});
    db.insert(mailLinks).values({ mailId: 1, expenseId: e.id }).run();
    moveMailLinksToExpense(db, a, e.id);
    expect(links(db).filter((l) => l.expense === e.id)).toHaveLength(1);
    expect(links(db).filter((l) => l.item === a)).toEqual([]);
  });

  test("a missing copy or a failing cleanup never stops convert, dismiss or delete", async () => {
    const { db, dataDir, a, b } = await twoItems();
    rmSync(join(dataDir, "receipts/mails"), { recursive: true });
    const [expense] = await convertInboxItems(db, [a], dataDir);
    // no row of `mails` can be deleted any more: the cleanup throws
    db.$client.exec("CREATE TRIGGER no_delete BEFORE DELETE ON mails BEGIN SELECT RAISE(ABORT, 'nein'); END");
    const warn = console.warn;
    let warnings = 0;
    console.warn = () => void warnings++;
    try {
      await deleteExpense(db, expense!.id, dataDir);
      expect(await dismissInboxItems(db, [b], dataDir)).toBe(1);
    } finally {
      console.warn = warn;
    }
    expect(warnings).toBe(1); // only the dismissal took the last link
    expect(listExpenses(db)).toEqual([]);
    expect(db.select().from(receiptInboxItems).where(eq(receiptInboxItems.id, b)).get()!.status).toBe("dismissed");
  });

  test("is in the backup ZIP and comes back with a restore", async () => {
    const { db, dataDir } = await twoItems();
    writeFileSync(join(dataDir, "receipts/mails", ".rest.tmp"), "x"); // a leftover temp file stays out
    const zip = new Uint8Array(
      await new Response(
        createBackupZip(db, { assets: join(dataDir, "assets"), pdfs: join(dataDir, "pdfs"), receipts: join(dataDir, "receipts") }),
      ).arrayBuffer(),
    );
    const { storedPath } = db.select().from(mails).get()!;
    const inZip = Object.entries(unzipSync(zip)).filter(([name]) => name.startsWith("receipts/mails/"));
    expect(inZip).toEqual([[storedPath, eml()]]);
    expect(inspectBackupZip(zip).files.receipts).toBe(3);

    const target = join(root, `restored-${++n}`);
    restoreIntoEmptyDir(target, zip);
    expect(new Uint8Array(readFileSync(join(target, storedPath)))).toEqual(eml());
    const restored = createDb(join(target, "nesev.db"));
    expect(links(restored)).toHaveLength(2);
    expect(await removeUnlinkedMails(restored, target)).toBe(0);
  });
});

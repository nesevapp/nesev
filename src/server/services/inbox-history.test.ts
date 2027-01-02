import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createTestDb, type Db } from "../db/client";
import { mailInboxMessages, mailLinks, receiptInboxItems } from "../db/schema";
import { deleteExpense } from "./expenses";
import { inboxHistory } from "./inbox-history";
import { finishReviews } from "./mail-inbox";
import { linkMail, writeMailFile } from "./mails";
import { addInboxFile, convertInboxItems, dismissInboxItems } from "./receipt-inbox";

const root = mkdtempSync(join(tmpdir(), "nesev-inbox-history-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

async function setup() {
  const db = createTestDb();
  const dataDir = join(root, String(++n));
  mkdirSync(dataDir);
  const add = async (name: string, sourcePath = "") => {
    const r = await addInboxFile(db, { name, bytes: new TextEncoder().encode(`%PDF-1.4 ${name}`), sourcePath }, { dataDir });
    return r.item!.id;
  };
  return { db, dataDir, add };
}

const at = (db: Db, table: typeof receiptInboxItems | typeof mailInboxMessages, id: number, updatedAt: string) =>
  db.update(table).set({ updatedAt }).where(eq(table.id, id)).run();

function review(db: Db, subject: string): number {
  const values = { uidValidity: "1", uid: ++n, status: "review" as const, sender: "Muster <a@example.com>", subject };
  return db.insert(mailInboxMessages).values(values).returning({ id: mailInboxMessages.id }).get().id;
}

test("what became of files and mails, newest first; open ones are not in it", async () => {
  const { db, dataDir, add } = await setup();
  expect(inboxHistory(db)).toEqual({ entries: [], more: false });
  const [open, taken, dismissed] = [await add("offen.pdf"), await add("a.pdf", "/ordner/a.pdf"), await add("b.pdf")];
  const mail = await writeMailFile(db, new TextEncoder().encode("Subject: x\r\n\r\nx"), null, dataDir);
  const mailId = linkMail(db, mail, { messageId: "", sender: "Muster <a@example.com>", subject: "Rechnung", sentAt: null }, [{ inboxItemId: taken }]);
  const [expense] = await convertInboxItems(db, [taken], dataDir);
  await dismissInboxItems(db, [dismissed], dataDir);
  const [waiting, done, booked] = [review(db, "Wartet"), review(db, "Newsletter"), review(db, "Abo")];
  finishReviews(db, [done]);
  finishReviews(db, [booked], expense!.id);
  expect([open, waiting].every(Boolean)).toBe(true);
  at(db, receiptInboxItems, taken, "2026-10-01T10:00:00.000Z");
  at(db, mailInboxMessages, done, "2026-10-02T10:00:00.000Z");
  at(db, receiptInboxItems, dismissed, "2026-10-03T10:00:00.000Z");
  at(db, mailInboxMessages, booked, "2026-10-04T10:00:00.000Z");

  const { entries, more } = inboxHistory(db);
  expect(more).toBe(false);
  const ref = { id: expense!.id, number: expense!.number, supplierName: "" };
  expect(entries).toMatchObject([
    { key: `mail-${booked}`, kind: "mail", title: "Abo", sender: "Muster <a@example.com>", outcome: "expense", expense: ref },
    { key: `file-${dismissed}`, kind: "file", title: "b.pdf", fromFolder: false, outcome: "dismissed", expense: null, mails: [] },
    { key: `mail-${done}`, title: "Newsletter", outcome: "done", expense: null, mails: [] },
    { key: `file-${taken}`, title: "a.pdf", fromFolder: true, outcome: "expense", expense: ref, finishedAt: "2026-10-01T10:00:00.000Z", mails: [{ id: mailId }] },
  ]);
  expect(inboxHistory(db, 2)).toMatchObject({ entries: [{ title: "Abo" }, { title: "b.pdf" }], more: true });

  await deleteExpense(db, expense!.id, dataDir);
  expect(db.select().from(mailLinks).all()).toEqual([]);
  expect(inboxHistory(db).entries.map((e) => [e.title, e.outcome, e.expense])).toEqual([
    ["Abo", "deleted", null],
    ["b.pdf", "dismissed", null],
    ["Newsletter", "done", null],
    ["a.pdf", "deleted", null],
  ]);
});

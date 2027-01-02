import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { MailMessageStatus } from "../../shared/mail-inbox";
import { parsePeriod } from "../../shared/tax-report";
import { createTestDb, type Db } from "../db/client";
import { expenses, mailInbox, mailInboxMessages, mailLinks, mails } from "../db/schema";
import type { ImapConnect } from "../lib/imap-source";
import { MemorySecretStore } from "../lib/secret-store";
import { createExpense, deleteExpense, getExpense, listExpenses, setExpenseAttachment, updateExpense } from "./expenses";
import { createExpenseFromReview } from "./mail-expense";
import { MailInbox } from "./mail-inbox";
import { acceptMailAsInvoice, linkMail, type MailMeta, writeMailFile } from "./mails";
import { computeUva } from "./tax";
import { yearChecklist } from "./year-checklist";

const KEY = Symbol.for("nesev.mailInbox");
const g = globalThis as { [KEY]?: MailInbox };
const before = g[KEY];
const root = mkdtempSync(join(tmpdir(), "nesev-mail-expense-test-"));
afterEach(() => {
  g[KEY]?.stop();
  g[KEY] = before;
  setSystemTime();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const noTimers = { setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {} };

let n = 0;
function setup({ start = true, connect }: { start?: boolean; connect?: ImapConnect } = {}) {
  const db = createTestDb();
  const dataDir = join(root, `case-${++n}`);
  mkdirSync(dataDir, { recursive: true });
  const inbox = new MailInbox(db, {
    connect: connect ?? (() => Promise.reject(new Error("no connection expected"))),
    secretStore: new MemorySecretStore(),
    dataDir,
    timers: noTimers,
    log: () => {},
  });
  g[KEY] = inbox;
  if (start) inbox.start();
  return { db, dataDir, inbox };
}

const MAIL: MailMeta = {
  messageId: "<m1@example.com>",
  sender: "Muster Musik <no-reply@musik.example>",
  subject: "Deine Rechnung",
  sentAt: "2026-10-05T10:00:00.000Z",
};

function addEntry(db: Db, status: MailMessageStatus = "review", uid = 1): number {
  return db
    .insert(mailInboxMessages)
    .values({ uidValidity: "1", uid, status, reason: "Kein Beleg im Anhang", sender: MAIL.sender, subject: MAIL.subject, sentAt: MAIL.sentAt })
    .returning({ id: mailInboxMessages.id })
    .get().id;
}

/** A review entry with its mail copy. */
async function addReview(db: Db, dataDir: string, over: Partial<MailMeta> = {}, status: MailMessageStatus = "review") {
  const uid = ++n;
  const id = addEntry(db, status, uid);
  const file = await writeMailFile(db, new TextEncoder().encode(`Subject: ${uid}\r\n\r\nBetrag 9,99\r\n`), MAIL.sentAt, dataDir);
  const mailId = linkMail(db, file, { ...MAIL, ...over }, [{ messageId: id }]);
  return { id, mailId, abs: join(dataDir, file.storedPath) };
}

async function refused(promise: Promise<unknown>): Promise<HTTPException> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HTTPException);
  return err as HTTPException;
}

describe("invoice missing", () => {
  const LINE = { category: "software_abos" as const, description: "", netCents: 8073, taxRateBp: 2000, taxCents: 1615, deductibleBp: 10000 };
  const Q4 = parsePeriod("2026-Q4")!;

  test("marked until the invoice is uploaded: list, UVA, year checklist", async () => {
    const { db, dataDir } = setup();
    const { id } = await addReview(db, dataDir, { invoiceMissing: true });
    const e = await createExpenseFromReview(db, id, dataDir);
    updateExpense(db, e.id, { lines: [LINE] });
    const state = () => ({
      expense: getExpense(db, e.id)!.invoiceMissing,
      list: listExpenses(db).map((x) => x.invoiceMissing),
      filter: listExpenses(db, { status: "invoice_missing" }).length,
      uva: computeUva(db, Q4).warnings.filter((w) => w.includes("Vorsteuer ohne Rechnung")).length,
      checklist: yearChecklist(db, 2026, { today: "2027-01-10" }).items.filter((i) => i.key === "invoice-missing").length,
    });
    expect(state()).toEqual({ expense: true, list: [true], filter: 1, uva: 1, checklist: 1 });
    await setExpenseAttachment(db, e.id, new File(["%PDF-1.4 x"], "rechnung.pdf", { type: "application/pdf" }), dataDir);
    expect(state()).toEqual({ expense: false, list: [false], filter: 0, uva: 0, checklist: 0 });
  });

  test("the user says the mail will do; another mail with the invoice in it settles it too", async () => {
    const { db, dataDir } = setup();
    const a = await addReview(db, dataDir, { invoiceMissing: true });
    const e = await createExpenseFromReview(db, a.id, dataDir);
    const b = await addReview(db, dataDir);
    db.insert(mailLinks).values({ mailId: b.mailId, expenseId: e.id }).run();
    expect([getExpense(db, e.id)!.invoiceMissing, listExpenses(db)[0]!.invoiceMissing]).toEqual([false, false]);
    db.delete(mailLinks).where(eq(mailLinks.mailId, b.mailId)).run();
    expect([getExpense(db, e.id)!.invoiceMissing, listExpenses(db)[0]!.invoiceMissing]).toEqual([true, true]);
    acceptMailAsInvoice(db, a.mailId);
    expect([getExpense(db, e.id)!.invoiceMissing, listExpenses(db)[0]!.invoiceMissing]).toEqual([false, false]);
    expect(() => acceptMailAsInvoice(db, 999)).toThrow("Mail nicht gefunden");
  });
});

describe("createExpenseFromReview", () => {
  test("a draft with the mail as its receipt; the entry is done, the copy stays until the expense is deleted", async () => {
    const { db, dataDir, inbox } = setup();
    const { id, mailId, abs } = await addReview(db, dataDir);
    const expense = await createExpenseFromReview(db, id, dataDir);
    expect(expense).toMatchObject({
      supplierName: "Muster Musik",
      description: "Deine Rechnung",
      issueDate: "2026-10-05",
      lines: [],
      grossCents: 0,
      attachmentPath: null,
      incomplete: true,
      mails: [{ id: mailId, subject: "Deine Rechnung" }],
    });
    expect(listExpenses(db, { attachment: "without" })).toHaveLength(0);
    expect(db.select().from(mailInboxMessages).get()).toMatchObject({ status: "converted", expenseId: expense.id, reason: "", sender: MAIL.sender, subject: MAIL.subject });
    expect(db.select().from(mailLinks).all()).toMatchObject([{ mailId, expenseId: expense.id, messageId: null }]);
    expect(inbox.status().reviews).toHaveLength(0);
    expect(existsSync(abs)).toBe(true);

    // ticking it off again must not take the copy away
    expect(await inbox.reviewsDone([id])).toBe(0);
    expect(existsSync(abs)).toBe(true);

    await deleteExpense(db, expense.id, dataDir);
    expect(existsSync(abs)).toBe(false);
    expect(db.select().from(mails).all()).toHaveLength(0);
  });

  test("two simultaneous calls make one expense", async () => {
    const { db, dataDir } = setup();
    const { id } = await addReview(db, dataDir);
    const results = await Promise.allSettled([createExpenseFromReview(db, id, dataDir), createExpenseFromReview(db, id, dataDir)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as HTTPException).status).toBe(409);
    expect(db.select().from(expenses).all()).toHaveLength(1);
  });

  test("refused without leaving anything behind: unknown, wrong state, no copy, copy missing on disk, service not started", async () => {
    const { db, dataDir, inbox } = setup();
    expect((await refused(createExpenseFromReview(db, 99, dataDir))).status).toBe(404);
    for (const status of ["retry", "done", "skipped", "reviewed"] as const) {
      const { id } = await addReview(db, dataDir, {}, status);
      expect((await refused(createExpenseFromReview(db, id, dataDir))).status).toBe(409);
    }
    expect((await refused(createExpenseFromReview(db, addEntry(db, "review", 9001), dataDir))).status).toBe(422);
    const lost = await addReview(db, dataDir);
    rmSync(lost.abs);
    expect((await refused(createExpenseFromReview(db, lost.id, dataDir))).status).toBe(422);
    const good = await addReview(db, dataDir);
    inbox.stop();
    expect((await refused(createExpenseFromReview(db, good.id, dataDir))).status).toBe(409);
    expect(db.select().from(expenses).all()).toHaveLength(0);
    expect(inbox.status().reviews).toHaveLength(3);
  });

  test("supplier only from a display name, and not from whoever forwarded the mail", async () => {
    const { db, dataDir } = setup();
    const supplier = async (sender: string, subject = MAIL.subject) => {
      const { id } = await addReview(db, dataDir, { sender, subject });
      return (await createExpenseFromReview(db, id, dataDir)).supplierName;
    };
    expect(await supplier("rechnung@muster.example")).toBe("");
    expect(await supplier("rechnung@muster.example <noreply@muster.example>")).toBe("");
    expect(await supplier("")).toBe("");
    expect(await supplier("Muster <Shop> GmbH <a@muster.example>")).toBe("Muster <Shop> GmbH");
    expect(await supplier("Eva Muster <eva@example.com>", "WG: Deine Rechnung")).toBe("");
    expect(await supplier("Eva Muster <eva@example.com>", "Fwd: Deine Rechnung")).toBe("");
  });

  test("a known supplier brings its UID, country and tax treatment along", async () => {
    const { db, dataDir } = setup();
    createExpense(db, { supplierName: "Muster Musik", supplierCountry: "IE", supplierUid: "IE1234567X", vatTreatment: "reverse_charge" });
    const { id } = await addReview(db, dataDir, { sender: "MUSTER MUSIK <a@musik.example>" });
    expect(await createExpenseFromReview(db, id, dataDir)).toMatchObject({
      ...{ supplierName: "Muster Musik", supplierCountry: "IE", supplierUid: "IE1234567X", vatTreatment: "reverse_charge" },
    });
  });

  test("the review says whether another receipt of the mail was taken", async () => {
    const { db, dataDir, inbox } = setup();
    const { mailId } = await addReview(db, dataDir);
    expect(inbox.status().reviews).toMatchObject([{ receiptTaken: false }]);
    db.insert(mailLinks).values({ mailId, expenseId: createExpense(db, {}).id }).run();
    expect(inbox.status().reviews).toMatchObject([{ receiptTaken: true }]);
  });

  test("the mail's day in Vienna, or today if it can't be right", async () => {
    setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const { db, dataDir } = setup();
    const issueDate = async (sentAt: string | null) => {
      const { id } = await addReview(db, dataDir, { sentAt });
      return (await createExpenseFromReview(db, id, dataDir)).issueDate;
    };
    expect(await issueDate("2026-10-31T23:30:00.000Z")).toBe("2026-11-01");
    expect(await issueDate(null)).toBe("2026-12-10");
    expect(await issueDate("2031-01-01T10:00:00.000Z")).toBe("2026-12-10");
    expect(await issueDate("1999-01-01T10:00:00.000Z")).toBe("2026-12-10");
    // without a usable header: when the server received it
    const { id } = await addReview(db, dataDir, { sentAt: null });
    db.update(mailInboxMessages).set({ internalDate: "2026-12-03T10:00:00.000Z" }).where(eq(mailInboxMessages.id, id)).run();
    expect((await createExpenseFromReview(db, id, dataDir)).issueDate).toBe("2026-12-03");
  });

  test("while a fetch reads the mail again it is refused; afterwards the new result counts", async () => {
    const source = new TextEncoder().encode("From: Muster Musik <a@musik.example>\r\nSubject: Rechnung\r\n\r\nBetrag 9,99\r\n");
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    const mail = { uid: 1, internalDate: "2026-10-05T10:00:00.000Z", size: source.byteLength };
    const { db, dataDir, inbox } = setup({
      connect: async () => ({
        listFolders: async () => [],
        openFolder: async () => ({ uidValidity: "1", exists: 1 }),
        listMessages: async () => [mail],
        fetchSource: async () => {
          if (hold) {
            reading.resolve();
            await release.promise;
          }
          return source;
        },
        close: async () => {},
      }),
    });
    await inbox.saveConfig({ host: "imap.example.com", username: "eva@example.com", password: "geheim-4711", folder: "Rechnungen", sinceDate: "2026-10-01", enabled: true });
    await inbox.fetchNow();
    const [review] = inbox.status().reviews;
    expect(review?.mailId).toBeNumber();

    hold = true;
    expect(inbox.reviewsRetry([review!.id])).toBe(1);
    await reading.promise;
    const err = await refused(createExpenseFromReview(db, review!.id, dataDir));
    expect(err.status).toBe(409);
    expect(err.message).toContain("neu abgerufen");
    release.resolve();
    await inbox.fetchNow();

    const expense = await createExpenseFromReview(db, review!.id, dataDir);
    expect(expense.mails).toHaveLength(1);
    // the next fetch leaves it alone
    await inbox.fetchNow();
    expect(inbox.status()).toMatchObject({ reviews: [], counts: { converted: 1, review: 0 } });
    expect(db.select().from(expenses).all()).toHaveLength(1);
    expect(db.select().from(mailInbox).where(eq(mailInbox.id, 1)).get()?.lastSuccessAt).toBeString();
  });
});

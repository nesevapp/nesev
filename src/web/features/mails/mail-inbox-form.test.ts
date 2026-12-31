import { describe, expect, test } from "bun:test";
import type { MailFetchResult, MailInboxConfig, MailInboxStatus } from "@shared/mail-inbox";
import { accountInput, draftState, fetchMessage, filterFolders, keepFolder, type MailInboxDraft, newDraft } from "./mail-inbox-form";

const saved: MailInboxConfig = { enabled: true, host: "imap.example.com", username: "me@example.com", folder: "INBOX/Rechnungen", sinceDate: "2026-12-01" };
const folders = [
  { path: "Archiv/10", inbox: false },
  { path: "INBOX/Rechnungen", inbox: false },
  { path: "Archiv/9", inbox: false },
  { path: "INBOX", inbox: true },
];

describe("draftState, first setup", () => {
  const ctx = { saved: null, hasPassword: false, folders: null };
  const typed: MailInboxDraft = { ...newDraft(null, "2026-12-31"), host: "imap.example.com", username: "me", password: "pw" };

  test("starts empty with today as the start date", () => {
    expect(newDraft(null, "2026-12-31")).toEqual({ host: "", username: "", password: "", folder: "", sinceDate: "2026-12-31" });
  });
  test("can be tested once all three fields are filled", () => {
    expect(draftState(typed, ctx)).toMatchObject({ canTest: true, canSave: false, needsTest: true, passwordRequired: true });
    for (const field of ["host", "username", "password"] as const) expect(draftState({ ...typed, [field]: "" }, ctx).canTest).toBe(false);
    expect(draftState({ ...typed, host: "  " }, ctx).canTest).toBe(false);
  });
  test("can be saved after the test, with folder and start date", () => {
    const tested = { ...ctx, folders };
    expect(draftState(typed, tested).canSave).toBe(false);
    expect(draftState({ ...typed, folder: "INBOX" }, tested)).toMatchObject({ canSave: true, hint: "" });
    expect(draftState({ ...typed, folder: "INBOX", sinceDate: "" }, tested).canSave).toBe(false);
    // account changed since: the list is gone
    expect(draftState({ ...typed, folder: "INBOX" }, ctx).canSave).toBe(false);
  });
});

describe("draftState, editing", () => {
  const ctx = { saved, hasPassword: null, folders: null };
  const draft = newDraft(saved, "2026-12-31");

  test("nothing changed: nothing to save, the saved password is enough for a test", () => {
    expect(draftState(draft, ctx)).toEqual({ passwordRequired: false, canTest: true, needsTest: false, canSave: false, hint: "" });
  });
  test("the start date alone needs no test", () => {
    const s = draftState({ ...draft, sinceDate: "2026-11-01" }, ctx);
    expect(s).toMatchObject({ needsTest: false, canSave: true });
    expect(s.hint).toContain("übersprungene Mails");
  });
  test("another server or user needs the password and a test", () => {
    for (const change of [{ host: "mail.example.com" }, { username: "you@example.com" }]) {
      expect(draftState({ ...draft, ...change }, ctx)).toMatchObject({ passwordRequired: true, canTest: false, needsTest: true, canSave: false });
      const typed = { ...draft, ...change, password: "pw" };
      expect(draftState(typed, ctx)).toMatchObject({ canTest: true, canSave: false });
      expect(draftState(typed, { ...ctx, folders })).toMatchObject({ canSave: true });
    }
  });
  test("spelling the server ignores is no change", () => {
    expect(draftState({ ...draft, host: " IMAP.example.com ", username: "me@example.com " }, ctx)).toMatchObject({ passwordRequired: false, canSave: false });
  });
  test("a new password is tested first", () => {
    expect(draftState({ ...draft, password: "new" }, ctx)).toMatchObject({ needsTest: true, canSave: false });
    expect(draftState({ ...draft, password: "new" }, { ...ctx, folders })).toMatchObject({ canSave: true, hint: "" });
  });
  test("another folder comes from the list", () => {
    const other = { ...draft, folder: "INBOX" };
    expect(draftState(other, ctx)).toMatchObject({ needsTest: true, canSave: false });
    const s = draftState(other, { ...ctx, folders });
    expect(s.canSave).toBe(true);
    expect(s.hint).toContain("neuen Ordner");
  });
  test("no password stored: it has to be typed", () => {
    expect(draftState(draft, { ...ctx, hasPassword: false })).toMatchObject({ passwordRequired: true, canTest: false, needsTest: true });
  });
});

test("accountInput leaves an empty password out", () => {
  expect(accountInput(newDraft(saved, ""))).toEqual({ host: saved.host, username: saved.username });
  expect(accountInput({ ...newDraft(saved, ""), password: " pw " }).password).toBe(" pw ");
});

test("keepFolder drops a folder the server no longer lists", () => {
  expect(keepFolder("INBOX", folders)).toBe("INBOX");
  expect(keepFolder("Weg", folders)).toBe("");
});

test("filterFolders sorts and searches", () => {
  const paths = (q: string) => filterFolders(folders, q).map((f) => f.path);
  expect(paths("")).toEqual(["INBOX", "Archiv/9", "Archiv/10", "INBOX/Rechnungen"]);
  expect(paths("rech inbox")).toEqual(["INBOX/Rechnungen"]);
  expect(paths("posteingang")).toEqual(["INBOX"]);
  expect(paths("nix")).toEqual([]);
});

describe("fetchMessage", () => {
  const result: MailFetchResult = { ran: true, mails: 0, added: 0, reviews: 0, error: null };
  const status: MailInboxStatus = {
    config: saved,
    hasPassword: true,
    running: false,
    lastSuccessAt: "2026-12-31T10:00:00.000Z",
    error: null,
    reviews: [],
    counts: { retry: 0, skipped: 0, done: 0, review: 0, reviewed: 0, converted: 0 },
  };
  const text = (r: Partial<MailFetchResult>) => fetchMessage({ ...result, ...r }, status, null)?.text;

  test("says what came in", () => {
    expect(text({ mails: 3, added: 2, reviews: 1 })).toBe("2 neue Belege, 1 Mail zu prüfen");
    expect(text({ mails: 1, added: 1 })).toBe("1 neuer Beleg");
    expect(text({ mails: 2, reviews: 2 })).toBe("2 Mails zu prüfen");
    expect(text({ mails: 1 })).toBe("1 Mail gelesen, keine neuen Belege");
    expect(text({})).toBe("Keine neuen Mails");
  });
  test("an error, with what came in before it", () => {
    const error = { kind: "network", message: "Server nicht erreichbar" } as const;
    expect(fetchMessage({ ...result, error }, status, null)).toEqual({ kind: "error", text: error.message, description: undefined });
    expect(fetchMessage({ ...result, added: 1, error }, status, null)).toMatchObject({ kind: "error", description: "1 neuer Beleg" });
  });
  test("claims nothing about a fetch that was cut off", () => {
    expect(fetchMessage(result, status, status.lastSuccessAt)).toBeNull();
    expect(fetchMessage(result, { ...status, config: { ...saved, enabled: false } }, null)).toBeNull();
    expect(fetchMessage(result, { ...status, config: null, lastSuccessAt: null }, "x")).toBeNull();
  });
});

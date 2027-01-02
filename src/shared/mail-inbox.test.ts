import { describe, expect, test } from "bun:test";
import { type MailInboxErrorKind, mailInboxProblem, type MailInboxStatus } from "./mail-inbox";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR).toISOString();

const status = (over: Partial<MailInboxStatus> = {}): MailInboxStatus => ({
  config: { enabled: true, host: "imap.example.com", username: "eva@example.com", folder: "Rechnungen", sinceDate: "2026-10-01" },
  hasPassword: true,
  running: false,
  lastSuccessAt: hoursAgo(1),
  error: null,
  reviews: [],
  counts: { retry: 0, skipped: 0, done: 0, review: 0, reviewed: 0, converted: 0 },
  ...over,
});
const failed = (kind: MailInboxErrorKind) => ({ kind, message: `Fehler ${kind}` });
const problem = (over: Partial<MailInboxStatus>) => mailInboxProblem(status(over), NOW);

describe("mailInboxProblem", () => {
  test("none while the last fetch worked", () => {
    expect(problem({})).toBeNull();
  });

  test("none if there is no mailbox or it is paused, whatever else the status says", () => {
    const bad = { error: failed("auth"), lastSuccessAt: hoursAgo(100) };
    expect(problem({ ...bad, config: null })).toBeNull();
    expect(problem({ ...bad, config: { ...status().config!, enabled: false } })).toBeNull();
  });

  test.each(["auth", "password", "secret-locked", "secret-unavailable", "folder", "tls"] as const)("%s needs the user: at once", (kind) => {
    expect(problem({ error: failed(kind) })).toBe(`Fehler ${kind}`);
  });

  test.each(["network", "timeout", "unavailable", "protocol", "aborted", "internal", "secret-failed"] as const)("%s may go away by itself: only after 24 hours", (kind) => {
    const error = failed(kind);
    expect(problem({ error })).toBeNull();
    expect(problem({ error, lastSuccessAt: hoursAgo(24) })).toBeNull();
    expect(problem({ error, lastSuccessAt: new Date(NOW.getTime() - 24 * HOUR - 1).toISOString() })).toBe(`Fehler ${kind}`);
    // it never worked so far
    expect(problem({ error, lastSuccessAt: null })).toBe(`Fehler ${kind}`);
  });

  test("no fetch for more than 24 hours without an error (e.g. the app was closed)", () => {
    expect(problem({ lastSuccessAt: hoursAgo(25) })).toContain("24 Stunden");
    // just set up, the first fetch is still to come
    expect(problem({ lastSuccessAt: null })).toBeNull();
  });
});

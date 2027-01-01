import { describe, expect, test } from "bun:test";
import { commitEntry, createDraftStore, type Draft, notSavedText } from "./drafts";

const o = {
  incomplete: false,
  saved: 100 as number | undefined,
  draft: undefined as Draft | undefined,
  parse: (s: string) => (/^\d+$/.test(s) ? Number(s) : null),
  show: (v: number) => `${v},00`,
};
const saving = (value: number | null): Draft => ({ status: "saving", text: value === null ? "" : `${value},00`, value });

describe("commitEntry", () => {
  test("saves a new value, null for an emptied field", () => {
    expect(commitEntry("200", o)).toEqual({ draft: saving(200), save: { value: 200 } });
    expect(commitEntry(" ", o)).toEqual({ draft: saving(null), save: { value: null } });
  });
  test("saves nothing when it is the saved value", () => {
    expect(commitEntry("100", o)).toEqual({ draft: undefined });
    expect(commitEntry("", { ...o, saved: undefined })).toEqual({ draft: undefined });
    expect(commitEntry("100", { ...o, draft: { status: "refused", text: "200,00" } })).toEqual({ draft: undefined });
  });
  test("compares with the value on its way, not with the old one", () => {
    const draft = saving(200);
    expect(commitEntry("200", { ...o, draft })).toEqual({ draft });
    expect(commitEntry("100", { ...o, draft })).toEqual({ draft: saving(100), save: { value: 100 } });
  });
  test("keeps what isn't allowed, a half-typed date too", () => {
    expect(commitEntry("abc", o)).toEqual({ draft: { status: "invalid", text: "abc" } });
    expect(commitEntry("", { ...o, incomplete: true })).toEqual({ draft: { status: "invalid", text: "" } });
  });
  test("a refused value can be sent again", () => {
    expect(commitEntry("200", { ...o, draft: { status: "refused", text: "200" } }).save).toEqual({ value: 200 });
  });
});

describe("draft store", () => {
  const refuse = () => Promise.reject(new Error("409"));

  test("a refused entry stays, for its year only, until a later save of the field succeeds", async () => {
    const s = createDraftStore();
    s.set(2026, "furnitureCents", saving(200));
    await s.track(2026, { furnitureCents: 200 }, refuse());
    expect(s.get(2026, "furnitureCents")).toEqual({ status: "refused", text: "200,00" });
    expect(s.get(2025, "furnitureCents")).toBeUndefined();
    await s.track(2026, { employers: 0 }, Promise.resolve());
    expect(s.get(2026, "furnitureCents")?.status).toBe("refused");
    await s.track(2025, { furnitureCents: 1 }, Promise.resolve());
    expect(s.get(2026, "furnitureCents")?.status).toBe("refused");
    await s.track(2026, { furnitureCents: 300 }, Promise.resolve());
    expect(s.get(2026, "furnitureCents")).toBeUndefined();
  });

  test("the result of an earlier save leaves a newer entry alone", async () => {
    for (const result of [refuse, () => Promise.resolve()]) {
      const s = createDraftStore();
      s.set(2026, "furnitureCents", saving(200));
      const first = s.track(2026, { furnitureCents: 200 }, result());
      const newer = saving(300);
      s.set(2026, "furnitureCents", newer);
      await first;
      expect(s.get(2026, "furnitureCents")).toBe(newer);
    }
  });

  test("tells its listeners, not about nothing", () => {
    const s = createDraftStore();
    let calls = 0;
    const stop = s.subscribe(() => calls++);
    s.set(2026, "employers", undefined);
    expect(calls).toBe(0);
    s.set(2026, "employers", saving(1));
    expect(calls).toBe(1);
    stop();
    s.set(2026, "employers", undefined);
    expect(calls).toBe(1);
  });
});

test("notSavedText says it once and names the year after a switch", () => {
  expect(notSavedText("Nicht gespeichert: Die Änderung würde …")).toBe("Nicht gespeichert: Die Änderung würde …");
  expect(notSavedText("Fehler 500")).toBe("Nicht gespeichert: Fehler 500");
  expect(notSavedText("Nicht gespeichert: Die Änderung würde …", 2026)).toBe("Angabe für 2026 nicht gespeichert: Die Änderung würde …");
});

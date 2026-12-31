import { describe, expect, test } from "bun:test";
import { checkToast, inboxCountTitle } from "./inbox-texts";

test("inboxCountTitle", () => {
  expect(inboxCountTitle({ items: 0, reviews: 0 })).toBe("");
  expect(inboxCountTitle({ items: 1, reviews: 0 })).toBe("1 Beleg im Belege-Eingang");
  expect(inboxCountTitle({ items: 0, reviews: 2 })).toBe("2 Mails zu prüfen");
  expect(inboxCountTitle({ items: 3, reviews: 1 })).toBe("3 Belege im Belege-Eingang, 1 Mail zu prüfen");
});

describe("checkToast", () => {
  const folder = { imported: 0, pending: 0, error: null };
  const mail = { added: 0, reviews: 0, error: null };

  test("nothing new", () => {
    for (const o of [{ folder }, { mail }, { folder, mail }, {}]) expect(checkToast(o)).toEqual({ kind: "info", text: "Keine neuen Belege" });
  });
  test("adds up folder and mails", () => {
    expect(checkToast({ folder: { ...folder, imported: 1 } })).toMatchObject({ kind: "success", text: "1 neuer Beleg" });
    expect(checkToast({ folder: { ...folder, imported: 1 }, mail: { ...mail, added: 2, reviews: 1 } })).toMatchObject({
      kind: "success",
      text: "3 neue Belege, 1 Mail zu prüfen",
    });
  });
  test("an error is named by its source and doesn't hide what was found", () => {
    expect(checkToast({ mail: { ...mail, error: "Login abgelehnt" } })).toMatchObject({ kind: "error", text: "Login abgelehnt" });
    expect(checkToast({ folder, mail: { ...mail, error: "Login abgelehnt" } })).toMatchObject({ kind: "error", text: "Mails: Login abgelehnt" });
    expect(checkToast({ folder: { ...folder, imported: 2 }, mail: { ...mail, error: "Login abgelehnt" } })).toEqual({
      kind: "warning",
      text: "2 neue Belege",
      description: "Mails: Login abgelehnt",
    });
    expect(checkToast({ folder: { ...folder, error: "Ordner fehlt" }, mail: { ...mail, error: "Login abgelehnt" } })).toEqual({
      kind: "error",
      text: "Ordner: Ordner fehlt",
      description: "Mails: Login abgelehnt",
    });
  });
  test("files still being written, a fetch still running or not started", () => {
    expect(checkToast({ folder: { ...folder, pending: 1 } })).toMatchObject({ kind: "info", text: "Dateien werden noch geschrieben – gleich nochmal prüfen." });
    expect(checkToast({ folder: { ...folder, imported: 1 }, mail: { ...mail, running: true } })).toMatchObject({
      kind: "success",
      text: "1 neuer Beleg",
      description: "Der Mail-Abruf läuft noch, neue Belege erscheinen von selbst.",
    });
    expect(checkToast({ mail: { ...mail, skipped: true } })).toMatchObject({ kind: "info", text: "Mails wurden nicht abgerufen, der Abruf ist pausiert." });
  });
});

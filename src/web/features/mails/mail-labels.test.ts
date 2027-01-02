import { describe, expect, test } from "bun:test";
import { originLabel, senderLabel, senderName, subjectLabel } from "./mail-labels";

describe("senderName", () => {
  test("the name, else the address", () => {
    expect(senderName("Muster GmbH <rechnung@example.com>")).toBe("Muster GmbH");
    expect(senderName('"Muster, Hosting" <rechnung@example.com>')).toBe("Muster, Hosting");
    expect(senderName("<rechnung@example.com>")).toBe("rechnung@example.com");
    expect(senderName('"" <rechnung@example.com>')).toBe("rechnung@example.com");
    expect(senderName(" rechnung@example.com ")).toBe("rechnung@example.com");
    expect(senderName("")).toBe("");
  });
  test("odd input stays readable", () => {
    expect(senderName("Muster <x> GmbH <rechnung@example.com>")).toBe("Muster <x> GmbH");
    expect(senderName("Muster <kaputt")).toBe("Muster <kaputt");
  });
});

test("fallbacks for unknown sender and subject", () => {
  expect(senderLabel("")).toBe("Unbekannter Absender");
  expect(senderLabel(" <> ")).toBe("Unbekannter Absender");
  expect(subjectLabel("  ")).toBe("Ohne Betreff");
  expect(subjectLabel("Rechnung 1")).toBe("Rechnung 1");
});

test("originLabel", () => {
  const mails = [{ sender: "Muster GmbH <rechnung@example.com>" }, { sender: "Zweite <b@example.com>" }];
  expect(originLabel({ sourcePath: "", mails: [] })).toBe("hochgeladen");
  expect(originLabel({ sourcePath: "/x/a.pdf", mails: [] })).toBe("aus Ordner");
  expect(originLabel({ sourcePath: "", mails })).toBe("per Mail von Muster GmbH");
  expect(originLabel({ sourcePath: "", mails: [{ sender: "" }] })).toBe("per Mail");
  expect(originLabel({ sourcePath: "/x/a.pdf", mails })).toBe("aus Ordner, auch per Mail von Muster GmbH");
});

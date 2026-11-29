import { describe, expect, test } from "bun:test";
import { createTestDb } from "../db/client";
import { clients, documents, settings } from "../db/schema";
import { getSettings } from "../services/settings";
import { nextNumber, peekNext, peekNextNumber, setNextSequence } from "./numbering";

test("sequences per type and year", () => {
  const db = createTestDb();
  expect(peekNextNumber(db, "invoice", 2026)).toBe("RE-2026-0001");
  expect(nextNumber(db, "invoice", 2026).number).toBe("RE-2026-0001");
  expect(nextNumber(db, "invoice", 2026).number).toBe("RE-2026-0002");
  expect(nextNumber(db, "offer", 2026).number).toBe("AN-2026-0001");
  expect(nextNumber(db, "invoice", 2027).number).toBe("RE-2027-0001");
  expect(nextNumber(db, "credit_note", 2026)).toEqual({ seq: 1, number: "GS-2026-0001" });
  expect(peekNextNumber(db, "invoice", 2026)).toBe("RE-2026-0003");
});

test("gapless: rolled-back transaction does not consume a number", () => {
  const db = createTestDb();
  nextNumber(db, "invoice", 2026);
  expect(() =>
    db.transaction((tx) => {
      expect(nextNumber(tx, "invoice", 2026).seq).toBe(2);
      throw new Error("finalize failed");
    }),
  ).toThrow("finalize failed");
  expect(nextNumber(db, "invoice", 2026).seq).toBe(2);
});

describe("configured formats", () => {
  const withFormats = (formats: Record<string, string>) => {
    const db = createTestDb();
    getSettings(db);
    db.update(settings).set({ numberFormats: formats }).run();
    return db;
  };
  let clientId = 0;
  const addInvoice = (db: ReturnType<typeof createTestDb>, number: string, type: "invoice" | "offer" = "invoice") => {
    clientId ||= db.insert(clients).values({ number: 1, name: "Kunde", country: "AT" }).returning().get().id;
    db.insert(documents).values({ type, status: "final", number, clientId, issueDate: "2026-03-01", taxMode: "AT_DOMESTIC" }).run();
  };

  test("formats with the configured pattern", () => {
    const db = withFormats({ invoice: "RE-{N}/{JJJJ}" });
    expect(peekNextNumber(db, "invoice", 2026)).toBe("RE-1/2026");
    expect(nextNumber(db, "invoice", 2026)).toEqual({ seq: 1, number: "RE-1/2026" });
    // other types keep the default
    expect(nextNumber(db, "offer", 2026).number).toBe("AN-2026-0001");
  });

  test("skips numbers that already exist (imported invoices)", () => {
    clientId = 0;
    const db = withFormats({ invoice: "RE-{N}/{JJJJ}" });
    for (let i = 1; i <= 15; i++) addInvoice(db, `RE-${i}/2026`);
    expect(peekNextNumber(db, "invoice", 2026)).toBe("RE-16/2026");
    expect(nextNumber(db, "invoice", 2026)).toEqual({ seq: 16, number: "RE-16/2026" });
    expect(nextNumber(db, "invoice", 2026).number).toBe("RE-17/2026");
  });

  test("documents share one unique index: an offer number in the invoice's shape is skipped too", () => {
    clientId = 0;
    const db = withFormats({ invoice: "{JJJJ}-{NNN}", offer: "{JJJJ}-{NN}" });
    addInvoice(db, "2026-001", "offer");
    expect(nextNumber(db, "invoice", 2026).number).toBe("2026-002");
  });

  test("setNextSequence: the next number starts there", () => {
    const db = withFormats({ invoice: "RE-{N}/{JJJJ}" });
    setNextSequence(db, "invoice", 2026, 16);
    expect(nextNumber(db, "invoice", 2026).number).toBe("RE-16/2026");
    setNextSequence(db, "invoice", 2027, 5);
    expect(peekNext(db, "invoice", 2027)).toEqual({ seq: 5, number: "RE-5/2027" });
  });
});

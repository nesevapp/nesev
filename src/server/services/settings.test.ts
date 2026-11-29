import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { createTestDb, type Db } from "../db/client";
import { clients, documents, expenses, settings } from "../db/schema";
import { nextNumber } from "../lib/numbering";
import { getSettings, numberingOverview, updateNumbering } from "./settings";

function setup() {
  const db = createTestDb();
  const client = db.insert(clients).values({ number: 1, name: "Kunde", country: "AT" }).returning().get();
  const addInvoice = (number: string) =>
    db.insert(documents).values({ type: "invoice", status: "final", number, clientId: client.id, issueDate: "2026-03-01", taxMode: "AT_DOMESTIC", source: "import" }).run();
  return { db, addInvoice };
}

function expect422(fn: () => unknown, message: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HTTPException);
    expect((err as HTTPException).status as number).toBe(422);
    expect((err as HTTPException).message).toContain(message);
    return;
  }
  throw new Error("expected 422");
}

const entry = (db: Db, type: string, year = 2026) => numberingOverview(db, year).types.find((t) => t.type === type)!;

describe("Nummernkreise", () => {
  test("overview: defaults for every type", () => {
    const { db } = setup();
    const o = numberingOverview(db, 2026);
    expect(o.types.map((t) => [t.type, t.pattern, t.next, t.preview])).toEqual([
      ["offer", "AN-{JJJJ}-{NNNN}", 1, "AN-2026-0001"],
      ["invoice", "RE-{JJJJ}-{NNNN}", 1, "RE-2026-0001"],
      ["credit_note", "GS-{JJJJ}-{NNNN}", 1, "GS-2026-0001"],
      ["reminder", "MA-{JJJJ}-{NNNN}", 1, "MA-2026-0001"],
      ["expense", "ER-{JJJJ}-{NNNN}", 1, "ER-2026-0001"],
    ]);
    expect(o.types[1]).toMatchObject({ label: "Rechnungen", minNext: 1, highest: null });
  });

  test("continuing another tool's series: pattern + next 16 → RE-16/2026", () => {
    const { db } = setup();
    const o = updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 16 } } });
    expect(o.types.find((t) => t.type === "invoice")).toMatchObject({ pattern: "RE-{N}/{JJJJ}", next: 16, preview: "RE-16/2026" });
    // only non-default patterns are stored
    expect(db.select({ f: settings.numberFormats }).from(settings).get()?.f).toEqual({ invoice: "RE-{N}/{JJJJ}" });
    expect(nextNumber(db, "invoice", 2026).number).toBe("RE-16/2026");
    // other years start at 1
    expect(entry(db, "invoice", 2027).preview).toBe("RE-1/2027");
    // back to the default: nothing stored
    updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{JJJJ}-{NNNN}" } } });
    expect(db.select({ f: settings.numberFormats }).from(settings).get()?.f).toBeNull();
  });

  test("imported numbers: the next free one is shown, lowering below them is refused", () => {
    const { db, addInvoice } = setup();
    for (let i = 1; i <= 15; i++) addInvoice(`RE-${i}/2026`);
    updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}" } } });
    expect(entry(db, "invoice")).toMatchObject({ next: 16, preview: "RE-16/2026", minNext: 16, highest: "RE-15/2026" });
    expect422(() => updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 10 } } }), "mindestens 16 sein – RE-15/2026 ist bereits vergeben");
    expect422(() => updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 15 } } }), "mindestens 16");
    // raising is fine (gap intended)
    expect(updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 20 } } }).types[1]).toMatchObject({ next: 20, preview: "RE-20/2026" });
    // lowering again down to the highest existing + 1 is fine
    expect(updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 16 } } }).types[1]).toMatchObject({ next: 16 });
  });

  test("lowering also checks numbers in the old and the default pattern", () => {
    const { db } = setup();
    getSettings(db);
    db.insert(expenses).values({ number: "ER-2026-0007", issueDate: "2026-01-01", supplierName: "A1", grossCents: 100 }).run();
    expect422(() => updateNumbering(db, { year: 2026, types: { expense: { pattern: "ER-{N}/{JJ}", next: 3 } } }), "ER-2026-0007");
    expect(updateNumbering(db, { year: 2026, types: { expense: { pattern: "ER-{N}/{JJ}", next: 8 } } }).types[4]).toMatchObject({ preview: "ER-8/26" });
    // another year is not affected
    expect(updateNumbering(db, { year: 2025, types: { expense: { pattern: "ER-{N}/{JJ}", next: 1 } } }).types[4]).toMatchObject({ preview: "ER-1/25" });
  });

  test("any document in the series counts: an imported credit note RE-8/2026 in the invoice series", () => {
    const { db, addInvoice } = setup();
    for (let i = 1; i <= 7; i++) addInvoice(`RE-${i}/2026`);
    const client = db.select().from(clients).get()!;
    db.insert(documents)
      .values({ type: "credit_note", status: "final", number: "RE-8/2026", clientId: client.id, issueDate: "2026-04-01", taxMode: "AT_DOMESTIC", source: "import" })
      .run();
    updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}" } } });
    expect(entry(db, "invoice")).toMatchObject({ minNext: 9, highest: "RE-8/2026", next: 9, preview: "RE-9/2026" });
    expect422(() => updateNumbering(db, { year: 2026, types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 8 } } }), "mindestens 9 sein – RE-8/2026 ist bereits vergeben");
    // the credit note series itself (GS-…) is not affected by an RE- number
    expect(entry(db, "credit_note")).toMatchObject({ minNext: 1, highest: null });
    expect(nextNumber(db, "invoice", 2026).number).toBe("RE-9/2026");
  });

  test("two types with the same pattern are refused", () => {
    const { db } = setup();
    expect422(() => updateNumbering(db, { year: 2026, types: { offer: { pattern: "RE-{JJJJ}-{NNNN}" } } }), "Angebote und Rechnungen haben dasselbe Format");
    // nothing saved
    expect(entry(db, "offer").pattern).toBe("AN-{JJJJ}-{NNNN}");
  });
});

import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { parsePeriod } from "../../shared/tax-report";
import { calcTotals } from "../../shared/totals";
import { createTestDb } from "../db/client";
import { bankAccounts, bankMatches, bankTransactions, clients, documentItems, documents, type NewDocument } from "../db/schema";
import { computeUva, type RevenueEvent, revenueEvents, uvaValues } from "./tax";
import { setTaxStatus } from "./tax-status-write";

// Cash basis: how payments, credit notes and refunds of one invoice split over the VAT rates. The rule behind it: an
// event only depends on what is dated up to it, so a later credit note never changes a filed period.

type Line = [net: number, rate: number];

function setup() {
  const db = createTestDb();
  setTaxStatus(db, { vatBasis: "cash" });
  const client = db.insert(clients).values({ number: 1, name: "Wien GmbH", country: "AT" }).returning().get();
  const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get();
  let seq = 0;
  /** invoices − credit notes per rate, from the documents' own totals */
  const expected: Record<string, [number, number]> = {};
  const doc = (lines: Line[], issueDate: string, over: Partial<NewDocument> = {}) => {
    const items = lines.map(([net, taxRateBp], position) => ({ position, quantity: 1000, unitPriceCents: net, taxRateBp }));
    const t = calcTotals(items, "AT_DOMESTIC");
    const sign = over.type === "credit_note" ? -1 : 1;
    for (const g of t.taxGroups) {
      const e = (expected[g.rateBp] ??= [0, 0]);
      e[0] += sign * g.netCents;
      e[1] += sign * g.taxCents;
    }
    const row = db
      .insert(documents)
      .values({ type: "invoice", status: "final", number: `RE-${++seq}`, clientId: client.id, issueDate, taxMode: "AT_DOMESTIC", netCents: t.netCents, taxCents: t.taxCents, grossCents: t.grossCents, ...over })
      .returning()
      .get();
    db.insert(documentItems).values(items.map((i) => ({ ...i, documentId: row.id }))).run();
    return row;
  };
  const credit = (parentId: number, lines: Line[], issueDate: string) => doc(lines, issueDate, { type: "credit_note", parentId });
  const pay = (documentId: number, date: string, amountCents: number) => {
    const tx = db.insert(bankTransactions).values({ accountId: account.id, bookingDate: date, amountCents, importHash: `h${++seq}`, status: "matched" }).returning().get();
    db.insert(bankMatches).values({ transactionId: tx.id, amountCents, documentId }).run();
  };
  const paid = (id: number, paidAt: string) => db.update(documents).set({ status: "paid", paidAt }).where(eq(documents.id, id)).run();
  const events = () => revenueEvents(db, "cash");
  return { db, doc, credit, pay, paid, events, expected };
}

/** non-zero net and tax per rate */
function sums(events: readonly RevenueEvent[]) {
  const out: Record<string, [number, number]> = {};
  for (const g of events.flatMap((e) => e.groups)) {
    const s = (out[g.rateBp] ??= [0, 0]);
    s[0] += g.netCents;
    s[1] += g.taxCents;
  }
  return Object.fromEntries(Object.entries(out).filter(([, [n, t]]) => n || t));
}
/** everything counted before a day, per document and date */
function before(events: readonly RevenueEvent[], day: string) {
  const out: Record<string, number> = {};
  for (const e of events.filter((x) => x.date < day)) {
    const key = `${e.date} ${e.doc.id}`;
    out[`${key} amount`] = (out[`${key} amount`] ?? 0) + e.amountCents;
    for (const g of e.groups) {
      out[`${key} ${g.rateBp} net`] = (out[`${key} ${g.rateBp} net`] ?? 0) + g.netCents;
      out[`${key} ${g.rateBp} tax`] = (out[`${key} ${g.rateBp} tax`] ?? 0) + g.taxCents;
    }
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v).sort());
}

describe("credit notes after a payment (cash basis)", () => {
  test("the credited 10 % item: the earlier payment keeps its split, the correction counts at the credit note", () => {
    const { db, doc, credit, pay, paid, events } = setup();
    const inv = doc([[100000, 2000], [100000, 1000]], "2025-11-20");
    pay(inv.id, "2025-12-01", 120000);
    const q4 = parsePeriod("2025-Q4")!;
    const filed = uvaValues(computeUva(db, q4));
    expect(filed["022"]!.amount).toBe(52174);
    expect(filed["029"]!.amount).toBe(52174);
    credit(inv.id, [[100000, 1000]], "2026-03-01");
    paid(inv.id, "2026-03-01"); // settled by it
    expect(uvaValues(computeUva(db, q4))).toEqual(filed);
    expect(sums(events().filter((e) => e.date === "2026-03-01"))).toEqual({ "2000": [47826, 9565], "1000": [-52174, -5217] });
    expect(sums(events())).toEqual({ "2000": [100000, 20000] });
  });

  test("part payment, credit note, rest: the first slice stays, cents add up", () => {
    const { doc, credit, pay, paid, events } = setup();
    const inv = doc([[10008, 2000]], "2025-11-20");
    pay(inv.id, "2025-12-01", 5000);
    expect(events()[0]!.netCents).toBe(4167);
    credit(inv.id, [[1111, 2000]], "2026-01-10");
    pay(inv.id, "2026-01-20", inv.grossCents - 1333 - 5000);
    paid(inv.id, "2026-01-20");
    expect(events().map((e) => [e.date, e.netCents])).toEqual([["2025-12-01", 4167], ["2026-01-20", 10008 - 1111 - 4167]]);
  });

  test("full credit after a part payment: the refund reverses exactly what was counted", () => {
    const { doc, credit, pay, events } = setup();
    const inv = doc([[33333, 2000], [77777, 1000]], "2025-11-20");
    pay(inv.id, "2025-12-01", 10001);
    const counted = sums(events());
    const cn = credit(inv.id, [[33333, 2000], [77777, 1000]], "2026-02-01");
    pay(cn.id, "2026-02-15", 10001);
    expect(sums(events().filter((e) => e.date === "2025-12-01"))).toEqual(counted);
    expect(sums(events())).toEqual({});
    expect(events().map((e) => [e.date, e.amountCents])).toEqual([["2025-12-01", 10001], ["2026-02-15", -10001]]);
  });

  test("the client pays the full invoice despite a credit note, later the refund", () => {
    const { doc, credit, pay, events } = setup();
    const inv = doc([[100000, 2000]], "2026-01-10");
    const cn = credit(inv.id, [[20000, 2000]], "2026-01-15");
    pay(inv.id, "2026-02-01", 120000);
    pay(cn.id, "2026-03-01", 24000);
    expect(events().map((e) => [e.date, e.netCents])).toEqual([["2026-02-01", 100000], ["2026-03-01", -20000]]);
  });

  test("property: what is dated D never changes events before D; settled totals are exact per rate", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const day = () => `2026-${String(1 + rnd(12)).padStart(2, "0")}-${String(1 + rnd(28)).padStart(2, "0")}`;
    for (let run = 0; run < 250; run++) {
      const { doc, credit, pay, paid, events, expected } = setup();
      const lines: Line[] = Array.from({ length: 1 + rnd(3) }, (_, i) => [1 + rnd(50000), [2000, 1000, 1300][i]!]);
      const inv = doc(lines, "2025-12-31");
      const left = lines.map(([n]) => n);
      const cns: { id: number; gross: number }[] = [];
      let [credited, paidCents, refunded] = [0, 0, 0];
      const check = (at: string, change: () => void) => {
        const prev = before(events(), at);
        change();
        expect(before(events(), at)).toEqual(prev);
      };
      const addCredit = (at: string) => {
        const part = lines.map(([, r], i): Line => [rnd(3) ? rnd(left[i]! + 1) : left[i]!, r]).filter(([n]) => n > 0);
        if (!part.length) return;
        for (const [n, r] of part) left[lines.findIndex((l) => l[1] === r)]! -= n;
        const cn = credit(inv.id, part, at);
        cns.push({ id: cn.id, gross: cn.grossCents });
        credited += cn.grossCents;
      };
      for (let step = 0; step < 6; step++) {
        const at = day();
        if (rnd(3) === 0) check(at, () => addCredit(at));
        else {
          const amount = Math.min(1 + rnd(40000), inv.grossCents - paidCents);
          if (amount > 0) check(at, () => pay(inv.id, at, amount));
          paidCents += Math.max(0, amount);
        }
      }
      // refunds: their own booking date only
      for (const cn of cns) {
        if (rnd(2)) continue;
        const amount = 1 + rnd(cn.gross);
        pay(cn.id, day(), amount);
        refunded += amount;
      }
      const open = inv.grossCents - credited + refunded - paidCents;
      if (open > 0) {
        if (rnd(2)) check("2027-01-05", () => pay(inv.id, "2027-01-05", open));
        else check("2027-01-05", () => paid(inv.id, "2027-01-05"));
      }
      const all = events();
      expect(sums(all)).toEqual(Object.fromEntries(Object.entries(expected).filter(([, [n, t]]) => n || t)));
      // money: what came in minus what went out (or was set off)
      expect(all.reduce((t, e) => t + e.amountCents, 0)).toBe(inv.grossCents - credited);
    }
  }, 60_000); // 250 databases: over 5 s on a slow CI runner
});

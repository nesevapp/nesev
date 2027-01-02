import { describe, expect, test } from "bun:test";
import type { ReceiptFields } from "../../../shared/receipts";
import { EXPENSE_CATEGORY_KEYS } from "../../../shared/expenses";
import { checkUid, ibanValid, normalizeIban, normalizeUid } from "../../services/receipt-parse";
import { textPdf } from "./pdf";
import { OWN, plainText, type ReceiptTruth, RECEIPTS } from "./receipts";
import { formatMisses, keyFieldsRight, median, nameKey, scoreReceipt, totals } from "./score";

const s = <T>(value: T, confidence = 0.8) => ({ value, confidence, source: "llm" as const });

const truth: ReceiptTruth = {
  supplierName: "Muster GmbH",
  supplierUid: null,
  supplierInvoiceNumber: ["R-1", null],
  issueDate: "2026-01-02",
  dueDate: null,
  currency: "EUR",
  amountCents: 12000,
  taxLines: [[2000, 10000, 2000, 12000]],
  vatTreatment: ["domestic"],
  category: ["buero", "sonstiges"],
  iban: "AT069999000010001001",
};
const right: ReceiptFields = {
  supplierName: s("MUSTER Ges.m.b.H."),
  issueDate: s("2026-01-02"),
  currency: s("EUR"),
  grossCents: s(12000),
  taxLines: s([{ taxRateBp: 2000, netCents: 10000, taxCents: 2000, grossCents: 12000 }]),
  vatTreatment: s("domestic"),
  category: s("sonstiges"),
  iban: s("AT06 9999 0000 1000 1001"),
};
const verdict = (t: Partial<ReceiptTruth>, f: ReceiptFields) => {
  const r = scoreReceipt({ ...truth, ...t }, f);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.verdict])) as Record<keyof typeof r, string>;
};

describe("receipt eval: scoring", () => {
  test("all right, empty where the receipt has nothing", () => {
    expect(new Set(Object.values(verdict({}, right)))).toEqual(new Set(["correct"]));
    expect(keyFieldsRight(scoreReceipt(truth, right))).toBe(true);
  });

  test("wrong, missing and hallucinated are told apart", () => {
    const v = verdict({}, { ...right, supplierUid: s("ATU11111116"), dueDate: s("2026-02-01"), supplierInvoiceNumber: s("R-2"), issueDate: s("2026-02-01"), iban: undefined });
    expect(v).toMatchObject({ supplierUid: "hallucinated", dueDate: "hallucinated", supplierInvoiceNumber: "wrong", issueDate: "wrong", iban: "missing" });
    expect(verdict({}, { ...right, supplierInvoiceNumber: s("Nr. r-1") }).supplierInvoiceNumber).toBe("correct");
  });

  test("names without legal form, punctuation and case", () => {
    expect(nameKey("Tidepool Labs, Inc.")).toBe(nameKey("TIDEPOOL LABS"));
    expect(nameKey("Albergo Tre Pini S.r.l.")).toBe("albergotrepini");
    expect(nameKey("Magenta AG")).toBe("magenta");
    expect(nameKey("Gärtnerei Lindmoser e.U.")).toBe("gärtnereilindmoser");
    expect(nameKey("Kaiser Druck")).not.toBe(nameKey("Kaiser Druck Wien"));
  });

  test("amount: sign and currency count", () => {
    expect(verdict({ amountCents: -12000 }, right).amount).toBe("wrong");
    expect(verdict({ currency: "USD" }, right)).toMatchObject({ amount: "wrong", currency: "wrong", taxLines: "na" });
    expect(verdict({ currency: "USD" }, { ...right, currency: s("USD"), grossCents: undefined, originalAmount: s({ currency: "USD", cents: 12000 }) })).toMatchObject({ amount: "correct", currency: "correct" });
    expect(verdict({}, { ...right, grossCents: undefined }).amount).toBe("missing");
  });

  test("tax lines: a cent of rounding is fine, another rate or a missing row is not", () => {
    const rows = (...r: [number, number, number, number][]) => ({ ...right, taxLines: s(r.map(([taxRateBp, netCents, taxCents, grossCents]) => ({ taxRateBp, netCents, taxCents, grossCents }))) });
    expect(verdict({}, rows([2000, 10001, 1999, 12000])).taxLines).toBe("correct");
    expect(verdict({}, rows([2000, 10000, 2000, 12000], [0, 0, 0, 0])).taxLines).toBe("correct");
    expect(verdict({}, rows([1000, 10000, 2000, 12000])).taxLines).toBe("wrong");
    expect(verdict({}, rows([2000, 5000, 1000, 6000], [1000, 5455, 545, 6000])).taxLines).toBe("wrong");
    expect(verdict({}, { ...right, taxLines: undefined }).taxLines).toBe("missing");
  });

  test("receipt without VAT: no rows or 0 % rows that make the total", () => {
    const row = (taxRateBp: number, netCents: number, taxCents: number) => ({ ...right, taxLines: s([{ taxRateBp, netCents, taxCents, grossCents: netCents + taxCents }]) });
    expect(verdict({ taxLines: [] }, { ...right, taxLines: undefined }).taxLines).toBe("correct");
    expect(verdict({ taxLines: [] }, row(0, 12000, 0)).taxLines).toBe("correct");
    expect(verdict({ taxLines: [] }, row(0, 11000, 0)).taxLines).toBe("wrong");
    expect(verdict({ taxLines: [] }, row(2000, 10000, 2000)).taxLines).toBe("hallucinated");
  });

  test("totals: a wrong value costs more than a missing one; low confidence isn't taken over", () => {
    const miss = scoreReceipt(truth, { ...right, issueDate: undefined });
    const wrong = scoreReceipt(truth, { ...right, issueDate: s("2025-01-01"), supplierUid: s("X", 0.3) });
    const t = totals([scoreReceipt(truth, right), miss, wrong]);
    expect(t).toMatchObject({ correct: 30, wrong: 1, missing: 1, hallucinated: 1, total: 33, badTakenOver: 1, receipts: 3, keyFieldsRight: 1, correctPct: 90.9, weightedPct: 84.8 });
    expect(t.perField.issueDate).toEqual({ correct: 1, wrong: 1, missing: 1, hallucinated: 0, total: 3 });
    expect(formatMisses("x", wrong)[1]).toBe("  x issueDate: WRONG 2025-01-01 (want 2026-01-02, conf 0.8)");
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
});

describe("receipt eval: ground truth", () => {
  const all = <T>(a: T | null | readonly (T | null)[]) => ((Array.isArray(a) ? a : [a]) as (T | null)[]).filter((v): v is T => v !== null);
  const compact = (t: string) => t.toUpperCase().replace(/[^\p{L}\d]/gu, "");

  test("ids are unique, own identifiers valid", () => {
    expect(new Set(RECEIPTS.map((c) => c.id)).size).toBe(RECEIPTS.length);
    expect(checkUid(OWN.ownUid)).toBe("valid");
    expect(ibanValid(OWN.ownIban)).toBe(true);
  });

  for (const c of RECEIPTS) {
    test(c.id, () => {
      const t = c.truth;
      const text = compact(plainText(c.input));
      for (const uid of all(t.supplierUid)) {
        expect(checkUid(uid)).not.toBe("invalid");
        expect(text).toContain(normalizeUid(uid));
      }
      for (const iban of all(t.iban)) {
        expect(ibanValid(iban)).toBe(true);
        expect(text).toContain(normalizeIban(iban));
      }
      for (const n of all(t.supplierInvoiceNumber)) expect(text).toContain(compact(n));
      expect(all(t.supplierName).some((n) => compact(plainText(c.input)).includes(compact(n).slice(0, 12)))).toBe(true);
      for (const k of t.category) expect(EXPENSE_CATEGORY_KEYS).toContain(k);
      const printed = plainText(c.input).replace(/\u00a0/g, " ");
      const [whole, frac] = [Math.floor(Math.abs(t.amountCents) / 100), String(Math.abs(t.amountCents) % 100).padStart(2, "0")];
      expect(printed.replace(/(\d)[.,](\d{3})(?!\d)/g, "$1$2")).toMatch(new RegExp(`(?<!\\d)${whole}[.,]${frac}(?!\\d)`));
      for (const [bp, net, tax, gross] of t.taxLines) {
        expect(net + tax).toBe(gross);
        expect(Math.abs(Math.round((net * bp) / 10000) - tax)).toBeLessThanOrEqual(1);
      }
      if (t.taxLines.length) expect(t.taxLines.reduce((sum, r) => sum + r[3], 0)).toBe(t.amountCents);
    });
  }

  test("the long invoice's lines add up to its printed total", () => {
    const c = RECEIPTS.find((r) => r.id === "long-cloud-invoice")!;
    const sum = [...plainText(c.input).matchAll(/units\s+EUR (\d+)\.(\d\d)/g)].reduce((t, m) => t + Number(m[1]) * 100 + Number(m[2]), 0);
    expect(sum - 1500).toBe(c.truth.amountCents);
  });

  test("the generated PDF holds its text at the right offsets", () => {
    const pdf = new TextDecoder().decode(textPdf([[50, 60, "Preis (netto) 5 €"]]));
    expect(pdf).toContain("(Preis \\050netto\\051 5 \\200) Tj");
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe("xref");
    expect(pdf.slice(Number(/\n(\d{10}) 00000 n/.exec(pdf)![1])).startsWith("1 0 obj")).toBe(true);
  });
});

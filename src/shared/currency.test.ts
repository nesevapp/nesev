import { expect, test } from "bun:test";
import { formatOriginal, isEuroMissing, looksUnconverted, originalAmountOf, ratePlausible, rateText, rateWarning, withoutAmounts } from "./currency";
import { allotPayable, changeTreatment, payableCents } from "./expenses";
import { type ReceiptFields, separateOriginalAmount, suggestedLines } from "./receipts";

const usd = (cents: number) => ({ currency: "USD", cents });

test("texts", () => {
  expect(formatOriginal(usd(123456))).toBe("1.234,56 USD");
  expect(rateText(usd(57), 52)).toBe("1 € = 1,0962 USD");
  expect(rateText(usd(57), 0)).toBeNull();
});

test("state: original amount without euros", () => {
  expect(isEuroMissing({ originalCurrency: "USD", originalCents: 57, grossCents: 0 })).toBe(true);
  expect(isEuroMissing({ originalCurrency: "USD", originalCents: 57, grossCents: 52 })).toBe(false);
  expect(isEuroMissing({ originalCurrency: null, originalCents: null, grossCents: 0 })).toBe(false);
  expect(originalAmountOf({ originalCurrency: "USD", originalCents: 0 })).toBeNull();
});

test("rate check", () => {
  expect(ratePlausible(usd(57), 52)).toBe(true);
  expect(ratePlausible(usd(57), 520)).toBe(false);
  expect(ratePlausible(usd(57), 30)).toBe(false);
  // rounding to the cent: 0,01 USD may well be 0,01 €
  expect(ratePlausible(usd(1), 1)).toBe(true);
  expect(ratePlausible(usd(2000), -1800)).toBe(false);
  // a known rate narrows it down
  expect(ratePlausible(usd(2000), 1550)).toBe(true);
  expect(ratePlausible(usd(2000), 1550, 1.1)).toBe(false);
  expect(ratePlausible(usd(2000), 1790, 1.1)).toBe(true);
  // unknown currency: no answer, unless there is a known rate
  expect(ratePlausible({ currency: "XYZ", cents: 2000 }, 100)).toBeNull();
  expect(ratePlausible({ currency: "XYZ", cents: 2000 }, 100, 20)).toBe(true);
});

test("amounts in a foreign currency are never offered as euros", () => {
  const f = <T>(value: T, confidence = 0.8) => ({ value, confidence, source: "llm" as const });
  const rows = [{ taxRateBp: 0, netCents: 57, taxCents: 0, grossCents: 57 }];
  const read: ReceiptFields = { currency: f("USD", 0.7), grossCents: f(57), taxLines: f(rows), category: f("software_abos" as const), description: f("Domain"), amountBasis: f("net" as const) };
  const fields = separateOriginalAmount(read);
  expect(fields.originalAmount).toMatchObject({ value: usd(57), confidence: 0.7 });
  expect([fields.grossCents, fields.taxLines, fields.amountBasis]).toEqual([undefined, undefined, undefined]);
  expect(separateOriginalAmount(fields)).toEqual(fields);
  expect(suggestedLines(fields, "reverse_charge")).toMatchObject([{ category: "software_abos", description: "Domain", netCents: 0, taxCents: 0, taxRateBp: 2000 }]);
  expect(suggestedLines(fields, "none")).toMatchObject([{ netCents: 0, taxRateBp: 0 }]);
  // only a tax breakdown
  expect(separateOriginalAmount({ currency: f("USD"), taxLines: f(rows) }).originalAmount?.value).toEqual(usd(57));
  const euros: ReceiptFields = { currency: f("EUR"), grossCents: f(57) };
  expect(separateOriginalAmount(euros)).toBe(euros);
});

test("clearing euros that are really the foreign amount keeps the rest of the line", () => {
  const line = { category: "software_abos", description: "Hosting", netCents: 57, taxRateBp: 2000, taxCents: 11 };
  expect(withoutAmounts([line])).toEqual([{ ...line, netCents: 0, taxCents: 0 }]);
  expect(line.netCents).toBe(57);
});

test("the foreign number entered as euros", () => {
  const e = (originalCents: number, grossCents: number) => looksUnconverted({ originalCurrency: "USD", originalCents, grossCents });
  expect([e(500000, 500000), e(500000, 455000), e(-500000, -500000), e(0, 0)]).toEqual([true, false, true, false]);
  // 0,05 USD can be 0,05 €
  expect(e(5, 5)).toBe(false);
  expect(looksUnconverted({ originalCurrency: null, originalCents: null, grossCents: 500 })).toBe(false);
});

test("a rate that can't be", () => {
  expect(rateWarning(usd(10000), 9100)).toBeNull();
  expect(rateWarning(usd(10000), 90)).toBe("100,00 USD für 0,90 € ergibt einen unüblichen Kurs (1 € = 111,1111 USD).");
  expect(rateWarning({ currency: "XYZ", cents: 100 }, 1)).toBeNull();
});

test("amount payable kept: other treatment, other total", () => {
  const line = { netCents: 917, taxRateBp: 2000, taxCents: 183 };
  const reverse = changeTreatment([line], "domestic", "reverse_charge");
  expect(reverse).toEqual([{ netCents: 1100, taxRateBp: 2000, taxCents: 220 }]);
  expect(changeTreatment(reverse, "reverse_charge", "domestic")).toEqual([line]);
  const none = changeTreatment(reverse, "reverse_charge", "none");
  expect(none).toEqual([{ netCents: 1100, taxRateBp: 0, taxCents: 0 }]);
  expect(changeTreatment(none, "none", "reverse_charge")).toEqual(reverse);
  // no VAT on the receipt, now the recipient owes it
  expect(changeTreatment([{ netCents: 1100, taxRateBp: 0, taxCents: 0 }], "domestic", "reverse_charge")).toEqual(reverse);

  const lines = [100, 100, 101].map((netCents) => ({ netCents, taxRateBp: 2000, taxCents: 0 }));
  const split = allotPayable(lines, 1000, "domestic").map((l) => payableCents(l, "domestic"));
  expect(split).toEqual([332, 332, 336]);
  expect(allotPayable(lines, 0, "none").map((l) => l.netCents)).toEqual([0, 0, 0]);
  const empty = lines.map((l) => ({ ...l, netCents: 0 }));
  expect(allotPayable(empty, 1000, "none").map((l) => l.netCents)).toEqual([1000, 0, 0]);
});

import { describe, expect, test } from "bun:test";
import { type FieldSuggestion, type ReceiptFields, confidenceLevel, payableWithoutVat, suggestedLines } from "../../shared/receipts";
import { createTestDb } from "../db/client";
import { createExpense } from "./expenses";
import { extractWithRules } from "./receipt-heuristics";
import { supplierHistory } from "./receipt-pipeline";
import { mergeFields, validateFields } from "./receipt-validate";
import type { ExpenseCategoryKey } from "../../shared/expenses";

const f = <T>(value: T, confidence = 0.7, source: FieldSuggestion<T>["source"] = "llm"): FieldSuggestion<T> => ({
  value,
  confidence,
  source,
});
const TODAY = "2026-10-14";

describe("validateFields", () => {
  test("consistent breakdown and total raise the confidence", () => {
    const { fields, warnings } = validateFields(
      {
        grossCents: f(1711),
        taxLines: f([
          { taxRateBp: 1000, netCents: 603, taxCents: 60, grossCents: 663 },
          { taxRateBp: 2000, netCents: 873, taxCents: 175, grossCents: 1048 },
        ]),
      },
      TODAY,
    );
    expect(warnings).toEqual([]);
    expect(fields.grossCents!.confidence).toBeCloseTo(0.85);
    expect(fields.taxLines!.confidence).toBeCloseTo(0.85);
  });

  test("sum mismatch and wrong tax lower the confidence", () => {
    const { fields, warnings } = validateFields(
      { grossCents: f(5000), taxLines: f([{ taxRateBp: 2000, netCents: 4000, taxCents: 500, grossCents: 4500 }]) },
      TODAY,
    );
    expect(warnings.some((w) => w.includes("passt nicht zum Satz"))).toBe(true);
    expect(warnings.some((w) => w.includes("≠ Gesamtbetrag"))).toBe(true);
    expect(fields.taxLines!.confidence).toBeLessThan(0.3);
    expect(fields.grossCents!.confidence).toBeLessThan(0.5);
  });

  test("non-Austrian rate is flagged", () => {
    const { fields, warnings } = validateFields(
      { taxLines: f([{ taxRateBp: 1900, netCents: 10000, taxCents: 1900, grossCents: 11900 }]) },
      TODAY,
    );
    expect(warnings[0]).toContain("19 %");
    expect(fields.taxLines!.confidence).toBeLessThan(0.5);
  });

  test("UID and IBAN check digits, country vs. UID", () => {
    const { fields } = validateFields(
      { supplierUid: f("ATU12345678"), iban: f("AT611904300234573202"), supplierCountry: f("DE") },
      TODAY,
    );
    expect(fields.supplierUid!.confidence).toBeLessThan(0.3);
    expect(fields.supplierUid!.note).toContain("ungültig");
    expect(fields.iban!.confidence).toBeLessThan(0.3);
    expect(fields.supplierCountry!.note).toContain("AT");
    const ok = validateFields({ supplierUid: f("ATU12345675") }, TODAY).fields;
    expect(ok.supplierUid!.confidence).toBeCloseTo(0.8);
  });

  test("implausible dates", () => {
    const { fields } = validateFields({ issueDate: f("2031-01-01"), dueDate: f("2030-01-01") }, TODAY);
    expect(fields.issueDate!.note).toContain("unplausibel");
    expect(fields.dueDate!.note).toContain("Fälligkeit");
  });

  test("foreign currency warning", () => {
    const { fields, warnings } = validateFields({ currency: f("USD"), grossCents: f(2000) }, TODAY);
    expect(warnings[0]).toContain("USD");
    expect(fields.grossCents).toBeUndefined();
    expect(fields.originalAmount?.value).toEqual({ currency: "USD", cents: 2000 });
  });

  test("supplier outside the EU without VAT: reverse charge, unless the receipt or earlier expenses say otherwise", () => {
    const treatment = (country: string, vat: ReceiptFields["vatTreatment"], more: ReceiptFields = {}) =>
      validateFields({ supplierCountry: f(country), vatTreatment: vat, ...more }, TODAY).fields.vatTreatment?.value;
    expect(treatment("US", f("domestic" as const))).toBe("reverse_charge");
    expect(treatment("US", undefined)).toBe("reverse_charge");
    expect(treatment("US", f("domestic" as const), { category: f("software_abos" as const) })).toBe("reverse_charge");
    expect(treatment("US", f("import" as const))).toBe("import");
    expect(treatment("US", f("none" as const, 0.85, "supplier"))).toBe("none");
    expect(treatment("DE", f("none" as const))).toBe("none");
    expect(treatment("AT", f("domestic" as const))).toBe("domestic");
    const vat = [{ taxRateBp: 2000, netCents: 1000, taxCents: 200, grossCents: 1200 }];
    expect(treatment("US", f("domestic" as const), { taxLines: f(vat) })).toBe("domestic");
  });

  test("outside the EU: \"none\" is reverse charge for plain services, else it stays, with a warning unless it fits", () => {
    const none = (category: ExpenseCategoryKey) =>
      validateFields({ supplierCountry: f("US"), vatTreatment: f("none" as const), category: f(category) }, TODAY);
    expect(none("software_abos").fields.vatTreatment).toMatchObject({ value: "reverse_charge", source: "rules" });
    expect(none("sonstiges").fields.vatTreatment?.value).toBe("none");
    expect(none("sonstiges").warnings.join()).toContain("Reverse Charge");
    expect(none("reise").fields.vatTreatment?.value).toBe("none");
    expect(none("reise").warnings).toEqual([]);
  });

  test("outside the EU: travel, food, fuel and insurance are no reverse charge", () => {
    const of = (category: ExpenseCategoryKey, vat: ReceiptFields["vatTreatment"]) =>
      validateFields({ supplierCountry: f("CH"), vatTreatment: vat, category: f(category) }, TODAY).fields.vatTreatment?.value;
    for (const category of ["reise", "bewirtung", "versicherung", "kfz"] as const) {
      expect([category, of(category, f("domestic" as const))]).toEqual([category, "none"]);
      // the rules' guess for any supplier outside the EU
      expect([category, of(category, f("reverse_charge" as const, 0.5, "rules"))]).toEqual([category, "none"]);
      // the receipt or the model says so
      expect([category, of(category, f("reverse_charge" as const, 0.8, "rules"))]).toEqual([category, "reverse_charge"]);
      expect([category, of(category, f("reverse_charge" as const))]).toEqual([category, "reverse_charge"]);
    }
    const read = (text: string) => validateFields(extractWithRules(text).fields, TODAY).fields.vatTreatment?.value;
    expect(read("Hotel Muster, CH-8001 Zürich, Schweiz\n2 Nächte\nTotal CHF 320.00")).toBe("none");
    expect(read("Mustercloud Inc., San Francisco, United States\nPro plan, monthly subscription\nTotal $20.00")).toBe("reverse_charge");
  });
});

describe("mergeFields", () => {
  test("agreement boosts, disagreement notes the other value", () => {
    const merged = mergeFields(
      { grossCents: f(1711, 0.8), supplierInvoiceNumber: f("Bon 4711", 0.9), supplierName: f("BILLA AG Filiale 1234 Wien", 0.9) },
      {
        grossCents: f(1711, 0.65, "rules"),
        supplierInvoiceNumber: f("4711", 0.5, "rules"),
        supplierName: f("BILLA AG", 0.65, "rules"),
        iban: f("AT611904300234573201", 0.85, "rules"),
      },
    );
    expect(merged.grossCents!.confidence).toBeCloseTo(0.9);
    expect(merged.supplierInvoiceNumber!.value).toBe("Bon 4711");
    expect(merged.supplierInvoiceNumber!.note).toBe("Regeln: 4711");
    expect(merged.supplierName!.value).toBe("BILLA AG");
    expect(merged.iban!.source).toBe("rules");
  });
});

describe("suggestedLines", () => {
  const fields: ReceiptFields = {
    category: f("bewirtung"),
    description: f("Geschäftsessen"),
    grossCents: f(6980),
    taxLines: f([
      { taxRateBp: 1000, netCents: 4636, taxCents: 464, grossCents: 5100 },
      { taxRateBp: 2000, netCents: 1567, taxCents: 313, grossCents: 1880 },
    ]),
  };

  test("one line per rate for domestic receipts", () => {
    expect(suggestedLines(fields, "domestic")).toEqual([
      { category: "bewirtung", description: "", netCents: 4636, taxRateBp: 1000, taxCents: 464, deductibleBp: 10000 },
      { category: "bewirtung", description: "", netCents: 1567, taxRateBp: 2000, taxCents: 313, deductibleBp: 10000 },
    ]);
  });

  test("reverse charge: net at 20 % self-assessed", () => {
    const rc: ReceiptFields = { category: f("software_abos"), taxLines: f([{ taxRateBp: 0, netCents: 4900, taxCents: 0, grossCents: 4900 }]) };
    expect(suggestedLines(rc, "reverse_charge")).toEqual([
      { category: "software_abos", description: "", netCents: 4900, taxRateBp: 2000, taxCents: 980, deductibleBp: 10000 },
    ]);
  });

  test("gross only → one 20 % line; none → 0 %", () => {
    expect(suggestedLines({ grossCents: f(12000) }, "domestic")[0]).toMatchObject({ netCents: 10000, taxCents: 2000 });
    expect(suggestedLines({ grossCents: f(12000) }, "none")[0]).toMatchObject({ netCents: 12000, taxRateBp: 0 });
    expect(suggestedLines({}, "domestic")).toEqual([]);
  });

  test("none: the amount payable counts, not the tax rows", () => {
    const line = (gross: number | undefined, ...rows: [net: number, tax: number][]) =>
      suggestedLines(
        {
          ...(gross == null ? {} : { grossCents: f(gross) }),
          taxLines: f(rows.map(([netCents, taxCents]) => ({ taxRateBp: 0, netCents, taxCents, grossCents: netCents + taxCents }))),
        },
        "none",
      ).map((l) => [l.netCents, l.taxRateBp, l.taxCents]);
    // a premium with an insurance tax the rows leave out
    expect(line(22200, [20000, 0])).toEqual([[22200, 0, 0]]);
    expect(line(22200, [20000, 2200])).toEqual([[22200, 0, 0]]);
    expect(line(undefined, [20000, 2200])).toEqual([[22200, 0, 0]]);
    // credit notes stay negative, whichever of the two has the sign
    expect(line(-22200, [-20000, 0])).toEqual([[-22200, 0, 0]]);
    expect(line(22200, [-20000, 0])).toEqual([[-22200, 0, 0]]);
    expect(line(-22200, [20000, 0])).toEqual([[-22200, 0, 0]]);
    // the same with a round total, at the general insurance tax rate
    expect(line(55500, [50000, 0])).toEqual([[55500, 0, 0]]);
  });

  test("none: a total that isn't the rows plus a tax leaves the rows", () => {
    const check = (gross: number, rows: number) => {
      const row = { taxRateBp: 0, netCents: rows, taxCents: 0, grossCents: rows };
      const { fields } = validateFields({ vatTreatment: f("none", 0.9), grossCents: f(gross, 0.9), taxLines: f([row], 0.9) }, "2026-10-14");
      const s = payableWithoutVat(fields)!;
      expect(suggestedLines(fields, "none")).toMatchObject([{ netCents: s.value, taxRateBp: 0, taxCents: 0 }]);
      return [s.value, confidenceLevel(s.confidence)];
    };
    expect(check(60000, 100000)).toEqual([100000, "low"]); // a deposit was deducted
    expect(check(5000, 3500)).toEqual([3500, "low"]); // cash tendered
    expect(check(5000, 4500)).toEqual([4500, "low"]);
    expect(check(1000, -500)).toEqual([-500, "low"]);
    expect(check(-10000, -20000)).toEqual([-20000, "low"]);
    // never in bulk when only one of the two has the minus
    expect(check(20000, -20000)).toEqual([-20000, "low"]);
    // a surcharge is applied, agreement too
    expect(check(22200, 20000)).toEqual([22200, "medium"]);
    expect(check(20000, 20000)).toEqual([20000, "high"]);
  });

  test("reverse charge with VAT on the receipt: still the net amount", () => {
    const rc: ReceiptFields = { grossCents: f(36000), taxLines: f([{ taxRateBp: 2000, netCents: 30000, taxCents: 6000, grossCents: 36000 }]) };
    expect(suggestedLines(rc, "reverse_charge")).toMatchObject([{ netCents: 30000, taxRateBp: 2000, taxCents: 6000 }]);
  });
});

describe("mergeFields arithmetic", () => {
  const rows = [
    { taxRateBp: 1000, netCents: 4636, taxCents: 464, grossCents: 5100 },
    { taxRateBp: 2000, netCents: 1567, taxCents: 313, grossCents: 1880 },
  ];
  test("swapped rates from the model lose against a consistent breakdown", () => {
    const swapped = [
      { taxRateBp: 1000, netCents: 1567, taxCents: 313, grossCents: 1880 },
      { taxRateBp: 2000, netCents: 4636, taxCents: 464, grossCents: 5100 },
    ];
    const merged = mergeFields({ taxLines: f(swapped, 0.9) }, { taxLines: f(rows, 0.7, "rules") });
    expect(merged.taxLines!.value).toEqual(rows);
    expect(merged.taxLines!.source).toBe("rules");
  });

  test("the total that matches the breakdown wins (not the cash tendered)", () => {
    const merged = mergeFields(
      { grossCents: f(2000, 0.9), taxLines: f(rows, 0.9) },
      { grossCents: f(6980, 0.65, "rules"), taxLines: f(rows, 0.7, "rules") },
    );
    expect(merged.grossCents!.value).toBe(6980);
  });
});

describe("mergeFields GWG limit", () => {
  const laptop = [{ taxRateBp: 2000, netCents: 120000, taxCents: 24000, grossCents: 144000 }];
  test("a model's hardware_gwg above 1.000 € net becomes anlagen after the merge", () => {
    const merged = mergeFields(
      { category: f("hardware_gwg" as const, 0.6), taxLines: f(laptop, 0.8), grossCents: f(144000, 0.8) },
      { category: f("buero" as const, 0.45, "rules") },
    );
    expect(merged.category?.value).toBe("anlagen");
    expect(merged.category?.note).toContain("GWG");
  });

  test("Kleinunternehmer compare the gross amount", () => {
    const row = [{ taxRateBp: 2000, netCents: 90000, taxCents: 18000, grossCents: 108000 }];
    const model = { category: f("hardware_gwg" as const, 0.6), taxLines: f(row, 0.8) };
    expect(mergeFields(model, {}).category?.value).toBe("hardware_gwg");
    expect(mergeFields(model, {}, { smallBusiness: true }).category?.value).toBe("anlagen");
  });

  test("up to the limit and other categories stay", () => {
    const row = [{ taxRateBp: 2000, netCents: 100000, taxCents: 20000, grossCents: 120000 }];
    expect(mergeFields({ category: f("hardware_gwg" as const, 0.6), taxLines: f(row) }, {}).category?.value).toBe("hardware_gwg");
    expect(mergeFields({ category: f("buero" as const, 0.6), taxLines: f(laptop) }, {}).category?.value).toBe("buero");
  });
});

test("supplierHistory: an expense is not its own earlier expense", () => {
  const db = createTestDb();
  const own = createExpense(db, { supplierName: "Muster Cloud", supplierUid: "IE6388047V" });
  const read = { supplierName: f("Muster Cloud"), supplierUid: f("IE6388047V"), supplierCountry: f("IE") };
  expect(supplierHistory(db, read, false, own.id)).toEqual({ fields: read });
  createExpense(db, { supplierName: "Muster Cloud", supplierUid: "IE6388047V", supplierCountry: "IE", vatTreatment: "reverse_charge" });
  const { fields, matched } = supplierHistory(db, read, false, own.id);
  expect(matched).toEqual({ name: "Muster Cloud", by: "uid", count: 1 });
  expect(fields).toMatchObject({ supplierCountry: { value: "IE" }, vatTreatment: { value: "reverse_charge", source: "supplier" } });
});

describe("supplierHistory GWG limit", () => {
  test("the supplier's usual hardware_gwg becomes anlagen above the limit", () => {
    const db = createTestDb();
    createExpense(db, {
      supplierName: "Computer Huber",
      supplierCountry: "AT",
      vatTreatment: "domestic",
      issueDate: "2026-05-01",
      lines: [{ category: "hardware_gwg", description: "", netCents: 50000, taxRateBp: 2000, taxCents: 10000, deductibleBp: 10000 }],
    });
    const row = (net: number) => [{ taxRateBp: 2000, netCents: net, taxCents: net / 5, grossCents: net * 1.2 }];
    const big = supplierHistory(db, { supplierName: f("Computer Huber"), taxLines: f(row(150000)) });
    expect(big.fields.category).toMatchObject({ value: "anlagen", source: "supplier" });
    const small = supplierHistory(db, { supplierName: f("Computer Huber"), taxLines: f(row(90000)) });
    expect(small.fields.category?.value).toBe("hardware_gwg");
    expect(supplierHistory(db, { supplierName: f("Computer Huber"), taxLines: f(row(90000)) }, true).fields.category?.value).toBe("anlagen");
  });
});

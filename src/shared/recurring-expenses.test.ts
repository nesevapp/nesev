import { expect, test } from "bun:test";
import { expenseFromFixedCost } from "./recurring-expenses";

test("an expense from Fixkosten starts with the Vorsteuer default of its category", () => {
  const share = (category: string) => expenseFromFixedCost({ name: "Rate", supplierName: "", category, grossCents: 36_000, taxCents: 6_000 }, "2026-05-01").lines[0]!.deductibleBp;
  expect(share("kfz_leasing")).toBe(0);
  expect(share("kfz")).toBe(0);
  expect(share("miete")).toBe(10000);
});

import { expect, test } from "bun:test";
import { proceedsWithInvoice } from "./disposal-proceeds";

test("choosing an invoice fills untouched or empty proceeds and keeps an amount entered by hand", () => {
  expect(proceedsWithInvoice(0, false, 500_00)).toBe(500_00);
  expect(proceedsWithInvoice(0, true, 500_00)).toBe(500_00);
  // filled from another invoice before
  expect(proceedsWithInvoice(300_00, false, 500_00)).toBe(500_00);
  expect(proceedsWithInvoice(500_00, false, 300_00)).toBe(300_00);
  expect(proceedsWithInvoice(200_00, true, 500_00)).toBe(200_00);
  // too much: kept, the dialog shows „Höchstens …“
  expect(proceedsWithInvoice(800_00, true, 500_00)).toBe(800_00);
});

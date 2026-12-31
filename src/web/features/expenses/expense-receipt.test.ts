import { expect, test } from "bun:test";
import { receiptRank, receiptType } from "./expense-receipt";

test("a mail counts as the receipt only without a file", () => {
  expect(receiptType({ attachmentPath: "receipts/a.pdf", hasMail: true })).toBe("file");
  expect(receiptType({ attachmentPath: null, hasMail: true })).toBe("mail");
  expect(receiptType({ attachmentPath: null, hasMail: false })).toBe("none");
});

test("sorted: without a receipt, mail, file", () => {
  const rows = [
    { attachmentPath: "receipts/a.pdf", hasMail: false },
    { attachmentPath: null, hasMail: true },
    { attachmentPath: null, hasMail: false },
  ];
  expect(rows.map(receiptRank)).toEqual([2, 1, 0]);
});

import { expect, test } from "bun:test";
import { RECEIPT_MAX_BYTES } from "@shared/expenses";
import { receiptFileError } from "./inbox-files";

test("a file the server would refuse is refused before the expense exists", () => {
  const file = (name: string, type: string, size = 10) => Object.defineProperty(new File(["x"], name, { type }), "size", { value: size });
  expect(receiptFileError(file("rechnung.pdf", "application/pdf", RECEIPT_MAX_BYTES))).toBeNull();
  expect(receiptFileError(file("FOTO.JPG", ""))).toBeNull();
  expect(receiptFileError(file("rechnung.docx", "application/msword"))).toContain("Nur PDF");
  expect(receiptFileError(file("rechnung.pdf", "application/pdf", RECEIPT_MAX_BYTES + 1))).toContain("zu groß");
  expect(receiptFileError(file("rechnung.pdf", "application/pdf", 0))).toContain("leer");
});

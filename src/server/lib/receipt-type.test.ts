import { describe, expect, test } from "bun:test";
import { sniffReceiptType } from "./receipt-type";

const latin1 = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));
const ftyp = (major: string, ...compatible: string[]) =>
  latin1(`\0\0\0${String.fromCharCode(16 + compatible.length * 4)}ftyp${major}\0\0\0\0${compatible.join("")}\0\0\0\x08mdat`);
const late = { latePdfStart: true };

describe("sniffReceiptType", () => {
  test("type from the first bytes", () => {
    expect(sniffReceiptType(latin1("%PDF-1.7\n"))).toBe("pdf");
    expect(sniffReceiptType(latin1("\x89PNG\r\n\x1a\n"))).toBe("png");
    expect(sniffReceiptType(latin1("\xff\xd8\xff\xe0"))).toBe("jpg");
    expect(sniffReceiptType(latin1("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    for (const other of ["", "%PD", "GIF89a", "PK\x03\x04", "RIFF\0\0\0\0WAVE", "<html>"]) {
      expect(sniffReceiptType(latin1(other), late)).toBeNull();
    }
  });

  test("HEIC/HEIF by the ftyp brands, not AVIF or MP4", () => {
    expect(sniffReceiptType(ftyp("heic", "mif1", "heic"))).toBe("heic");
    expect(sniffReceiptType(ftyp("mif1", "mif1", "heic"))).toBe("heic");
    expect(sniffReceiptType(ftyp("mif1"))).toBe("heic");
    expect(sniffReceiptType(ftyp("mif1", "mif1", "avif"))).toBeNull();
    expect(sniffReceiptType(ftyp("avif", "mif1"))).toBeNull();
    expect(sniffReceiptType(ftyp("isom", "mp42"))).toBeNull();
  });

  test("PDF after stray bytes only on request, and within the first 1024 bytes", () => {
    for (const junk of ["\r\n", "\xef\xbb\xbf", "\x1b%-12345X@PJL\r\n", "Notice: x\n", " ".repeat(1019)]) {
      expect(sniffReceiptType(latin1(`${junk}%PDF-1.4`), late)).toBe("pdf");
      expect(sniffReceiptType(latin1(`${junk}%PDF-1.4`))).toBeNull();
    }
    expect(sniffReceiptType(latin1(`${" ".repeat(1020)}%PDF-1.4`), late)).toBeNull();
  });

  test("containers holding an uncompressed PDF are no PDF", () => {
    expect(sniffReceiptType(latin1("PK\x03\x04\x0a\0\0\0\0\0x.pdf%PDF-1.4"), late)).toBeNull();
    expect(sniffReceiptType(latin1(`x.pdf${"\0".repeat(507)}%PDF-1.4`), late)).toBeNull(); // TAR
    expect(sniffReceiptType(latin1("0\x82\x10\0\x06\x09%PDF-1.4"), late)).toBeNull(); // .p7m
  });
});

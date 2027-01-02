// Type of a receipt file from its first bytes: names and MIME types come from outside and are often wrong.

export type ReceiptType = "pdf" | "png" | "jpg" | "webp" | "heic";

/** PDF readers accept "%PDF-" anywhere in the first 1024 bytes */
const PDF_SEARCH_BYTES = 1024;
const PDF_MARK = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
/** any HEIF file, also AVIF: the compatible brands decide */
const HEIF_BRANDS = new Set(["mif1", "msf1"]);

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

function isHeic(bytes: Uint8Array): boolean {
  if (ascii(bytes, 4, 8) !== "ftyp") return false;
  const major = ascii(bytes, 8, 12);
  if (HEIC_BRANDS.has(major)) return true;
  if (!HEIF_BRANDS.has(major)) return false;
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const compatible: string[] = [];
  for (let i = 16; i + 4 <= Math.min(boxSize, bytes.length, 256); i += 4) compatible.push(ascii(bytes, i, i + 4));
  return compatible.some((b) => HEIC_BRANDS.has(b)) || !compatible.includes("avif");
}

/**
 * "%PDF-" after a few stray bytes (line breaks, a BOM, printer or script output). Control characters before it mean a
 * container that holds a PDF uncompressed (ZIP, TAR, winmail.dat, .p7m): not a PDF itself.
 */
function hasLatePdfStart(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, PDF_SEARCH_BYTES);
  for (let i = 0; i + PDF_MARK.length <= end; i++) {
    if (PDF_MARK.every((b, k) => bytes[i + k] === b)) return true;
    const b = bytes[i]!;
    const text = b >= 0x20 || (b >= 0x09 && b <= 0x0d) || b === 0x1b;
    if (!text) return false;
  }
  return false;
}

/** null = none of the accepted receipt types. `latePdfStart` also accepts a PDF with stray bytes before "%PDF-". */
export function sniffReceiptType(bytes: Uint8Array, opts: { latePdfStart?: boolean } = {}): ReceiptType | null {
  if (ascii(bytes, 0, 4) === "%PDF") return "pdf";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG") return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "webp";
  if (isHeic(bytes)) return "heic";
  return opts.latePdfStart && hasLatePdfStart(bytes) ? "pdf" : null;
}

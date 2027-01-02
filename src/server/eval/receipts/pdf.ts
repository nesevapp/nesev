import type { PdfLine } from "./receipts";

// The smallest PDF that holds positioned text (one A4 page, Helvetica): enough for the real text extraction and, once
// rendered, for the real OCR.

const PAGE_HEIGHT = 842;
/** WinAnsi codes outside Latin-1 */
const WIN_ANSI: Record<string, number> = { "€": 0x80, "„": 0x84, "…": 0x85, "•": 0x95, "–": 0x96, "“": 0x93, "”": 0x94 };

function encode(text: string): string {
  return [...text]
    .map((ch) => {
      const code = WIN_ANSI[ch] ?? ch.codePointAt(0)!;
      if (code > 0xff) throw new Error(`not in WinAnsi: ${ch}`);
      return code < 0x80 && !"()\\".includes(ch) ? ch : `\\${code.toString(8).padStart(3, "0")}`;
    })
    .join("");
}

export function textPdf(lines: readonly PdfLine[]): Uint8Array {
  const content = lines.map(([x, y, text, size = 10]) => `BT /F1 ${size} Tf ${x} ${PAGE_HEIGHT - y} Td (${encode(text)}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 ${PAGE_HEIGHT}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out); // ASCII only, so offsets are bytes
}

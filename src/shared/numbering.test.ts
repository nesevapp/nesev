import { describe, expect, test } from "bun:test";
import { DOCUMENT_NUMBER_PREFIX, formatDocumentNumber } from "./documents";
import {
  DEFAULT_NUMBER_PATTERNS,
  duplicatePatternError,
  formatNumber,
  NUMBERED_TYPES,
  numberingUpdateSchema,
  parseNumber,
  patternLead,
  resolveNumberFormats,
  validateNumberPattern,
} from "./numbering";

describe("number patterns", () => {
  test("defaults reproduce the original numbers", () => {
    for (const type of NUMBERED_TYPES) {
      expect(DEFAULT_NUMBER_PATTERNS[type]).toBe(`${DOCUMENT_NUMBER_PREFIX[type]}-{JJJJ}-{NNNN}`);
      for (const seq of [1, 42, 9999, 12345]) expect(formatNumber(DEFAULT_NUMBER_PATTERNS[type], 2026, seq)).toBe(formatDocumentNumber(type, 2026, seq));
    }
  });

  test("placeholders", () => {
    expect(formatNumber("RE-{N}/{JJJJ}", 2026, 16)).toBe("RE-16/2026");
    expect(formatNumber("{JJ}{NNN}", 2026, 7)).toBe("26007");
    expect(formatNumber("R#{NNNNNN}.{JJJJ}_x", 2027, 1234567)).toBe("R#1234567.2027_x");
  });

  test("validation (German messages)", () => {
    expect(validateNumberPattern("RE-{N}/{JJJJ}")).toBeNull();
    expect(validateNumberPattern("{JJ}-{NN}")).toBeNull();
    expect(validateNumberPattern("")).toBe("Format fehlt");
    expect(validateNumberPattern("RE-{JJJJ}")).toContain("laufende Nummer");
    expect(validateNumberPattern("RE-{N}-{NN}-{JJJJ}")).toContain("nur einen Platzhalter");
    expect(validateNumberPattern("RE-{N}")).toContain("Jahr");
    expect(validateNumberPattern("RE-{X}-{N}{JJJJ}")).toContain("Unbekannter Platzhalter {X}");
    expect(validateNumberPattern("RE {N}/{JJJJ}")).toContain("Leerzeichen");
    expect(validateNumberPattern("RÄ-{N}/{JJJJ}")).toContain("„Ä“");
    expect(validateNumberPattern("RE-{N/{JJJJ}")).not.toBeNull();
    expect(validateNumberPattern("RE-}{N}{JJJJ}")).toContain("ohne Anfang");
    expect(validateNumberPattern(`${"A".repeat(40)}{N}{JJJJ}`)).toContain("zu lang");
  });

  test("parse: any padding, letters case-insensitive, 2-digit years as 20JJ", () => {
    expect(parseNumber("RE-{N}/{JJJJ}", "RE-16/2026")).toEqual({ year: 2026, seq: 16 });
    expect(parseNumber("RE-{N}/{JJJJ}", "re-016/2026")).toEqual({ year: 2026, seq: 16 });
    expect(parseNumber("RE-{JJJJ}-{NNNN}", "RE-2026-0012")).toEqual({ year: 2026, seq: 12 });
    expect(parseNumber("RE-{JJJJ}-{NNNN}", "RE-2026-12")).toEqual({ year: 2026, seq: 12 });
    expect(parseNumber("{JJ}{NNN}", "26007")).toEqual({ year: 2026, seq: 7 });
    expect(parseNumber("{N}{JJJJ}", "162026")).toEqual({ year: 2026, seq: 16 });
    expect(parseNumber("{JJJJ}/{JJ}-{N}", "2026/25-1")).toBeNull();
    expect(parseNumber("RE-{N}/{JJJJ}", "RE-2026-0016")).toBeNull();
    expect(parseNumber("RE-{N}/{JJJJ}", "AN-16/2026")).toBeNull();
    expect(parseNumber("invalid", "RE-16/2026")).toBeNull();
  });

  test("resolve: unknown/invalid entries fall back to the default", () => {
    expect(resolveNumberFormats(null)).toEqual(DEFAULT_NUMBER_PATTERNS);
    expect(resolveNumberFormats({ invoice: "RE-{N}/{JJJJ}", offer: "kaputt", foo: 1 })).toEqual({ ...DEFAULT_NUMBER_PATTERNS, invoice: "RE-{N}/{JJJJ}" });
  });

  test("lead letters, duplicate patterns", () => {
    expect(patternLead("RE-{N}/{JJJJ}")).toBe("RE");
    expect(patternLead("{JJJJ}-{N}")).toBe("");
    expect(duplicatePatternError(DEFAULT_NUMBER_PATTERNS)).toBeNull();
    expect(duplicatePatternError({ ...DEFAULT_NUMBER_PATTERNS, offer: "re-{jjjj}-{NNNN}".replace("jjjj", "JJJJ") })).toContain("Angebote und Rechnungen");
  });

  test("update schema", () => {
    expect(numberingUpdateSchema.safeParse({ year: 2026, types: { invoice: { pattern: " RE-{N}/{JJJJ} ", next: 16 } } }).data).toEqual({
      year: 2026,
      types: { invoice: { pattern: "RE-{N}/{JJJJ}", next: 16 } },
    });
    const bad = numberingUpdateSchema.safeParse({ year: 2026, types: { invoice: { pattern: "RE-{N}", next: 0 } } });
    expect(bad.error?.issues.map((i) => i.message)).toEqual([expect.stringContaining("Jahr"), "Nächste Nummer muss mindestens 1 sein"]);
  });
});

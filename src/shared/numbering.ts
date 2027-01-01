// Number formats ("Nummernkreise") of the numbered records: offers, invoices, credit notes, reminders, expenses.
// Shared by server (nextNumber, search, bank matching, assistant guard) and web (settings preview).
//
// A pattern is literal text plus placeholders (German, as in the settings UI):
//   {JJJJ} 4-digit year · {JJ} 2-digit year · {N} sequence unpadded · {NN} … {NNNNNN} sequence zero-padded to that
//   width (wider sequences just grow: {NNNN} with 12345 → "12345").
// Rules: exactly one sequence placeholder, at least one year placeholder (sequences restart every year, so a number
// without the year would repeat), literals only A–Z, a–z, 0–9 and - / . _ #, at most NUMBER_PATTERN_MAX characters.
// Stored as settings.numberFormats = { invoice: "RE-{N}/{JJJJ}", … }; a missing or invalid entry means the default,
// which reproduces the original "XX-YYYY-NNNN" numbers exactly.
// Finalized numbers never change: a new pattern applies from the next number on.

import { DOCUMENT_NUMBER_PREFIX, type NumberedType } from "./documents";
import { z } from "./schemas/zod";

export const NUMBERED_TYPES = ["offer", "invoice", "credit_note", "reminder", "expense"] as const satisfies readonly NumberedType[];

export const NUMBERED_TYPE_LABELS: Record<NumberedType, string> = {
  offer: "Angebote",
  invoice: "Rechnungen",
  credit_note: "Gutschriften",
  reminder: "Mahnungen",
  expense: "Ausgaben",
};

export const NUMBER_PATTERN_MAX = 40;
/** largest sequence number accepted as "next number" */
export const MAX_SEQUENCE = 999_999;

export const DEFAULT_NUMBER_PATTERNS: Record<NumberedType, string> = Object.fromEntries(
  NUMBERED_TYPES.map((t) => [t, `${DOCUMENT_NUMBER_PREFIX[t]}-{JJJJ}-{NNNN}`]),
) as Record<NumberedType, string>;

export type NumberFormats = Record<NumberedType, string>;

export type PatternToken =
  | { kind: "literal"; text: string }
  | { kind: "year4" }
  | { kind: "year2" }
  | { kind: "seq"; width: number };

const LITERAL_RE = /^[A-Za-z0-9\-/._#]$/;
const PLACEHOLDER_RE = /\{([^{}]*)\}/y;

/** Tokens of a pattern, or a German error message. */
export function tokenizePattern(pattern: string): PatternToken[] | { error: string } {
  if (!pattern) return { error: "Format fehlt" };
  if (pattern.length > NUMBER_PATTERN_MAX) return { error: `Format ist zu lang (max. ${NUMBER_PATTERN_MAX} Zeichen)` };
  const tokens: PatternToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "{") {
      PLACEHOLDER_RE.lastIndex = i;
      const m = PLACEHOLDER_RE.exec(pattern);
      if (!m) return { error: "Geschweifte Klammer ohne Ende: Platzhalter sind {JJJJ}, {JJ} und {N} bis {NNNNNN}" };
      const name = m[1]!;
      if (name === "JJJJ") tokens.push({ kind: "year4" });
      else if (name === "JJ") tokens.push({ kind: "year2" });
      else if (/^N{1,6}$/.test(name)) tokens.push({ kind: "seq", width: name.length });
      else return { error: `Unbekannter Platzhalter {${name}}: erlaubt sind {JJJJ}, {JJ} und {N} bis {NNNNNN}` };
      i += m[0].length;
      continue;
    }
    if (ch === "}") return { error: "Geschweifte Klammer ohne Anfang" };
    if (!LITERAL_RE.test(ch)) {
      const what = ch === " " ? "Leerzeichen sind" : `Das Zeichen „${ch}“ ist`;
      return { error: `${what} nicht erlaubt: nur Buchstaben (ohne Umlaute), Ziffern und - / . _ #` };
    }
    const last = tokens.at(-1);
    if (last?.kind === "literal") last.text += ch;
    else tokens.push({ kind: "literal", text: ch });
    i++;
  }
  const seqs = tokens.filter((t) => t.kind === "seq").length;
  if (seqs === 0) return { error: "Format braucht genau einen Platzhalter für die laufende Nummer ({N}, {NN}, … {NNNNNN})" };
  if (seqs > 1) return { error: "Format darf nur einen Platzhalter für die laufende Nummer enthalten" };
  if (!tokens.some((t) => t.kind === "year4" || t.kind === "year2")) {
    return { error: "Format braucht das Jahr ({JJJJ} oder {JJ}): die Nummern beginnen jedes Jahr neu und würden sich sonst wiederholen" };
  }
  return tokens;
}

/** German error message, or null when the pattern is valid. */
export function validateNumberPattern(pattern: string): string | null {
  const t = tokenizePattern(pattern);
  return "error" in t ? t.error : null;
}

function tokensOf(pattern: string): PatternToken[] {
  const t = tokenizePattern(pattern);
  if ("error" in t) throw new Error(`Ungültiges Nummernformat „${pattern}“: ${t.error}`);
  return t;
}

/** formatNumber("RE-{N}/{JJJJ}", 2026, 16) → "RE-16/2026"; formatNumber("RE-{JJJJ}-{NNNN}", 2026, 1) → "RE-2026-0001" */
export function formatNumber(pattern: string, year: number, seq: number): string {
  return tokensOf(pattern)
    .map((t) => {
      switch (t.kind) {
        case "literal":
          return t.text;
        case "year4":
          return String(year).padStart(4, "0");
        case "year2":
          return String(year % 100).padStart(2, "0");
        case "seq":
          return String(seq).padStart(t.width, "0");
      }
    })
    .join("");
}

/** escapes regex syntax; "-" stays as is (an escaped "-" is invalid with the u flag) */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

export interface PatternRegexOptions {
  /** minimum digits of the sequence: "width" = the placeholder's width (default 1 digit) */
  seqDigits?: "any" | "width";
}

/**
 * Regex source for numbers in this pattern, with one capture group per placeholder in order (no anchors, no flags).
 * Year groups: 4 or 2 digits; sequence: 1–9 digits (or at least the padding width).
 */
export function patternRegexSource(pattern: string, opts: PatternRegexOptions = {}): { source: string; tokens: PatternToken[] } {
  const tokens = tokensOf(pattern);
  const source = tokens
    .map((t) => {
      switch (t.kind) {
        case "literal":
          return escapeRe(t.text);
        case "year4":
          return "(\\d{4})";
        case "year2":
          return "(\\d{2})";
        case "seq":
          return opts.seqDigits === "width" && t.width > 1 ? `(\\d{${t.width},9})` : "(\\d{1,9})";
      }
    })
    .join("");
  return { source, tokens };
}

/** Year and sequence from a regex match of patternRegexSource (groups from index `offset`), or null when years disagree. */
export function yearSeqFromGroups(tokens: PatternToken[], groups: (string | undefined)[], offset = 1): { year: number; seq: number } | null {
  let year: number | null = null;
  let seq: number | null = null;
  let g = offset;
  for (const t of tokens) {
    if (t.kind === "literal") continue;
    const v = groups[g++];
    if (v === undefined) return null;
    if (t.kind === "seq") {
      seq = Number(v);
      continue;
    }
    const y = t.kind === "year4" ? Number(v) : 2000 + Number(v);
    if (year !== null && year !== y) return null;
    year = y;
  }
  return year !== null && seq !== null ? { year, seq } : null;
}

/**
 * Year and sequence of a number written in this pattern (letters case-insensitive, any zero padding), or null.
 * parseNumber("RE-{N}/{JJJJ}", "RE-16/2026") → { year: 2026, seq: 16 }; a 2-digit year is read as 20JJ.
 */
export function parseNumber(pattern: string, number: string): { year: number; seq: number } | null {
  if (validateNumberPattern(pattern)) return null;
  const { source, tokens } = patternRegexSource(pattern);
  const m = new RegExp(`^${source}$`, "i").exec(number.trim());
  return m ? yearSeqFromGroups(tokens, [...m]) : null;
}

/** The letters a pattern starts with, upper case ("RE-{N}/{JJJJ}" → "RE"; "{JJJJ}-{N}" → ""). */
export function patternLead(pattern: string): string {
  return /^[A-Za-z]*/.exec(pattern)![0].toUpperCase();
}

/** Stored settings value (anything) → a valid pattern per type; missing or invalid entries fall back to the default. */
export function resolveNumberFormats(raw: unknown): NumberFormats {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    NUMBERED_TYPES.map((t) => {
      const v = obj[t];
      return [t, typeof v === "string" && !validateNumberPattern(v) ? v : DEFAULT_NUMBER_PATTERNS[t]];
    }),
  ) as NumberFormats;
}

/** The patterns numbers of a type may have: the configured one and the default (older numbers), without duplicates. */
export function patternsOf(formats: NumberFormats, type: NumberedType): string[] {
  return [...new Set([formats[type], DEFAULT_NUMBER_PATTERNS[type]])];
}

/** German message when two types share a pattern (their numbers could not be told apart), else null. */
export function duplicatePatternError(formats: NumberFormats): string | null {
  for (const [i, a] of NUMBERED_TYPES.entries()) {
    for (const b of NUMBERED_TYPES.slice(i + 1)) {
      if (formats[a].toUpperCase() === formats[b].toUpperCase()) {
        return `${NUMBERED_TYPE_LABELS[a]} und ${NUMBERED_TYPE_LABELS[b]} haben dasselbe Format „${formats[a]}“: bitte z. B. ein eigenes Kürzel verwenden`;
      }
    }
  }
  return null;
}

// ── API schemas ──────────────────────────────────────────────────────────────────

export const numberPatternSchema = z
  .string()
  .trim()
  .superRefine((v, ctx) => {
    const error = validateNumberPattern(v);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

/** PUT /api/settings/numbering: patterns and (optionally) the next number per type for `year`. */
export const numberingUpdateSchema = z.object({
  year: z.number().int().min(2000).max(2099),
  types: z.partialRecord(
    z.enum(NUMBERED_TYPES),
    z.object({
      pattern: numberPatternSchema,
      /** next sequence number for `year`; omitted = unchanged */
      next: z.number().int().min(1, "Nächste Nummer muss mindestens 1 sein").max(MAX_SEQUENCE, `Nächste Nummer darf höchstens ${MAX_SEQUENCE} sein`).optional(),
    }),
  ),
});

export type NumberingUpdate = z.infer<typeof numberingUpdateSchema>;

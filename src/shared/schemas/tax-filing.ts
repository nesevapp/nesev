import { PERIOD_KEY_RE, parsePeriod } from "../tax-report";
import { parseFigures, TAX_FILING_KINDS } from "../tax-filings";
import { z } from "./zod";

const periodKey = z
  .string()
  .regex(PERIOD_KEY_RE, "Zeitraum im Format JJJJ, JJJJ-MM oder JJJJ-Qn erwartet")
  .refine((key) => {
    const year = parsePeriod(key)?.year;
    return year === undefined || (year >= 2000 && year <= 2100); // malformed: reported by the regex already
  }, "Das Jahr muss zwischen 2000 und 2100 liegen");

/** POST /api/tax-filings. The figures are computed by the server; period and date checks run there too. */
export const taxFilingCreateSchema = z.object({
  kind: z.enum(TAX_FILING_KINDS),
  periodKey,
  /** day of filing in FinanzOnline */
  filedOn: z.iso.date(),
  note: z.string().trim().max(1000).default(""),
  /** kind "uva": filed with EU B2B services in KZ 000/021 (the option on the UVA page) */
  euServicesIn021: z.boolean().default(false),
  /** the figures the user saw (uvaFigures / zmFigures / yearFigures of the report on the page); 409 when they differ */
  expected: z.record(z.string(), z.unknown()),
}).superRefine((v, ctx) => {
  try {
    parseFigures(v.kind, v.expected);
  } catch {
    ctx.addIssue({ code: "custom", path: ["expected"], message: "Angezeigte Werte fehlen oder sind ungültig" });
  }
});
export type TaxFilingCreate = z.infer<typeof taxFilingCreateSchema>;
export type TaxFilingCreateInput = z.input<typeof taxFilingCreateSchema>;

/** POST /api/tax-filings/:id/reopen ("Korrigieren") */
export const taxFilingReopenSchema = z.object({
  reason: z.string().trim().min(1, "Bitte einen Grund angeben").max(1000),
});

export const taxFilingStatusQuerySchema = z.object({
  kind: z.enum(TAX_FILING_KINDS),
  period: periodKey,
});

/** GET /api/tax-filings/effects: the same period plus the report option a UVA would be filed with */
export const taxFilingEffectsQuerySchema = taxFilingStatusQuerySchema.extend({ euIn021: z.enum(["0", "1"]).optional() });

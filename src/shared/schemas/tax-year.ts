import { branchCodeProblem } from "../branches";
import { z } from "./zod";

// Answers for the annual return (table tax_years, one JSON per calendar year). Every field is optional: missing = not
// answered yet, and src/shared/year-end.ts turns that into an open question instead of assuming something silently.
// Fields are only ever added (optional), never renamed or given another meaning, so old rows stay readable.
// PUT /api/tax-years/:year is a patch: omitted = unchanged, null = back to "not answered".

/** upper limit of the amounts entered on the page */
export const MAX_ANSWER_CENTS = 100_000_000_00;
const cents = (max = MAX_ANSWER_CENTS) => z.number().int().min(0).max(max);
const year = () => z.number().int().min(2000).max(2100);

export const PROFIT_METHODS = ["actual", "basis", "kleinunternehmer"] as const;
export type ProfitMethod = (typeof PROFIT_METHODS)[number];
export const PROFIT_METHOD_LABELS: Record<ProfitMethod, string> = {
  actual: "Tatsächliche Ausgaben",
  basis: "Basispauschalierung",
  kleinunternehmer: "Kleinunternehmerpauschalierung",
};

const shape = {
  // ── business ──
  /** selbstaendig = § 22 EStG (freiberuflich), gewerbe = § 23 */
  incomeType: z.enum(["selbstaendig", "gewerbe"]),
  /** Branchenkennzahl: first three digits of the ÖNACE 2025 (branches.ts). Stored ones may be invalid, new ones not. */
  branchCode: z.string().regex(/^\d{3}$/, "Die Branchenkennzahl hat drei Ziffern"),
  /** Mischbetrieb box of the E 1a */
  mixedBusiness: z.boolean(),
  /** the business ran the whole calendar year; false → businessFrom / businessTo */
  wholeYear: z.boolean(),
  businessFrom: z.iso.date(),
  businessTo: z.iso.date(),

  // ── workplace at home (Arbeitsplatzpauschale) ──
  /** works at home for the business and pays for housing */
  worksAtHome: z.boolean(),
  /** claims an Arbeitszimmer (for this or any other income) */
  claimsStudy: z.boolean(),
  /** another room available for THIS business (own office, coworking; an employer's office only if it may be used for it) */
  otherBusinessRoom: z.enum(["no", "part", "all"]),
  /** otherBusinessRoom "part": months (each started one) in which no other room was available */
  workplaceMonths: z.number().int().min(0).max(12),
  /** other active work (e.g. employment) with a workplace outside the home */
  otherJobWorkplace: z.boolean(),
  /** yearly income (Einkünfte) from that work */
  otherJobIncomeCents: cents(),
  /** ergonomic furniture (Schreibtisch, Drehstuhl, Beleuchtung), incl. what was carried over */
  furnitureCents: cents(),

  // ── profit ──
  profitMethod: z.enum(PROFIT_METHODS),
  /** Basispauschalierung: 13.5/15 % or 6 % (consulting etc.) */
  basisRate: z.enum(["standard", "reduced"]),
  /** turnover of the previous year, if nesev has no (complete) data for it */
  previousTurnoverCents: cents(),
  /** last year in which the flat rate was used before leaving it voluntarily */
  leftBasisYear: year(),
  leftSmallYear: year(),
  /** part of „Fremdleistungen“ that goes directly into the services sold */
  directSubcontractorCents: cents(),
  /** travel costs that clients reimbursed in the same amount */
  reimbursedTravelCents: cents(),
  /** full price of a personal weekly, monthly or yearly public transport pass also used for the business */
  transitPassCents: cents(),
  waiveBasicAllowance: z.boolean(),
  /** part of the revenue a client reported in a Mitteilung § 109a EStG: KZ 9050 instead of 9040 */
  noticeIncomeCents: cents(),
  /** flat rate: the part of „Steuer- & Rechtsberatung“ that is Steuerberatung (Sonderausgabe, § 18 Abs 1 Z 6 EStG) */
  taxAdviceCents: cents(),

  // ── disposal of assets with an allowance ──
  /** ids of assets lost through force majeure or an official intervention */
  forceMajeureAssetIds: z.array(z.number().int().positive()).max(500),
  /** ids of assets confirmed as an ordinary disposal */
  ordinaryDisposalAssetIds: z.array(z.number().int().positive()).max(500),
  /** amounts to tax again instead of the computed ones (e.g. claimed before nesev was used) */
  recaptureIfbCents: cents(),
  recaptureGfbCents: cents(),

  // ── E 1 ──
  /** Austrian employers / pension payers in the year (0 = none) */
  employers: z.number().int().min(0).max(20),
  /** simple case for the E 1: true = applies, so it has to be entered by hand */
  hasSeveralBusinesses: z.boolean(),
  hasRentalIncome: z.boolean(),
  hasForeignIncome: z.boolean(),
  hasCapitalIncome: z.boolean(),
  hasOtherIncome: z.boolean(),
  hasLossCarryforward: z.boolean(),
  /** Sonderausgaben, außergewöhnliche Belastungen, Familienbonus or other tax credits to claim */
  hasDeductionsOrCredits: z.boolean(),
};

const base = z.object(shape);

/** Stored data; unknown keys (a newer version wrote them) are kept. */
export const taxYearDataSchema = base.partial().extend({ version: z.literal(1).optional() }).loose();
export type TaxYearAnswers = z.infer<ReturnType<typeof base.partial>>;

type Patch = { [K in keyof typeof shape]: z.ZodOptional<z.ZodNullable<(typeof shape)[K]>> };
const patchShape = Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, v.nullable().optional()])) as unknown as Patch;

export const taxYearPatchSchema = z.strictObject({
  ...patchShape,
  branchCode: z
    .string()
    .superRefine((v, ctx) => {
      const problem = branchCodeProblem(v);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    })
    .nullable()
    .optional(),
});
export type TaxYearPatch = z.infer<typeof taxYearPatchSchema>;

/** Merges a patch into the answers: null removes one. */
export function mergeAnswers<T extends object>(current: T, patch: TaxYearPatch): T {
  const out = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out as T;
}

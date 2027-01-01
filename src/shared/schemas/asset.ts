import { z } from "./zod";
import { ALLOWANCES } from "../allowances";
import { DISPOSAL_KINDS, DISPOSAL_TAX_RATES_BP, MAX_USEFUL_LIFE_YEARS, MIN_USEFUL_LIFE_YEARS } from "../assets";

const isoDate = () => z.iso.date();
const text = (max = 500) => z.string().trim().max(max);

/**
 * Asset fields (Anlagenverzeichnis). No defaults on purpose: the update variant must not fill in omitted fields.
 * Date order (Inbetriebnahme ≥ Anschaffung) is checked by the server on the merged values.
 */
export const assetFormSchema = z.object({
  /** asset number; omit to auto-assign (max + 1) */
  number: z.number().int().positive().optional(),
  name: text(300).min(1, "Bezeichnung ist erforderlich"),
  /** expense the asset was bought with */
  expenseId: z.number().int().positive().nullable(),
  acquisitionDate: isoDate(),
  inServiceDate: isoDate(),
  /** Anschaffungskosten in cents (net + non-deductible VAT) */
  costCents: z.number().int().positive("Anschaffungskosten müssen größer als 0 sein"),
  usefulLifeYears: z.number().int().min(MIN_USEFUL_LIFE_YEARS).max(MAX_USEFUL_LIFE_YEARS),
  /** betrieblicher Anteil (10000 = 100 %): only this share of the AfA is a Betriebsausgabe; costCents stays full */
  businessShareBp: z.number().int().min(0).max(10000),
  /** bought used: no allowance possible */
  isUsed: z.boolean(),
  /** allowance claimed for it in the year of acquisition (shared/allowances.ts) */
  allowance: z.enum(ALLOWANCES),
  notes: z.string().max(5000),
});

export const assetCreateSchema = assetFormSchema.extend({
  expenseId: assetFormSchema.shape.expenseId.optional(),
  /** default 10000 = 100 % betrieblich */
  businessShareBp: assetFormSchema.shape.businessShareBp.optional(),
  /** default false */
  isUsed: assetFormSchema.shape.isUsed.optional(),
  /** default "none" */
  allowance: assetFormSchema.shape.allowance.optional(),
  notes: assetFormSchema.shape.notes.optional(),
});
export const assetUpdateSchema = assetFormSchema.partial();

/**
 * Disposal. Scrapped: no proceeds. Sold: proceeds plus either the nesev invoice it was sold with (VAT and payment come
 * from that invoice; the proceeds are the asset's net part of it) or the VAT rate and the payment date (null = open).
 */
export const assetDisposalSchema = z
  .object({
    disposalKind: z.enum(DISPOSAL_KINDS),
    disposalDate: isoDate(),
    /** Erlös net of VAT (Kleinunternehmer: the amount received) */
    disposalProceedsCents: z.number().int().min(0).nullable().optional(),
    disposalDocumentId: z.number().int().positive().nullable().optional(),
    disposalTaxRateBp: z.literal(DISPOSAL_TAX_RATES_BP).nullable().optional(),
    disposalPaidAt: isoDate().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (path: keyof typeof v, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const linked = v.disposalDocumentId != null;
    if (v.disposalKind === "scrapped") {
      if (v.disposalProceedsCents) issue("disposalProceedsCents", "Ein Erlös ist nur bei einem Verkauf möglich");
      if (linked) issue("disposalDocumentId", "Eine Rechnung ist nur bei einem Verkauf möglich");
      if (v.disposalTaxRateBp != null) issue("disposalTaxRateBp", "Ein USt-Satz ist nur bei einem Verkauf möglich");
      if (v.disposalPaidAt != null) issue("disposalPaidAt", "Ein Zahlungsdatum ist nur bei einem Verkauf möglich");
      return;
    }
    if (!v.disposalProceedsCents) issue("disposalProceedsCents", "Beim Verkauf muss der Erlös größer als 0 sein");
    if (linked) {
      if (v.disposalTaxRateBp != null) issue("disposalTaxRateBp", "Der USt-Satz kommt aus der verknüpften Rechnung");
      if (v.disposalPaidAt != null) issue("disposalPaidAt", "Das Zahlungsdatum kommt aus der verknüpften Rechnung");
    } else if (v.disposalTaxRateBp == null) issue("disposalTaxRateBp", "USt-Satz angeben oder eine Rechnung verknüpfen");
  });

export const assetListQuerySchema = z.object({
  /** Anlagenverzeichnis for this year (default: current year) */
  year: z.coerce.number().int().min(1900).max(2999).optional(),
});

export type AssetCreate = z.infer<typeof assetCreateSchema>;
export type AssetUpdate = z.infer<typeof assetUpdateSchema>;
export type AssetFormValues = z.input<typeof assetCreateSchema>;
export type AssetDisposal = z.infer<typeof assetDisposalSchema>;
export type AssetListQuery = z.input<typeof assetListQuerySchema>;

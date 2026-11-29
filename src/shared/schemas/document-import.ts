import { z } from "./zod";
import { CLIENT_TYPES } from "./client";
import { documentItemSchema } from "./document";
import { TAX_MODES } from "../tax";

const isoDate = () => z.iso.date();
const text = (max = 500) => z.string().trim().max(max);

export const importIdsSchema = z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) });
export type ImportIdsInput = z.infer<typeof importIdsSchema>;

export const importListQuerySchema = z.object({
  /** "open" = everything not imported or dismissed (default); "all" includes imported and dismissed */
  status: z.enum(["open", "all"]).optional(),
});

/** The client as printed on the PDF: frozen as the document's client snapshot, and the data of a new client. */
export const importClientSchema = z.object({
  type: z.enum(CLIENT_TYPES),
  name: text(200).min(1, "Kundenname ist erforderlich"),
  contactPerson: text(200).default(""),
  street: text().default(""),
  zip: text(20).default(""),
  city: text().default(""),
  country: z.string().trim().length(2, "Land: zweistelliger Code").toUpperCase(),
  uid: text(30).default(""),
  email: z.union([z.literal(""), z.email("Ungültige E-Mail-Adresse")]).default(""),
});

/** POST /api/document-imports/:id/import – the reviewed values. */
export const importCommitSchema = z
  .object({
    /** "credit_note": a storno/correction of `parentId` (client and tax mode come from that invoice) */
    type: z.enum(["invoice", "credit_note"]).default("invoice"),
    /** the invoice a storno belongs to (finalized, nesev's own or imported) */
    parentId: z.number().int().positive().nullable().default(null),
    /** verbatim as on the PDF (user-editable); unique across all documents */
    number: text(60).min(1, "Rechnungsnummer ist erforderlich"),
    issueDate: isoDate(),
    dueDate: isoDate().nullable().default(null),
    servicePeriodStart: isoDate().nullable().default(null),
    servicePeriodEnd: isoDate().nullable().default(null),
    title: text(200).default(""),
    taxMode: z.enum(TAX_MODES),
    /** existing client, or null → a new client is created from `client` */
    clientId: z.number().int().positive().nullable(),
    client: importClientSchema,
    items: z.array(documentItemSchema).min(1, "Mindestens eine Position ist erforderlich").max(500),
    /** paid on this date (marked by hand, like „Als bezahlt markieren“); null = open */
    paidAt: isoDate().nullable().default(null),
    /** the user accepts that the computed gross differs from the gross printed on the PDF */
    confirmDifference: z.boolean().default(false),
  })
  .refine((v) => v.type === "invoice" || v.parentId != null, { message: "Bitte die Rechnung wählen, zu der das Storno gehört", path: ["parentId"] })
  .refine((v) => v.type === "invoice" || !v.paidAt, { message: "Ein Storno wird nicht bezahlt", path: ["paidAt"] })
  .refine((v) => !v.servicePeriodStart || !v.servicePeriodEnd || v.servicePeriodEnd >= v.servicePeriodStart, {
    message: "Leistungszeitraum: Ende liegt vor dem Beginn",
    path: ["servicePeriodEnd"],
  });

export type ImportCommitInput = z.input<typeof importCommitSchema>;
export type ImportCommit = z.infer<typeof importCommitSchema>;
export type ImportClientInput = z.infer<typeof importClientSchema>;

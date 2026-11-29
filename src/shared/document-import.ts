// Import of earlier invoices from PDF (another tool's invoices, so the current year is complete) – shared by server
// and web.
//
// Upload only stages the PDF (<data dir>/imports/); the analysis runs only on explicit user action (per item or in
// bulk) in a background queue: PDF text layer → OCR for scans → rules + local model (outgoing invoice: the seller is
// the user). The result is a set of suggestions; the user reviews them and the import creates a finalized invoice
// (documents.source = "import") whose frozen PDF is the original file. Imported invoices are never re-rendered.

import type { FieldSuggestion, TaxLineSuggestion, TextSource } from "./receipts";
import { calcTotals } from "./totals";
import type { TaxMode } from "./tax";

export const IMPORT_STATUSES = ["new", "queued", "running", "analyzed", "failed", "imported", "dismissed"] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = {
  new: "Neu",
  queued: "In Warteschlange",
  running: "Wird analysiert",
  analyzed: "Analysiert",
  failed: "Fehlgeschlagen",
  imported: "Importiert",
  dismissed: "Verworfen",
};

/** PDFs only, like receipts at most 20 MB. */
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;

/** one invoice line as suggested from the PDF (document units: cents, milli-units, basis points) */
export interface ImportItem {
  title: string;
  description: string;
  /** milli-units (1000 = 1) */
  quantity: number;
  unit: string;
  /** net unit price */
  unitPriceCents: number;
  taxRateBp: number;
  discountBp: number;
}

/** totals as printed on the PDF */
export interface ImportTotals {
  netCents: number | null;
  taxCents: number | null;
  grossCents: number | null;
  /** breakdown per rate (as printed) */
  taxLines: TaxLineSuggestion[];
}

export interface ImportClient {
  name: string;
  contactPerson: string;
  street: string;
  zip: string;
  city: string;
  /** ISO 3166-1 alpha-2 */
  country: string;
  uid: string;
  email: string;
}

/**
 * What the PDF is: an invoice, or a cancellation / correction (Stornorechnung, Rechnungskorrektur, Gutschrift) that the
 * old tool may have numbered in the invoice series. A storno is imported as a credit note of its invoice.
 */
export type ImportKind = "invoice" | "credit_note";

export const IMPORT_KIND_LABELS: Record<ImportKind, string> = { invoice: "Rechnung", credit_note: "Storno (Gutschrift)" };

export interface ImportFields {
  /** invoice or storno/correction; amounts of a storno are stored positive (credit notes store positive amounts) */
  kind?: FieldSuggestion<ImportKind>;
  /** a storno's invoice number, verbatim ("RE-7/2026") */
  referencedNumber?: FieldSuggestion<string>;
  /** document number, verbatim as printed ("RE-1/2026") */
  number?: FieldSuggestion<string>;
  issueDate?: FieldSuggestion<string>;
  dueDate?: FieldSuggestion<string>;
  servicePeriodStart?: FieldSuggestion<string>;
  servicePeriodEnd?: FieldSuggestion<string>;
  /** subject line ("Betreff") */
  title?: FieldSuggestion<string>;
  clientName?: FieldSuggestion<string>;
  clientContactPerson?: FieldSuggestion<string>;
  clientStreet?: FieldSuggestion<string>;
  clientZip?: FieldSuggestion<string>;
  clientCity?: FieldSuggestion<string>;
  clientCountry?: FieldSuggestion<string>;
  clientUid?: FieldSuggestion<string>;
  clientEmail?: FieldSuggestion<string>;
  taxMode?: FieldSuggestion<TaxMode>;
  items?: FieldSuggestion<ImportItem[]>;
  totals?: FieldSuggestion<ImportTotals>;
  /** the PDF says it was paid (e.g. „Betrag dankend erhalten“), with the date if printed */
  paid?: FieldSuggestion<{ paid: boolean; paidAt: string | null }>;
}

export type ImportFieldKey = keyof ImportFields;

/** Stored in document_imports.result. */
export interface ImportExtraction {
  fields: ImportFields;
  /** German remarks from the pipeline and the checks */
  warnings: string[];
  /** the suggested lines reproduce the printed totals via calcTotals */
  itemsMatchTotals: boolean;
  /** one line per tax rate with the printed net ("Leistungen lt. Rechnung <Nr>"), offered when the lines don't add up */
  fallbackItems: ImportItem[] | null;
  pageCount?: number;
  timings?: { text?: number; ocr?: number; llm?: number; server?: number; total?: number };
  /** the model step was skipped or failed; the fields come from rules only */
  llmSkipped?: boolean;
}

export const IMPORT_FIELD_LABELS: Record<ImportFieldKey, string> = {
  kind: "Art",
  referencedNumber: "Zu Rechnung",
  number: "Rechnungsnummer",
  issueDate: "Rechnungsdatum",
  dueDate: "Fällig am",
  servicePeriodStart: "Leistung von",
  servicePeriodEnd: "Leistung bis",
  title: "Betreff",
  clientName: "Kunde",
  clientContactPerson: "Ansprechperson",
  clientStreet: "Straße",
  clientZip: "PLZ",
  clientCity: "Ort",
  clientCountry: "Land",
  clientUid: "UID-Nummer",
  clientEmail: "E-Mail",
  taxMode: "Steuermodus",
  items: "Positionen",
  totals: "Summen",
  paid: "Bezahlt",
};

/** Title of the fallback lines; a storno names the invoice it cancels. */
export const fallbackItemTitle = (number: string | null | undefined, kind: ImportKind = "invoice", referencedNumber?: string | null) => {
  if (kind === "credit_note") return referencedNumber?.trim() ? `Storno zu Rechnung ${referencedNumber.trim()}` : number?.trim() ? `Storno lt. Beleg ${number.trim()}` : "Storno";
  return number?.trim() ? `Leistungen lt. Rechnung ${number.trim()}` : "Leistungen lt. Rechnung";
};

/**
 * One line per tax rate with the printed net amount, so the totals match the PDF (apart from cent differences
 * when the other tool rounded tax per line). Outside AT_DOMESTIC every line is 0 %.
 */
export function fallbackItems(
  totals: ImportTotals,
  taxMode: TaxMode,
  number?: string | null,
  kind: ImportKind = "invoice",
  referencedNumber?: string | null,
): ImportItem[] | null {
  const title = fallbackItemTitle(number, kind, referencedNumber);
  const line = (netCents: number, taxRateBp: number): ImportItem => ({
    title,
    description: "",
    quantity: 1000,
    unit: "",
    unitPriceCents: netCents,
    taxRateBp: taxMode === "AT_DOMESTIC" ? taxRateBp : 0,
    discountBp: 0,
  });
  const rows = totals.taxLines.filter((r) => r.netCents !== 0);
  if (taxMode === "AT_DOMESTIC" && rows.length) {
    return [...rows].sort((a, b) => b.taxRateBp - a.taxRateBp).map((r) => line(r.netCents, r.taxRateBp));
  }
  const net = totals.netCents ?? (rows.length ? rows.reduce((s, r) => s + r.netCents, 0) : null) ?? (taxMode !== "AT_DOMESTIC" ? totals.grossCents : null);
  if (net == null || net === 0) return null;
  // AT_DOMESTIC without a breakdown: net and tax give the rate when it is one of the Austrian rates
  if (taxMode === "AT_DOMESTIC") {
    const tax = totals.taxCents ?? (totals.grossCents != null ? totals.grossCents - net : null);
    const rate = tax == null ? null : [2000, 1300, 1000, 0].find((bp) => Math.abs(Math.round((net * bp) / 10000) - tax) <= 1);
    if (rate == null) return null;
    return [line(net, rate)];
  }
  return [line(net, 0)];
}

export interface TotalsComparison {
  computed: { netCents: number; taxCents: number; grossCents: number };
  printed: { netCents: number | null; taxCents: number | null; grossCents: number | null };
  /** computed − printed gross (null without a printed gross) */
  grossDiffCents: number | null;
  netDiffCents: number | null;
  /** every printed figure is reproduced exactly */
  matches: boolean;
}

/** The lines' totals (calcTotals, as the import will store them) against the totals printed on the PDF. */
export function compareTotals(
  items: Pick<ImportItem, "quantity" | "unitPriceCents" | "taxRateBp" | "discountBp">[],
  taxMode: TaxMode,
  printed: Pick<ImportTotals, "netCents" | "taxCents" | "grossCents"> | null | undefined,
): TotalsComparison {
  const t = calcTotals(items, taxMode);
  const p = { netCents: printed?.netCents ?? null, taxCents: printed?.taxCents ?? null, grossCents: printed?.grossCents ?? null };
  const grossDiffCents = p.grossCents == null ? null : t.grossCents - p.grossCents;
  const netDiffCents = p.netCents == null ? null : t.netCents - p.netCents;
  const taxOk = p.taxCents == null || p.taxCents === t.taxCents;
  return {
    computed: { netCents: t.netCents, taxCents: t.taxCents, grossCents: t.grossCents },
    printed: p,
    grossDiffCents,
    netDiffCents,
    matches: grossDiffCents === 0 && (netDiffCents == null || netDiffCents === 0) && taxOk,
  };
}

/** List row of a staged import (no extracted text). */
export interface ImportListItem {
  id: number;
  fileName: string;
  sizeBytes: number;
  status: ImportStatus;
  error: string;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  documentId: number | null;
  /** from the analysis, for the list */
  number: string | null;
  clientName: string | null;
  issueDate: string | null;
  grossCents: number | null;
  /** storno / correction (from the analysis) */
  kind: ImportKind | null;
  /** the imported document's number (status imported) */
  documentNumber: string | null;
}

export type ImportTextSource = TextSource;

/** Highest imported invoice number per year (for the numbering hint). */
export interface ImportNumberingYear {
  year: number;
  /** imported invoices and credit notes (stornos numbered in the invoice series count too) */
  count: number;
  /** of which credit notes */
  creditNotes: number;
  highest: string;
}

/** A finalized invoice a storno can be imported for (GET /api/document-imports/credit-targets). */
export interface CreditTarget {
  id: number;
  number: string;
  issueDate: string;
  clientName: string;
  taxMode: TaxMode;
  grossCents: number;
  /** finalized credit notes so far */
  creditedCents: number;
  source: "nesev" | "import";
}

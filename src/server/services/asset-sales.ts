import { and, asc, eq, isNotNull } from "drizzle-orm";
import { businessDisposalOf, type DisposalKind, formatAssetNumber, isDisposalIncomplete } from "../../shared/assets";
import { formatDate } from "../../shared/dates";
import { expenseTaxCents } from "../../shared/expenses";
import { formatCents, roundHalfAwayFromZero } from "../../shared/money";
import type { VatBasis } from "../../shared/tax-report";
import type { DbOrTx } from "../db/client";
import { fixedAssets } from "../db/schema";

// Sales of fixed assets (fixed_assets with disposalKind "sold"), used by the EAR, the UVA, the dashboard, the
// Kleinunternehmer limit and the accountant export. Two ways to record the proceeds:
//
// - Linked nesev invoice (disposalDocumentId): the invoice already is in the UVA, the dashboard and the payments. The
//   EAR only moves the asset's part from KZ 9040 to 9060. That part = disposalProceedsCents / invoice net, applied pro
//   rata to every revenue event of the invoice and of its credit notes (splitAssetParts), so partial payments and a
//   Storno work and nothing counts twice. A credit note that only corrects other items of the same invoice also takes
//   its pro-rata share: that shifts cents between 9040 and 9060, never the profit.
// - Manual (no invoice): disposalProceedsCents net + disposalTaxRateBp, paid on disposalPaidAt (null = open).
//   EAR: income at the payment date. UVA: manualSaleVatDate. The VAT is what was charged, on the full proceeds even
//   with a business share below 100 % (charged VAT is owed, § 11 Abs 12 UStG).
//
// Business share < 100 %: from 50 % on the proceeds are income in full, below that not at all (EStR 2000 Rz 479/480,
// shared/assets.ts businessDisposalOf); the remaining book value follows the same rule.
//
// Sales without the needed data (isDisposalIncomplete, e.g. from before nesev asked for it) count nowhere; the
// reports warn (incompleteSaleWarning), and the upload files are blocked (vat-form.ts incompleteSaleErrors).

export interface AssetSale {
  id: number;
  /** AV-0001 */
  number: string;
  name: string;
  disposalDate: string;
  /** net of VAT */
  proceedsCents: number;
  /** VAT charged (manual sales; 0 for linked ones, theirs is on the invoice) */
  taxCents: number;
  taxRateBp: number;
  paidAt: string | null;
  documentId: number | null;
  businessShareBp: number;
  incomplete: boolean;
}

/** All sold assets, by number. */
export function loadAssetSales(db: DbOrTx): AssetSale[] {
  return db
    .select()
    .from(fixedAssets)
    .where(and(isNotNull(fixedAssets.disposalDate), eq(fixedAssets.disposalKind, "sold" satisfies DisposalKind)))
    .orderBy(asc(fixedAssets.number))
    .all()
    .map((a) => {
      const linked = a.disposalDocumentId != null;
      const taxRateBp = linked ? 0 : (a.disposalTaxRateBp ?? 0);
      const proceedsCents = a.disposalProceedsCents ?? 0;
      return {
        id: a.id,
        number: formatAssetNumber(a.number),
        name: a.name,
        disposalDate: a.disposalDate!,
        proceedsCents,
        taxCents: expenseTaxCents(proceedsCents, taxRateBp),
        taxRateBp,
        paidAt: linked ? null : a.disposalPaidAt,
        documentId: a.disposalDocumentId,
        businessShareBp: a.businessShareBp,
        incomplete: isDisposalIncomplete(a),
      };
    });
}

/** Sales recorded without a nesev invoice that count in the reports. */
export const manualSales = (sales: readonly AssetSale[]) => sales.filter((s) => s.documentId == null && !s.incomplete);

/**
 * Day a manual sale's VAT belongs to. Ist: the payment (null = not paid yet). Soll: the disposal, or the payment if the
 * money came in before it (§ 19 Abs 2 Z 1 lit a UStG; BMF Ausfüllhilfe U1a 2025, Punkt 1: prepayments are taxed in
 * the month they are received).
 */
export function manualSaleVatDate(s: AssetSale, basis: VatBasis): string | null {
  if (basis === "cash") return s.paidAt;
  return s.paidAt && s.paidAt < s.disposalDate ? s.paidAt : s.disposalDate;
}

/** A sale the report leaves out: the link target and the German text of its warning. */
export interface IncompleteSale {
  id: number;
  number: string;
  name: string;
  /** its entry in the report's warnings */
  warning: string;
}

function incompleteSaleWarning(s: AssetSale): string {
  return `${s.number} ${s.name}: am ${formatDate(s.disposalDate)} verkauft (${formatCents(s.proceedsCents)}), Zahlungsdatum/USt-Satz fehlt — der Erlös ist in EAR und UVA nicht enthalten. In der Anlage „Ausscheiden bearbeiten“ und ergänzen.`;
}

export const toIncompleteSale = (s: AssetSale): IncompleteSale => ({ id: s.id, number: s.number, name: s.name, warning: incompleteSaleWarning(s) });

export interface AssetPart {
  sale: AssetSale;
  /** the asset's part of the event's amount (before the business share) */
  amountCents: number;
  /** what of it is income (businessDisposalOf) */
  businessCents: number;
  taxCents: number;
}

interface SplitEvent {
  documentId: number;
  date: string;
  /** income amount of the event (net, or gross for a Kleinunternehmer), signed */
  amountCents: number;
  taxCents: number;
}

/**
 * Parts of linked sales in each event (same order as `events`; pass ALL events of the documents, not just one year's,
 * so that the cumulative rounding makes the parts add up to exactly the proceeds). `invoiceOf`: the invoice a document
 * belongs to (itself, or a credit note's invoice); `invoiceNet`: that invoice's net total.
 */
export function splitAssetParts(
  events: readonly SplitEvent[],
  sales: readonly AssetSale[],
  invoiceOf: (documentId: number) => number,
  invoiceNet: (invoiceId: number) => number,
): AssetPart[][] {
  const byInvoice = new Map<number, AssetSale[]>();
  for (const s of sales) if (s.documentId != null) byInvoice.set(s.documentId, [...(byInvoice.get(s.documentId) ?? []), s]);
  const out: AssetPart[][] = events.map(() => []);
  if (byInvoice.size === 0) return out;

  /** amount and tax of a document's events so far */
  const seen = new Map<number, { amount: number; tax: number }>();
  const order = events.map((_, i) => i).sort((a, b) => events[a]!.date.localeCompare(events[b]!.date) || a - b);
  for (const i of order) {
    const e = events[i]!;
    const invoiceId = invoiceOf(e.documentId);
    const list = byInvoice.get(invoiceId);
    const net = list ? invoiceNet(invoiceId) : 0;
    if (!list || net <= 0) continue;
    const before = seen.get(e.documentId) ?? { amount: 0, tax: 0 };
    const after = { amount: before.amount + e.amountCents, tax: before.tax + e.taxCents };
    seen.set(e.documentId, after);
    let from = 0; // cumulative proceeds of the assets before this one, so several assets never exceed the invoice
    for (const sale of list) {
      const to = from + sale.proceedsCents;
      const partOf = (value: number) => roundHalfAwayFromZero((value * to) / net) - roundHalfAwayFromZero((value * from) / net);
      const [a0, a1] = [partOf(before.amount), partOf(after.amount)];
      out[i]!.push({
        sale,
        amountCents: a1 - a0,
        businessCents: businessDisposalOf(a1 - a0, sale.businessShareBp),
        taxCents: partOf(after.tax) - partOf(before.tax),
      });
      from = to;
    }
  }
  return out;
}

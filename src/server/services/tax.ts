import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { E1A_LABELS } from "../../shared/e1a";
import { formatOriginal, isEuroMissing, looksUnconverted, type OriginalAmount, originalAmountOf } from "../../shared/currency";
import { formatDate } from "../../shared/dates";
import { DOCUMENT_TYPE_LABELS } from "../../shared/documents";
import {
  acquisitionCostCents,
  calcExpenseTotals,
  categoryLabel,
  correctionKz,
  deductibleTaxCents,
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  expenseCostCents,
  expenseFullCents,
  expensePrivateCents,
  getExpenseCategory,
  incomeTaxCorrectionCents,
  isForeignVatSuspect,
  isReverseChargeWithoutTax,
  isSelfAssessed,
  type VatTreatment,
} from "../../shared/expenses";
import { BP_SCALE, formatBp, formatCents, roundHalfAwayFromZero } from "../../shared/money";
import { isForeignTaxMode, type TaxMode } from "../../shared/tax";
import {
  ACQUISITION_RATE_KZ,
  type KzMeta,
  REVENUE_RATE_KZ,
  type TaxPeriod,
  UVA_KZ,
  type UvaSection,
  uvaDueDate,
  type VatBasis,
  type VatPeriod,
  zmDueDate,
} from "../../shared/tax-report";
import { calcTotals, type TaxGroup } from "../../shared/totals";
import type { DbOrTx } from "../db/client";
import { bankMatches, bankTransactions, clients, documentItems, documents, expenseLines, expenses } from "../db/schema";
import { businessDisposalOf, disposalBookValueKz, formatAssetNumber, GWG_LIMIT_CENTS, HALF_BUSINESS_SHARE_BP, isBusinessProperty } from "../../shared/assets";
import { type AssetSale, type IncompleteSale, loadAssetSales, manualSales, manualSaleVatDate, splitAssetParts, toIncompleteSale } from "./asset-sales";
import { afaEntries, ASSET_CATEGORY, assetCreditText, type DeductedTwice, expensesDeductedTwice, expensesWithoutAsset, monthlyAfa } from "./assets";
import { csvAmount, toCsv } from "./export";
import { invoiceMissingSql } from "./mails";
import { getSettings } from "./settings";
import { smallBusinessChangeNote, type TaxStatusTimeline } from "../../shared/tax-status";
import { loadTaxStatus } from "./tax-status";

// Tax reports: UVA (U 30 Kennzahlen), ZM and EAR. A helper for preparing filings, not tax advice.
//
// Which date counts:
// - Revenue, accrual basis (Sollbesteuerung): the invoice/credit note issue date.
// - Revenue, cash basis (Istbesteuerung) and the EAR: payment events. An invoice's events are its bank_matches
//   (booking date, amount); when it is marked paid, the rest of (gross − matched − its credit notes) counts at
//   paidAt. Each payment takes its pro-rata share of what is open on that day, per VAT rate. A credit note reduces
//   what is open ("absorbed": it counts through the smaller payments after it); what it credits beyond that counts
//   on its own (refund matches, otherwise the credit note date, with a warning in the UVA). It never changes a payment
//   dated before it (§ 16 UStG), see invoiceCashEvents. Credit notes without an invoice count at their matches,
//   otherwise their issue date.
// - Expenses: domestic Vorsteuer follows the basis (cash: § 12 Abs. 1 Z 1 lit. a, deductible once paid);
//   and not before the invoice's date (it needs the invoice too); reverse charge / ig. acquisition / import EUSt always
//   use the issue date. EAR uses payment events. A supplier's credit (negative expense) works the same with the sign
//   turned: received when marked paid.
// - ZM: EU reverse-charge invoices in the period of the service (end of the service period, else its start, else the
//   issue date), independent of the basis: "Eine spätere Rechnungsausstellung hat keine Auswirkung auf den
//   maßgeblichen Meldezeitraum" (BMF U 13a, 27.02.2020). Credit notes by their own date: later changes are reported for
//   the period in which they happen (same source), but never before the service itself. A storno with a new invoice for
//   the same service isn't such a change; nesev can't tell it from a refund for sure, so computeZm warns.
// - EAR: expense lines with category "anlagen" are capitalized, not expensed. Instead the AfA of the year from
//   the Anlagenverzeichnis (fixed_assets, services/assets.ts) counts under E1a KZ 9130 (row "afa"), plus the
//   remaining book value of assets disposed in the year: scrapped → 9130 ("afa_abgang"), sold → 9210
//   ("buchwert_abgang"). Their VAT is unaffected: the input VAT of an asset purchase stays deductible at once.
// - Asset sales (services/asset-sales.ts): proceeds are income under KZ 9060 at payment. Sold with a nesev invoice:
//   the asset's part of that invoice's payments moves from 9040 to 9060. Sold without one: taxable revenue in the UVA
//   (000 + rate KZ, Kleinunternehmer 016) at the disposal (Soll) or payment (Ist), status at the disposal date.
// - Costs that are only partly deductible for income tax (Bewirtung 50 %) stay in full in expenses, profit and their
//   KZ (9200); the rest is a profit-increasing correction (KZ 9280): profitCents = Gewinn laut EAR,
//   taxProfitCents = after the corrections of E1a section 5.
//
// Steuerstatus (Kleinunternehmer, Soll/Ist) comes from the dated history (services/tax-status.ts), loaded once per
// report, never from the current settings:
// - Soll/Ist per document: an invoice uses the basis valid at its issue date (credit notes follow their invoice),
//   an expense the one at its Belegdatum. After a change, older items keep their basis, so nothing is dropped or
//   counted twice (§ 17 Abs 4 UStG, first sentence). Soll → Ist needs no more than that. Ist → Soll does: by the second
//   sentence, turnover supplied before the change and not paid yet is taxed in the first Voranmeldungszeitraum after it.
//   nesev doesn't do that: such an invoice still counts at its payment, i.e. too late unless it is paid in that first
//   period. basisChangeWarnings names the invoices (docs/tax-notes.md 7).
//   UvaReport.basis = the basis at the period's first day (changes are only accepted at period starts).
// - Kleinunternehmer: expenses of a Kleinunternehmer (by Belegdatum) have no Vorsteuer (UVA) and count gross in
//   the EAR; revenue counts gross in the EAR when the invoice was issued as Kleinunternehmer (its tax mode already
//   carries no VAT). UvaReport.smallBusiness / EarReport.gross = Kleinunternehmer on every day of the period.

const isoDay = (s: string) => s.slice(0, 10);
const GWG_CATEGORY = "hardware_gwg";

// ── Loaded data ─────────────────────────────────────────────────────────────────

/**
 * What the reports are computed from: each part is loaded on first use and then kept, so several reports over the same
 * data (the lock computes one per filing, services/tax-filings.ts) load it once. It never notices a write: create it for
 * one pass of reading, throw it away afterwards and never keep it across a write. Reports only read it; what they
 * change is their own copy.
 */
export class TaxData {
  private readonly kept = new Map<string, unknown>();
  constructor(readonly db: DbOrTx) {}

  /** `load()` on the first call for `key`, the same value afterwards. */
  once<T>(key: string, load: () => T): T {
    if (!this.kept.has(key)) this.kept.set(key, load());
    return this.kept.get(key) as T;
  }

  get settings() {
    return this.once("settings", () => getSettings(this.db));
  }
  get status() {
    return this.once("status", () => loadTaxStatus(this.db));
  }
  get docs() {
    return this.once("docs", () => loadDocs(this.db));
  }
  get sales() {
    return this.once("sales", () => loadAssetSales(this.db));
  }
  get expenses() {
    return this.once("expenses", () => loadExpenses(this.db));
  }
  /** expenses that count nowhere yet: without lines, or in a foreign currency without a euro amount */
  get incompleteExpenses() {
    return this.once("incompleteExpenses", () => loadIncompleteExpenses(this.db));
  }
}

/** Reports take the database, or data that is loaded already. */
export type TaxSource = DbOrTx | TaxData;

export const taxData = (source: TaxSource): TaxData => (source instanceof TaxData ? source : new TaxData(source));

// ── Money allocation ────────────────────────────────────────────────────────────

/** Slice of `value` for a payment that moves the cumulative paid share from `before` to `after` of `total`. */
function slice(value: number, total: number, before: number, after: number): number {
  if (total === 0) return before === 0 ? value : 0;
  return roundHalfAwayFromZero((value * after) / total) - roundHalfAwayFromZero((value * before) / total);
}

interface Payment {
  date: string;
  amountCents: number;
  note: string;
}

/** Payments capped so their sum never exceeds `cap`, sorted by date. */
function capPayments(payments: Payment[], cap: number): Payment[] {
  const out: Payment[] = [];
  let sum = 0;
  for (const p of [...payments].sort((a, b) => a.date.localeCompare(b.date))) {
    const amount = Math.min(p.amountCents, Math.max(0, cap - sum));
    if (amount <= 0) continue;
    out.push({ ...p, amountCents: amount });
    sum += amount;
  }
  return out;
}

// ── Revenue events ──────────────────────────────────────────────────────────────

export interface DocRef {
  id: number;
  type: "invoice" | "credit_note";
  number: string;
  issueDate: string;
  /** the document's date for the ZM, see serviceDateOf */
  serviceDate: string;
  clientName: string;
  clientCountry: string;
  clientUid: string;
  taxMode: TaxMode;
}

export interface RevenueEvent {
  doc: DocRef;
  date: string;
  /** signed (credit notes negative) */
  groups: TaxGroup[];
  netCents: number;
  taxCents: number;
  /** gross money of this event, signed (exact, unlike netCents + taxCents of the pro-rata slices) */
  amountCents: number;
  note: string;
}

interface LoadedDoc {
  ref: DocRef;
  status: string;
  paidAt: string | null;
  parentId: number | null;
  /** standalone storno of an invoice outside nesev: was that invoice paid? false → no cash (Ist/EAR) effect */
  externalInvoicePaid: boolean | null;
  totals: { groups: TaxGroup[]; grossCents: number };
  payments: Payment[];
}

type ServiceDates = { type: string; issueDate: string; servicePeriodStart: string | null; servicePeriodEnd: string | null };

/**
 * The date that puts a document into a ZM period (see header): end of the service period, else its start, else the issue
 * date; a credit note's own date, but not before the service of its invoice (`parent`).
 */
export function serviceDateOf(d: ServiceDates, parent?: ServiceDates | null): string {
  if (d.type !== "credit_note") return d.servicePeriodEnd ?? d.servicePeriodStart ?? d.issueDate;
  const service = parent ? serviceDateOf(parent) : d.issueDate;
  return service > d.issueDate ? service : d.issueDate;
}

function loadDocs(db: DbOrTx): LoadedDoc[] {
  const rows = db
    .select()
    .from(documents)
    .where(and(inArray(documents.type, ["invoice", "credit_note"]), ne(documents.status, "draft"), isNotNull(documents.number)))
    .all();
  if (rows.length === 0) return [];
  const ids = rows.map((d) => d.id);
  const items = db.select().from(documentItems).where(inArray(documentItems.documentId, ids)).all();
  const itemsByDoc = new Map<number, typeof items>();
  for (const i of items) itemsByDoc.set(i.documentId, [...(itemsByDoc.get(i.documentId) ?? []), i]);
  const rowById = new Map(rows.map((d) => [d.id, d]));
  const liveClients = new Map(db.select().from(clients).all().map((c) => [c.id, c]));

  const matches = db
    .select({ documentId: bankMatches.documentId, amountCents: bankMatches.amountCents, date: bankTransactions.bookingDate })
    .from(bankMatches)
    .innerJoin(bankTransactions, eq(bankMatches.transactionId, bankTransactions.id))
    .where(isNotNull(bankMatches.documentId))
    .all();
  const paymentsByDoc = new Map<number, Payment[]>();
  for (const m of matches) {
    const list = paymentsByDoc.get(m.documentId!) ?? [];
    list.push({ date: isoDay(m.date), amountCents: m.amountCents, note: "Zahlung (Bank)" });
    paymentsByDoc.set(m.documentId!, list);
  }

  return rows.map((d) => {
    const live = liveClients.get(d.clientId);
    const client = d.clientSnapshot ?? { name: live?.name ?? "", country: live?.country ?? "", uid: live?.uid ?? "" };
    const totals = calcTotals(itemsByDoc.get(d.id) ?? [], d.taxMode);
    return {
      ref: {
        id: d.id,
        type: d.type as "invoice" | "credit_note",
        number: d.number ?? "",
        issueDate: d.issueDate,
        serviceDate: serviceDateOf(d, d.parentId == null ? null : rowById.get(d.parentId)),
        clientName: client.name,
        clientCountry: client.country.toUpperCase(),
        clientUid: client.uid,
        taxMode: d.taxMode,
      },
      status: d.status,
      paidAt: d.paidAt ? isoDay(d.paidAt) : null,
      parentId: d.parentId,
      externalInvoicePaid: d.externalInvoicePaid ?? null,
      totals: { groups: totals.taxGroups, grossCents: totals.grossCents },
      payments: paymentsByDoc.get(d.id) ?? [],
    };
  });
}

// Cash basis: an invoice, its credit notes, payments and refunds are walked through in date order, so what counts on a
// day only depends on what is dated up to it: a later credit note never moves an earlier payment between the VAT rates
// (and never changes a filed period, § 16 UStG corrects in the period of the change).

/** Money (gross) with its split per rate, taken in slices; cumulative rounding, so the slices add up exactly. */
interface Pool {
  amount: number;
  taken: number;
  groups: TaxGroup[];
}

const newPool = (amount: number, groups: TaxGroup[]): Pool => ({ amount, taken: 0, groups });
const leftIn = (p: Pool) => p.amount - p.taken;
const isZero = (groups: TaxGroup[]) => groups.every((g) => g.netCents === 0 && g.taxCents === 0);

function takeFrom(p: Pool, cents: number): TaxGroup[] {
  const [before, after] = [p.taken, p.taken + cents];
  p.taken = after;
  return p.groups.map((g) => ({
    rateBp: g.rateBp,
    netCents: slice(g.netCents, p.amount, before, after),
    taxCents: slice(g.taxCents, p.amount, before, after),
  }));
}

/** What takeFrom hasn't handed out yet. */
function restOf(p: Pool): TaxGroup[] {
  if (p.taken === 0) return p.groups;
  return p.groups.map((g) => ({
    rateBp: g.rateBp,
    netCents: g.netCents - slice(g.netCents, p.amount, 0, p.taken),
    taxCents: g.taxCents - slice(g.taxCents, p.amount, 0, p.taken),
  }));
}

/** a + sign × b per rate */
function addGroups(a: TaxGroup[], b: TaxGroup[], sign: 1 | -1 = 1): TaxGroup[] {
  const out = a.map((g) => ({ ...g }));
  for (const g of b) {
    const t = out.find((x) => x.rateBp === g.rateBp);
    if (t) {
      t.netCents += sign * g.netCents;
      t.taxCents += sign * g.taxCents;
    } else out.push({ rateBp: g.rateBp, netCents: sign * g.netCents, taxCents: sign * g.taxCents });
  }
  return out;
}

function groupEvent(doc: LoadedDoc, date: string, amountCents: number, groups: TaxGroup[], note: string): RevenueEvent {
  const sign = doc.ref.type === "credit_note" ? -1 : 1;
  const signed = groups.filter((g) => g.netCents || g.taxCents).map((g) => ({ rateBp: g.rateBp, netCents: sign * g.netCents, taxCents: sign * g.taxCents }));
  return {
    doc: doc.ref,
    date,
    groups: signed,
    netCents: signed.reduce((s, g) => s + g.netCents, 0),
    taxCents: signed.reduce((s, g) => s + g.taxCents, 0),
    amountCents: sign * amountCents,
    note,
  };
}

/** Note of what a credit note gives back without a matched refund: counted at the credit note's date. */
const NO_REFUND_NOTE = "Gutschrift verrechnet";

/**
 * Cash events of an invoice and its credit notes.
 * - `open`: what the client still owes, split per rate. A payment takes its pro-rata slice of it.
 * - A credit note first reduces `open` ("absorbed": it shows up only in the smaller payments after it). If it settles
 *   the invoice, it absorbs the open rest exactly as split; what it credits beyond that is money already received: it
 *   counts at its refund (bank match), otherwise at the credit note's date. A difference between the rates only
 *   (credit for one item after a pro-rata part payment) counts at the credit note's date with an amount of 0.
 * - A payment above `open` (the client ignored the credit note) or a refund above what is due takes absorbed amounts
 *   back out: the credit note then counts on its own.
 * - Marked paid by hand, only the rest after the credit notes counts as received. A refund matched later was then paid
 *   out of money nesev never counted (the client had paid in full), so it changes nothing.
 */
function invoiceCashEvents(inv: LoadedDoc, creditNotes: LoadedDoc[]): RevenueEvent[] {
  const out: RevenueEvent[] = [];
  let open = newPool(inv.totals.grossCents, inv.totals.groups);
  let received = 0;
  const absorbed: { cn: LoadedDoc; pool: Pool }[] = [];
  /** credited, but already paid by the client: due back since `date` */
  const due: { cn: LoadedDoc; date: string; pool: Pool }[] = [];
  let settledByHand = false;
  const own = <T extends { cn: LoadedDoc }>(list: T[], cn: LoadedDoc) => [...list.filter((x) => x.cn === cn), ...list.filter((x) => x.cn !== cn)];

  const pay = (p: Payment) => {
    const before = leftIn(open);
    let amount = Math.min(p.amountCents, before);
    let groups = amount > 0 ? takeFrom(open, amount) : [];
    for (const a of [...absorbed].reverse()) {
      const x = Math.min(p.amountCents - amount, leftIn(a.pool));
      if (x <= 0) continue;
      const part = takeFrom(a.pool, x);
      groups = addGroups(groups, part);
      due.push({ cn: a.cn, date: p.date, pool: newPool(x, part) });
      amount += x;
    }
    if (amount <= 0) return;
    const total = received + Math.max(before, amount);
    const share = Math.round((amount / total) * 1000) / 10;
    out.push(groupEvent(inv, p.date, amount, groups, amount === total ? p.note : `${p.note}, ${share.toLocaleString("de-AT")} %`));
    received += amount;
  };

  const credit = (cn: LoadedDoc) => {
    const { grossCents, groups } = cn.totals;
    const left = leftIn(open);
    if (grossCents < left) {
      absorbed.push({ cn, pool: newPool(grossCents, groups) });
      open = newPool(left - grossCents, addGroups(restOf(open), groups, -1));
      return;
    }
    const rest = restOf(open);
    const beyond = addGroups(groups, rest, -1);
    if (left > 0) absorbed.push({ cn, pool: newPool(left, rest) });
    open = newPool(0, []);
    if (grossCents > left) due.push({ cn, date: cn.ref.issueDate, pool: newPool(grossCents - left, beyond) });
    else if (!isZero(beyond)) out.push(groupEvent(cn, cn.ref.issueDate, 0, beyond, "Berichtigung je Steuersatz (Gutschrift nach Teilzahlung)"));
  };

  const refund = (cn: LoadedDoc, p: Payment) => {
    let left = p.amountCents;
    for (const d of own(due, cn)) {
      const x = Math.min(left, leftIn(d.pool));
      if (x <= 0) continue;
      out.push(groupEvent(d.cn, p.date, x, takeFrom(d.pool, x), p.note));
      left -= x;
    }
    if (settledByHand) return;
    for (const a of own([...absorbed].reverse(), cn)) {
      const x = Math.min(left, leftIn(a.pool));
      if (x <= 0) continue;
      const part = takeFrom(a.pool, x);
      out.push(groupEvent(a.cn, p.date, x, part, p.note));
      open = newPool(leftIn(open) + x, addGroups(restOf(open), part));
      left -= x;
    }
  };

  // Same day: credit notes, bank payments, "bezahlt am" (the rest), refunds.
  const steps: { date: string; order: number; run: () => void }[] = [];
  for (const cn of [...creditNotes].sort((a, b) => a.ref.id - b.ref.id)) {
    steps.push({ date: cn.ref.issueDate, order: 0, run: () => credit(cn) });
    for (const p of capPayments(cn.payments, cn.totals.grossCents)) {
      steps.push({ date: p.date > cn.ref.issueDate ? p.date : cn.ref.issueDate, order: 3, run: () => refund(cn, p) });
    }
  }
  for (const p of inv.payments) steps.push({ date: p.date, order: 1, run: () => pay(p) });
  const paidAt = inv.status === "paid" ? inv.paidAt : null;
  if (paidAt) {
    const later = inv.payments.filter((p) => p.date > paidAt).reduce((s, p) => s + p.amountCents, 0);
    const run = () => {
      const rest = leftIn(open) - later;
      if (rest <= 0) return;
      pay({ date: paidAt, amountCents: rest, note: inv.payments.length ? "Restzahlung" : "Zahlung" });
      settledByHand = true;
    };
    steps.push({ date: paidAt, order: 2, run });
  }
  steps.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
  for (const s of steps) s.run();
  for (const d of due) if (leftIn(d.pool) > 0) out.push(groupEvent(d.cn, d.date, leftIn(d.pool), restOf(d.pool), NO_REFUND_NOTE));
  return out;
}

/** Cash events of a credit note without an invoice in nesev. */
function standaloneCreditEvents(cn: LoadedDoc): RevenueEvent[] {
  const pool = newPool(cn.totals.grossCents, cn.totals.groups);
  const out = capPayments(cn.payments, pool.amount).map((p) => groupEvent(cn, p.date, p.amountCents, takeFrom(pool, p.amountCents), p.note));
  // a storno of an invoice outside nesev that was never paid: that invoice was never income, so the storno isn't
  // either (Soll still corrects at its issue date, see the accrual branch)
  const rest = cn.externalInvoicePaid === false ? 0 : leftIn(pool);
  if (rest > 0) out.push(groupEvent(cn, cn.ref.issueDate, rest, takeFrom(pool, rest), NO_REFUND_NOTE));
  return out;
}

/** All revenue events (any date). `basis` "accrual" → issue dates; "cash" → payment events (see header). */
export function revenueEvents(source: TaxSource, basis: VatBasis): readonly RevenueEvent[] {
  const data = taxData(source);
  return data.once(`revenue:${basis}`, () => buildRevenueEvents(data.docs, basis));
}

function buildRevenueEvents(docs: LoadedDoc[], basis: VatBasis): RevenueEvent[] {
  if (basis === "accrual") return docs.map((d) => groupEvent(d, d.ref.issueDate, d.totals.grossCents, d.totals.groups, ""));

  const invoiceIds = new Set(docs.filter((d) => d.ref.type === "invoice").map((d) => d.ref.id));
  const creditNotesOf = new Map<number, LoadedDoc[]>();
  const standalone: LoadedDoc[] = [];
  for (const d of docs) {
    if (d.ref.type !== "credit_note") continue;
    if (d.parentId != null && invoiceIds.has(d.parentId)) creditNotesOf.set(d.parentId, [...(creditNotesOf.get(d.parentId) ?? []), d]);
    else standalone.push(d);
  }
  return [
    ...docs.filter((d) => d.ref.type === "invoice").flatMap((d) => invoiceCashEvents(d, creditNotesOf.get(d.ref.id) ?? [])),
    ...standalone.flatMap(standaloneCreditEvents),
  ];
}

/** Date that picks a document's Steuerstatus: its issue date; a credit note on an invoice uses the invoice's. */
function statusDates(docs: LoadedDoc[]): Map<number, string> {
  const byId = new Map(docs.map((d) => [d.ref.id, d]));
  const out = new Map<number, string>();
  for (const d of docs) {
    const parent = d.ref.type === "credit_note" && d.parentId != null ? byId.get(d.parentId) : undefined;
    out.set(d.ref.id, parent?.ref.type === "invoice" ? parent.ref.issueDate : d.ref.issueDate);
  }
  return out;
}

/** Soll/Ist per document (see header). */
function docBases(docs: LoadedDoc[], status: TaxStatusTimeline): Map<number, VatBasis> {
  return new Map([...statusDates(docs)].map(([id, date]) => [id, status.vatBasisAt(date)]));
}

/** Revenue events for the UVA: each document on the Soll/Ist basis valid for it (docBases). */
function uvaRevenueEvents(data: TaxData): readonly RevenueEvent[] {
  return data.once("uvaRevenue", () => {
    const bases = docBases(data.docs, data.status);
    const used = new Set(bases.values());
    const out: RevenueEvent[] = [];
    for (const basis of ["accrual", "cash"] as const) {
      if (used.has(basis)) out.push(...revenueEvents(data, basis).filter((e) => bases.get(e.doc.id) === basis));
    }
    return out;
  });
}

/**
 * Invoice id → gross amount still open at the end of `to`: gross − credit notes − payments + refunds, each counted only up
 * to that date. Payments and refunds come from `cashEvents` (invoiceCashEvents), which know a hand-marked paidAt.
 */
function openInvoicesAt(docs: LoadedDoc[], cashEvents: readonly RevenueEvent[], to: string): Map<number, number> {
  const open = new Map(docs.filter((d) => d.ref.type === "invoice" && d.ref.issueDate <= to).map((d) => [d.ref.id, d.totals.grossCents]));
  const add = (id: number, cents: number) => {
    if (open.has(id)) open.set(id, open.get(id)! + cents);
  };
  const invoiceOf = new Map<number, number>();
  for (const d of docs) {
    if (d.ref.type === "invoice") invoiceOf.set(d.ref.id, d.ref.id);
    else if (d.parentId != null) {
      invoiceOf.set(d.ref.id, d.parentId);
      if (d.ref.issueDate <= to) add(d.parentId, -d.totals.grossCents);
    }
  }
  for (const e of cashEvents) if (e.date <= to && invoiceOf.has(e.doc.id)) add(invoiceOf.get(e.doc.id)!, -e.amountCents);
  return open;
}

const MAX_LISTED = 5;
const amountList = (items: readonly { name: string; cents: number }[]) =>
  items
    .slice(0, MAX_LISTED)
    .map((i) => `${i.name} (${formatCents(i.cents)})`)
    .join(", ") + (items.length > MAX_LISTED ? ` und ${items.length - MAX_LISTED} weitere` : "");

/**
 * § 17 Abs 4 UStG: Soll/Ist may only change at the start of a year, and after Ist → Soll everything supplied before and
 * not paid yet is taxed in the first Voranmeldungszeitraum after the change. nesev counts it at its payment (see header),
 * so say what is missing in the period of the change, and what comes too late in a later one. Only where the figures of
 * `period` differ from the law: an invoice paid within the period of the change is right either way.
 */
function basisChangeWarnings(status: TaxStatusTimeline, docs: LoadedDoc[], events: readonly RevenueEvent[], sales: readonly AssetSale[], period: TaxPeriod): string[] {
  const changes = status.basisChanges();
  const out: string[] = [];
  for (const c of changes) {
    if (!inRange(c.date, period) || c.date.endsWith("-01-01")) continue;
    out.push(
      `Wechsel zur ${c.to === "accrual" ? "Soll" : "Ist"}besteuerung am ${formatDate(c.date)}: Die Besteuerungsart darf nur zum Beginn eines Jahres wechseln (§ 17 Abs. 4 UStG). Bitte den Steuerstatus prüfen. nesev rechnet jeden Beleg nach der Besteuerung, die an seinem Datum galt.`,
    );
  }

  /** the Ist → Soll change that ended the cash basis of something dated `date` */
  const changeAfter = (date: string) => (status.vatBasisAt(date) === "cash" ? changes.find((c) => c.to === "accrual" && c.date > date) : undefined);
  const untaxed = new Map<string, { name: string; cents: number }[]>();
  const late = new Map<string, { name: string; cents: number }>();
  const addUntaxed = (date: string, name: string, cents: number) => untaxed.set(date, [...(untaxed.get(date) ?? []), { name, cents }]);
  const addLate = (key: string, name: string, cents: number) => late.set(key, { name, cents: (late.get(key)?.cents ?? 0) + cents });

  // only domestic turnover with VAT: the rest is exempt or not taxable here at any time
  const cashInvoices = new Map(docs.filter((d) => d.ref.type === "invoice" && d.ref.taxMode === "AT_DOMESTIC").flatMap((d) => (changeAfter(d.ref.issueDate) ? [[d.ref.id, changeAfter(d.ref.issueDate)!.date] as const] : [])));
  if (cashInvoices.size) {
    const open = openInvoicesAt(docs, events, period.to);
    for (const d of [...docs].sort((a, b) => a.ref.issueDate.localeCompare(b.ref.issueDate) || a.ref.id - b.ref.id)) {
      const change = cashInvoices.get(d.ref.id);
      if (change && inRange(change, period) && (open.get(d.ref.id) ?? 0) > 0) addUntaxed(change, d.ref.number, open.get(d.ref.id)!);
    }
    for (const e of events) {
      const change = cashInvoices.get(e.doc.id);
      if (change && change < period.from && inRange(e.date, period)) addLate(`d${e.doc.id}`, e.doc.number, e.amountCents);
    }
  }
  for (const s of manualSales(sales)) {
    const change = changeAfter(s.disposalDate)?.date;
    if (!change || !s.taxCents || status.smallBusinessAt(s.disposalDate)) continue;
    const [name, cents] = [`Anlagenverkauf ${s.number}`, s.proceedsCents + s.taxCents];
    if (inRange(change, period) && (!s.paidAt || s.paidAt > period.to)) addUntaxed(change, name, cents);
    if (change < period.from && s.paidAt && inRange(s.paidAt, period)) addLate(`a${s.id}`, name, cents);
  }

  for (const [date, items] of untaxed) {
    out.push(
      `Wechsel von Ist- auf Sollbesteuerung am ${formatDate(date)}: Leistungen von davor, die noch nicht bezahlt waren, gehören in die erste UVA nach dem Wechsel (§ 17 Abs. 4 UStG). nesev rechnet sie erst bei der Zahlung, sie fehlen hier also: ${amountList(items)}, offen inkl. USt. Bitte selbst ergänzen und im Zweifel mit dem Finanzamt oder einer Steuerberatung klären.`,
    );
  }
  if (late.size) {
    out.push(
      `Rechnungen aus der Zeit der Istbesteuerung, hier erst mit der Zahlung enthalten: ${amountList([...late.values()])} inkl. USt. Nach dem Wechsel zur Sollbesteuerung gehören sie schon in die erste UVA danach (§ 17 Abs. 4 UStG). Hast du sie dort ergänzt, sind sie hier doppelt.`,
    );
  }
  return out;
}

/**
 * Kleinunternehmer ↔ regular: the input VAT of what is still in use has to be corrected in KZ 063 (§ 12 Abs 10-13 UStG; U 1a
 * note 33: "Dies gilt auch bei Übergang von einer unechten Steuerbefreiung zur Regelbesteuerung und umgekehrt"). nesev
 * doesn't compute it.
 */
function smallBusinessChangeWarnings(status: TaxStatusTimeline, period: TaxPeriod): string[] {
  return status
    .smallBusinessChanges()
    .filter((c) => inRange(c.date, period))
    .map((c) => `${smallBusinessChangeNote(c)} nesev rechnet das nicht: Bitte selbst in KZ 063 ergänzen und im Zweifel mit dem Finanzamt oder einer Steuerberatung klären.`);
}

// ── Expense events ──────────────────────────────────────────────────────────────

export interface ExpenseRef {
  id: number;
  number: string;
  supplierName: string;
  supplierCountry: string;
  supplierUid: string;
  issueDate: string;
  vatTreatment: VatTreatment;
  /** the only receipt is a mail that merely confirms the payment */
  invoiceMissing?: true;
  originalCurrency: string | null;
  /** the euro amount is probably the foreign one, not converted; not when the bank debited just that */
  unconverted?: true;
}

export interface ExpenseEvent {
  expense: ExpenseRef;
  date: string;
  category: string;
  rateBp: number;
  netCents: number;
  /** charged or self-assessed tax */
  taxCents: number;
  /** deductible part of taxCents (× deductibleBp × businessShareBp; before the Kleinunternehmer check) */
  deductibleCents: number;
  /** Privatanteil (no Betriebsausgabe, see expensePrivateCents) */
  privateCents: number;
  note: string;
}

interface LoadedExpense {
  ref: ExpenseRef;
  paidAt: string | null;
  grossCents: number;
  lines: {
    category: string;
    rateBp: number;
    netCents: number;
    taxCents: number;
    deductibleCents: number;
    privateCents: number;
    /** Anschaffungskosten regardless of the share (acquisitionCostCents), not Kleinunternehmer */
    acquisitionCents: number;
  }[];
  payments: Payment[];
}

function loadExpenses(db: DbOrTx): LoadedExpense[] {
  const rows = db.select().from(expenses).all();
  if (rows.length === 0) return [];
  const lines = db.select().from(expenseLines).all();
  const linesBy = new Map<number, typeof lines>();
  for (const l of lines) linesBy.set(l.expenseId, [...(linesBy.get(l.expenseId) ?? []), l]);
  const matches = db
    .select({ expenseId: bankMatches.expenseId, amountCents: bankMatches.amountCents, date: bankTransactions.bookingDate })
    .from(bankMatches)
    .innerJoin(bankTransactions, eq(bankMatches.transactionId, bankTransactions.id))
    .where(isNotNull(bankMatches.expenseId))
    .all();
  const paymentsBy = new Map<number, Payment[]>();
  for (const m of matches) {
    paymentsBy.set(m.expenseId!, [...(paymentsBy.get(m.expenseId!) ?? []), { date: isoDay(m.date), amountCents: m.amountCents, note: "Zahlung (Bank)" }]);
  }

  const withoutInvoice = new Set(db.select({ id: expenses.id }).from(expenses).where(sql`${invoiceMissingSql}`).all().map((e) => e.id));
  const out: LoadedExpense[] = [];
  for (const e of rows) {
    const ls = (linesBy.get(e.id) ?? []).sort((a, b) => a.position - b.position);
    if (ls.length === 0 || isEuroMissing(e)) continue; // draft receipt without lines, or no euro amount yet
    const treatment = e.vatTreatment as VatTreatment;
    const payments = paymentsBy.get(e.id) ?? [];
    out.push({
      ref: {
        id: e.id,
        number: e.number ?? "",
        supplierName: e.supplierName,
        supplierCountry: e.supplierCountry,
        supplierUid: e.supplierUid,
        issueDate: e.issueDate,
        vatTreatment: treatment,
        ...(withoutInvoice.has(e.id) && { invoiceMissing: true as const }),
        originalCurrency: e.originalCurrency,
        ...(looksUnconverted(e) && payments.reduce((t, p) => t + p.amountCents, 0) !== e.grossCents && { unconverted: true as const }),
      },
      paidAt: e.paidAt ? isoDay(e.paidAt) : null,
      grossCents: calcExpenseTotals(ls, treatment).grossCents,
      lines: ls.map((l) => {
        const taxCents = treatment === "none" ? 0 : l.taxCents;
        return {
          category: l.category,
          rateBp: l.taxRateBp,
          netCents: l.netCents,
          taxCents,
          deductibleCents: treatment === "none" ? 0 : deductibleTaxCents(l),
          privateCents: expensePrivateCents({ ...l, taxCents }, treatment),
          acquisitionCents: acquisitionCostCents({ ...l, taxCents }, treatment, false),
        };
      }),
      payments,
    });
  }
  return out;
}

interface IncompleteExpenses {
  /** dates of the expenses without lines */
  withoutLines: string[];
  euroMissing: { issueDate: string; paidAt: string | null; treatment: VatTreatment; label: string; refund: boolean }[];
}

/** isForeignVatSuspect, for the UVA and the year checklist */
export const FOREIGN_VAT_TEXT =
  "Der Lieferant sitzt im Ausland oder die Rechnung ist in Fremdwährung, und eine ATU-Nummer fehlt. Ausländische Umsatzsteuer ist in Österreich nicht als Vorsteuer abziehbar (§ 12 Abs. 1 Z 1 UStG): Steht sie auf der Rechnung, die Ausgabe auf „ohne USt“ stellen, mit dem Bruttobetrag als Kosten. Steht keine Steuer darauf, passt bei Leistungen aus dem Ausland meist „Reverse Charge“. Hat der Lieferant österreichische Umsatzsteuer verrechnet, passt es so; trag dann seine ATU-Nummer ein.";

const foreignLabel = (e: { number: string | null; supplierName: string }, original: OriginalAmount) =>
  `${[e.number, e.supplierName].filter(Boolean).join(" ") || "Beleg"} (${formatOriginal(original)})`;

function loadIncompleteExpenses(db: DbOrTx): IncompleteExpenses {
  const withLines = new Set(db.select({ id: expenseLines.expenseId }).from(expenseLines).all().map((l) => l.id));
  const rows = db.select().from(expenses).orderBy(expenses.issueDate, expenses.id).all();
  return {
    withoutLines: rows.filter((e) => !withLines.has(e.id) && !isEuroMissing(e)).map((e) => e.issueDate),
    euroMissing: rows.filter(isEuroMissing).map((e) => ({
      issueDate: e.issueDate,
      paidAt: e.paidAt && isoDay(e.paidAt),
      treatment: e.vatTreatment as VatTreatment,
      label: foreignLabel(e, originalAmountOf(e)!),
      refund: e.originalCents! < 0,
    })),
  };
}

/**
 * Expenses without lines (unvollständig, e.g. a dropped receipt) or euro amount, dated in [from, to]: excluded from reports.
 * `countsOn`: the day one without a euro amount would count in the report.
 */
function incompleteExpenseWarning(data: TaxData, from: string, to: string, countsOn: (e: IncompleteExpenses["euroMissing"][number]) => string): string[] {
  const { withoutLines, euroMissing } = data.incompleteExpenses;
  const n = withoutLines.filter((date) => date >= from && date <= to).length;
  const missing = euroMissing.filter((e) => countsOn(e) >= from && countsOn(e) <= to);
  const refunds = missing.some((e) => e.refund) ? " Bei Gutschriften den Euro-Betrag in der Ausgabe eintragen." : "";
  return [
    ...(n ? [`${n} unvollständige ${n === 1 ? "Ausgabe" : "Ausgaben"} (ohne Positionen) in diesem Zeitraum nicht berücksichtigt.`] : []),
    ...(missing.length ? [`Euro-Betrag fehlt, deshalb nicht berücksichtigt: ${missing.map((e) => e.label).join(", ")}. Ordne die Bankbuchung zu oder trage den Betrag in Euro ein.${refunds}`] : []),
  ];
}

/** The same number in euros as in the foreign currency: counted, but probably wrong. */
function unconvertedWarning(data: TaxData, ids: ReadonlySet<number>): string[] {
  if (!ids.size) return [];
  const rows = data.db.select().from(expenses).where(inArray(expenses.id, [...ids])).orderBy(expenses.issueDate, expenses.id).all();
  return [
    `Fremdwährung vermutlich nicht umgerechnet: ${rows.map((e) => foreignLabel(e, originalAmountOf(e)!)).join(", ")}. In der Ausgabe steht derselbe Betrag in Euro. Leere ihn dort und ordne die Bankbuchung zu, oder trage den richtigen Euro-Betrag ein.`,
  ];
}

function expenseEventsAt(e: LoadedExpense, date: string, before: number, after: number, note: string): ExpenseEvent[] {
  return e.lines.map((l) => ({
    expense: e.ref,
    date,
    category: l.category,
    rateBp: l.rateBp,
    netCents: slice(l.netCents, e.grossCents, before, after),
    taxCents: slice(l.taxCents, e.grossCents, before, after),
    deductibleCents: slice(l.deductibleCents, e.grossCents, before, after),
    privateCents: slice(l.privateCents, e.grossCents, before, after),
    note,
  }));
}

/**
 * Payments of an expense, signed like its total: a supplier's credit (negative total) is money received (bank matches are
 * stored positive). Lines that cancel out leave nothing to pay, but still count when marked paid (an event of 0).
 */
function expensePayments(e: LoadedExpense): Payment[] {
  const sign = e.grossCents < 0 ? -1 : 1;
  const payments = capPayments(e.payments, Math.abs(e.grossCents)).map((p) => ({ ...p, amountCents: sign * p.amountCents }));
  const rest = e.grossCents - payments.reduce((s, p) => s + p.amountCents, 0);
  if (e.paidAt && (rest || !payments.length)) payments.push({ date: e.paidAt, amountCents: rest, note: payments.length ? "Restzahlung" : "Zahlung" });
  return payments;
}

/** Payment events of every expense line, for the EAR. */
const expensePaymentEvents = (data: TaxData): readonly ExpenseEvent[] => data.once("expensePayments", () => data.expenses.flatMap(expenseCashEvents));

function expenseCashEvents(e: LoadedExpense): ExpenseEvent[] {
  const payments = expensePayments(e);
  const out: ExpenseEvent[] = [];
  let cum = 0;
  for (const p of payments) {
    out.push(...expenseEventsAt(e, p.date, cum, cum + p.amountCents, p.note));
    cum += p.amountCents;
  }
  return out;
}

/**
 * Expense line events for the UVA: domestic per basis (valid at the Belegdatum), self-assessed/import by issue date.
 * Cash basis: a payment before the invoice's date counts at that date, the deduction needs both (§ 12 Abs 1 Z 1 lit a UStG).
 */
function uvaExpenseEvents(data: TaxData): readonly ExpenseEvent[] {
  return data.once("uvaExpenses", () =>
    data.expenses.flatMap((e) => {
      if (data.status.vatBasisAt(e.ref.issueDate) === "accrual" || e.ref.vatTreatment !== "domestic") return expenseEventsAt(e, e.ref.issueDate, 0, e.grossCents, "");
      return expenseCashEvents(e).map((x) => (x.date < e.ref.issueDate ? { ...x, date: e.ref.issueDate, note: `${x.note} am ${formatDate(x.date)}, vor der Rechnung` } : x));
    }),
  );
}

// ── UVA ─────────────────────────────────────────────────────────────────────────

export interface UvaSource {
  /** asset: a sale of a fixed asset (id/number/party = the asset) */
  kind: "document" | "expense" | "asset";
  id: number;
  /** invoice / credit note for documents */
  docType?: "invoice" | "credit_note";
  number: string;
  date: string;
  party: string;
  netCents: number;
  taxCents: number;
  note: string;
}

export interface UvaLine {
  kz: string;
  label: string;
  section: UvaSection;
  /** Bemessungsgrundlage (or the amount for KZ without a tax column) */
  amountCents: number;
  /** Umsatzsteuer column; null when the KZ has none */
  taxCents: number | null;
  sources: UvaSource[];
}

export interface UvaInfoLine {
  key: "eu_services" | "third_country" | "unassigned";
  label: string;
  hint: string;
  netCents: number;
  sources: UvaSource[];
}

export interface UvaReport {
  period: TaxPeriod;
  /** Soll/Ist valid at the period's first day */
  basis: VatBasis;
  vatPeriod: VatPeriod;
  /** Kleinunternehmer on every day of the period */
  smallBusiness: boolean;
  /**
   * false: such a Kleinunternehmer with nothing but exempt turnover. With any other Kennzahl a UVA is needed, also if they
   * add up to 0 (e.g. reverse charge owed next to the Vorsteuer of an older invoice paid now).
   */
  required: boolean;
  euServicesIn021: boolean;
  dueDate: string;
  lines: UvaLine[];
  info: UvaInfoLine[];
  /** Σ USt (incl. self-assessed) */
  vatCents: number;
  /** Σ abziehbare Vorsteuer: 060 + 061 + 065 + 066 − 067 */
  inputVatCents: number;
  /** KZ 095: > 0 Zahllast, < 0 Gutschrift */
  resultCents: number;
  warnings: string[];
  /** asset sales of the period without VAT rate / payment date (each also a warning) */
  incompleteSales: IncompleteSale[];
  empty: boolean;
  /** what was moved between Kennzahlen, compared with the plain sum of the documents */
  adjustments: UvaAdjustment[];
}

export interface UvaAdjustment {
  kz: string;
  amountCents: number;
  /** negative: a KZ that would be negative went to 090/067 · prior_year (U1): credit note for turnover of an earlier year */
  reason: "negative" | "prior_year";
}

export interface UvaOptions {
  /** list EU B2B services (place of supply abroad) in KZ 000 and 021 instead of ZM-only */
  euServicesIn021?: boolean;
  /** the annual return U1: signed Kennzahlen, prior-year credit notes in KZ 090 (rules and sources: services/u1.ts) */
  annual?: boolean;
}

const KZ_TAX_COLUMN = new Set(["022", "029", "006", "037", "056", "057", "072", "073", "008", "088"]);
/** KZ with only a tax amount (no Bemessungsgrundlage column) */
const KZ_TAX_ONLY = new Set(["056", "057"]);

class Acc {
  amount = 0;
  tax = 0;
  sources = new Map<string, UvaSource>();
  add(amount: number, tax: number, src: Omit<UvaSource, "netCents" | "taxCents">, srcNet = amount, srcTax = tax) {
    this.amount += amount;
    this.tax += tax;
    const key = `${src.kind}-${src.id}-${src.date}`;
    const prev = this.sources.get(key);
    if (prev) {
      prev.netCents += srcNet;
      prev.taxCents += srcTax;
    } else this.sources.set(key, { ...src, netCents: srcNet, taxCents: srcTax });
  }
  list(): UvaSource[] {
    return [...this.sources.values()].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  }
}

function docSource(e: RevenueEvent): Omit<UvaSource, "netCents" | "taxCents"> {
  return { kind: "document", id: e.doc.id, docType: e.doc.type, number: e.doc.number, date: e.date, party: e.doc.clientName, note: e.note };
}

function expenseSource(e: ExpenseEvent): Omit<UvaSource, "netCents" | "taxCents"> {
  return { kind: "expense", id: e.expense.id, number: e.expense.number, date: e.date, party: e.expense.supplierName, note: e.note };
}

function saleSource(s: AssetSale, date: string, note: string): Omit<UvaSource, "netCents" | "taxCents"> {
  return { kind: "asset", id: s.id, number: s.number, date, party: s.name, note };
}

const inRange = (date: string, p: TaxPeriod) => date >= p.from && date <= p.to;

/**
 * Credit notes whose invoice was taxed before the period only (Soll: its issue date, Ist: every payment). Payments after
 * the period don't count: they must never change the figures of a year that is over.
 */
function priorYearCredits(docs: LoadedDoc[], events: readonly RevenueEvent[], { from, to }: TaxPeriod): Set<number> {
  const lastTaxed = new Map<number, string>();
  for (const e of events) if (e.date <= to && e.date > (lastTaxed.get(e.doc.id) ?? "")) lastTaxed.set(e.doc.id, e.date);
  return new Set(
    docs.filter((d) => d.ref.type === "credit_note" && d.parentId != null && (lastTaxed.get(d.parentId) ?? from) < from).map((d) => d.ref.id),
  );
}

export function computeUva(source: TaxSource, period: TaxPeriod, options: UvaOptions = {}): UvaReport {
  const data = taxData(source);
  const { status, docs, sales } = data;
  const basis = status.vatBasisAt(period.from);
  const euIn021 = options.euServicesIn021 ?? false;
  const acc = new Map<string, Acc>(UVA_KZ.map((k) => [k.kz, new Acc()]));
  const kz = (k: string) => acc.get(k)!;
  const info = { eu_services: new Acc(), third_country: new Acc(), unassigned: new Acc() };
  const warnings: string[] = [];
  const adjustments: UvaAdjustment[] = [];
  const moved = (kz: string, amountCents: number, reason: UvaAdjustment["reason"]) => {
    if (amountCents) adjustments.push({ kz, amountCents, reason });
  };

  const allRevenue = uvaRevenueEvents(data);
  const revenue = allRevenue.filter((e) => inRange(e.date, period));
  const priorCredits = options.annual ? priorYearCredits(docs, allRevenue, period) : new Set<number>();
  for (const e of revenue) {
    const src = docSource(e);
    const prior = priorCredits.has(e.doc.id);
    switch (e.doc.taxMode) {
      case "AT_DOMESTIC":
        for (const g of e.groups) {
          const rateKz = REVENUE_RATE_KZ[g.rateBp];
          if (rateKz && prior) {
            kz("090").add(g.taxCents, 0, src, g.netCents, g.taxCents);
            moved("000", -g.netCents, "prior_year");
            moved(rateKz, -g.netCents, "prior_year");
            moved("090", g.taxCents, "prior_year");
            continue;
          }
          if (!rateKz) {
            info.unassigned.add(g.netCents, g.taxCents, src);
            continue;
          }
          kz("000").add(g.netCents, 0, src, g.netCents, g.taxCents);
          kz(rateKz).add(g.netCents, g.taxCents, src);
        }
        break;
      case "EU_REVERSE_CHARGE":
        info.eu_services.add(e.netCents, 0, src);
        if (euIn021) {
          kz("000").add(e.netCents, 0, src);
          kz("021").add(e.netCents, 0, src);
        }
        if (!e.doc.clientUid.trim()) warnings.push(`${e.doc.number}: Reverse Charge ohne UID des Kunden.`);
        break;
      case "THIRD_COUNTRY":
        info.third_country.add(e.netCents, 0, src);
        break;
      case "SMALL_BUSINESS":
        if (prior) {
          moved("000", -e.netCents, "prior_year");
          moved("016", -e.netCents, "prior_year");
          break;
        }
        kz("000").add(e.netCents, 0, src);
        kz("016").add(e.netCents, 0, src);
        break;
    }
  }

  // Fixed assets sold without a nesev invoice (linked invoices are in the revenue above)
  for (const s of manualSales(sales)) {
    const smallBusiness = status.smallBusinessAt(s.disposalDate);
    const date = manualSaleVatDate(s, status.vatBasisAt(s.disposalDate));
    if (!date || !inRange(date, period)) continue;
    const src = saleSource(s, date, "Anlagenverkauf");
    const rateKz = REVENUE_RATE_KZ[s.taxRateBp];
    if (smallBusiness) {
      kz("000").add(s.proceedsCents + s.taxCents, 0, src);
      kz("016").add(s.proceedsCents + s.taxCents, 0, src);
    } else if (rateKz) {
      kz("000").add(s.proceedsCents, 0, src, s.proceedsCents, s.taxCents);
      kz(rateKz).add(s.proceedsCents, s.taxCents, src);
    } else info.unassigned.add(s.proceedsCents, 0, src);
  }
  // the day it will count on; without a payment date the disposal is the best guess
  const incomplete = sales.filter((s) => s.incomplete && inRange(manualSaleVatDate(s, status.vatBasisAt(s.disposalDate)) ?? s.disposalDate, period)).map(toIncompleteSale);
  warnings.push(...incomplete.map((s) => s.warning));
  warnings.push(...basisChangeWarnings(status, docs, allRevenue, sales, period));
  warnings.push(...smallBusinessChangeWarnings(status, period));
  const unrefunded = [...new Set(revenue.filter((e) => e.note === NO_REFUND_NOTE).map((e) => e.doc.number))];
  if (unrefunded.length) {
    warnings.push(
      `Gutschrift ohne zugeordnete Rückzahlung (${unrefunded.join(", ")}): Sie zählt hier mit ihrem Belegdatum. Bei Istbesteuerung zählt der Tag, an dem du zurückzahlst. Ordne die Rückzahlung im Bankimport zu, bevor du diesen Zeitraum abgibst; hast du noch nicht zurückgezahlt, gehört sie erst in den Zeitraum der Rückzahlung.`,
    );
  }

  const foreignVat = new Set<string>();
  const untaxed = new Set<string>();
  const withoutInvoice = new Set<string>();
  const unconverted = new Set<number>();
  for (const e of uvaExpenseEvents(data).filter((x) => inRange(x.date, period))) {
    const src = expenseSource(e);
    // Kleinunternehmer (at the Belegdatum): no Vorsteuerabzug (§ 12 Abs. 1 iVm § 6 Abs. 1 Z 27); self-assessed tax stays owed
    const vst = status.smallBusinessAt(e.expense.issueDate) ? 0 : e.deductibleCents;
    if (e.expense.unconverted && (vst || isSelfAssessed(e.expense.vatTreatment))) unconverted.add(e.expense.id);
    switch (e.expense.vatTreatment) {
      case "domestic":
        if (vst) kz("060").add(vst, 0, src, e.netCents, vst);
        if (vst && e.expense.invoiceMissing) withoutInvoice.add(e.expense.number || e.expense.supplierName);
        if (isForeignVatSuspect(e.expense, vst !== 0)) foreignVat.add(e.expense.number || e.expense.supplierName);
        break;
      case "import":
        if (vst) kz("061").add(vst, 0, src, e.netCents, vst);
        break;
      case "reverse_charge":
        kz("057").add(e.netCents, e.taxCents, src);
        if (isReverseChargeWithoutTax("reverse_charge", e)) untaxed.add(e.expense.number || e.expense.supplierName);
        if (vst) kz("066").add(vst, 0, src, e.netCents, vst);
        break;
      case "ig_acquisition": {
        const rateKz = ACQUISITION_RATE_KZ[e.rateBp];
        kz("070").add(e.netCents, 0, src, e.netCents, e.taxCents);
        if (rateKz) kz(rateKz).add(e.netCents, rateKz === "071" ? 0 : e.taxCents, src);
        else warnings.push(`${e.expense.number || e.expense.supplierName}: ig. Erwerb mit unbekanntem Steuersatz ${e.rateBp / 100} %.`);
        if (vst) kz("065").add(vst, 0, src, e.netCents, vst);
        break;
      }
      case "none":
        break;
    }
  }

  if (withoutInvoice.size) {
    warnings.push(
      `Vorsteuer ohne Rechnung in KZ 060 (${[...withoutInvoice].join(", ")}): Als Beleg gibt es nur eine Zahlungsbestätigung per Mail. Für den Vorsteuerabzug brauchst du eine Rechnung (§ 12 Abs. 1 Z 1 iVm § 11 UStG). Hol sie beim Lieferanten und lade sie bei der Ausgabe hoch.`,
    );
  }
  if (untaxed.size) {
    warnings.push(
      `Reverse Charge ohne USt. (${[...untaxed].join(", ")}), sie fehlt in KZ 057: Die österreichische Steuer schuldest du als Empfänger (§ 19 Abs. 1 UStG), meist 20 %. In der Ausgabe den Satz eintragen. Ist die Leistung in Österreich steuerfrei oder liegt ihr Leistungsort im Ausland (z. B. Hotel, Restaurant oder Taxi dort, § 3a Abs. 9 bis 11 UStG), die Ausgabe auf „ohne USt“ stellen.`,
    );
  }
  if (foreignVat.size) {
    warnings.push(
      `Vorsteuer vermutlich nicht abziehbar, in KZ 060 (${[...foreignVat].join(", ")}): ${FOREIGN_VAT_TEXT}`,
    );
  }

  // FinanzOnline computes the tax of each rate KZ from its base; report that and flag larger deviations of the
  // invoiced tax (cent differences are rounding: per-invoice rounding, pro-rata partial payments).
  for (const meta of UVA_KZ) {
    if (!meta.rateBp || meta.section !== "steuerpflichtig") continue;
    const a = kz(meta.kz);
    const computed = roundHalfAwayFromZero((a.amount * meta.rateBp) / BP_SCALE);
    const diff = a.tax - computed;
    a.tax = computed;
    // a year has more documents: up to half a cent of rounding each
    if (Math.abs(diff) > (options.annual ? Math.max(2, a.sources.size / 2) : 2)) {
      warnings.push(`KZ ${meta.kz}: Belege weisen ${(diff / 100).toFixed(2).replace(".", ",")} € ${diff > 0 ? "mehr" : "weniger"} USt aus als Bemessungsgrundlage × Satz — prüfen (zu viel ausgewiesene USt wird nach § 11 Abs. 12 geschuldet, KZ 056).`);
    }
  }
  for (const k of ["072", "073", "008", "088"]) {
    const a = kz(k);
    const rate = UVA_KZ.find((m) => m.kz === k)!.rateBp!;
    a.tax = roundHalfAwayFromZero((a.amount * rate) / BP_SCALE);
  }

  // Negative bases (credit notes exceeding revenue of a rate): the U30 schema allows negative amounts only in
  // KZ 063/067/090 (services/tax-xml.ts), and FinanzOnline checks 022+029+006+037 = 000 − 021 − tax-exempt and
  // 072+073+008+088 = 070 − 071. So such a KZ is entered as 0, its tax is corrected via KZ 090 (Vorsteuer via
  // 067), and its (negative) base is taken out of the total KZ 000 / 070 as well, so the sums still match.
  // Both corrections are added to what is payable (095 = tax − 060/061/065/066 + 067 + 090): less Vorsteuer is a PLUS in
  // 067, less tax a minus in 090 (BMF "Negative Beträge/Entgeltsminderungen in der UVA", 2.2: 067 = +1.000, 090 = −1.000).
  const PARENT_KZ: Record<string, string> = { "021": "000", "011": "000", "017": "000", "016": "000", "071": "070" };
  for (const k of Object.values(REVENUE_RATE_KZ)) PARENT_KZ[k] = "000";
  for (const k of Object.values(ACQUISITION_RATE_KZ)) PARENT_KZ[k] = "070";
  const zeroNegative = (meta: KzMeta) => {
    const a = kz(meta.kz);
    if (meta.section === "berichtigung" || meta.section === "ergebnis") return; // signed by nature
    if (meta.section === "vorsteuer") {
      if (a.amount < 0) {
        kz("067").amount -= a.amount;
        moved("067", -a.amount, "negative");
        moved(meta.kz, -a.amount, "negative");
        warnings.push(`KZ ${meta.kz} wäre negativ (mehr Vorsteuer gutgeschrieben als abgezogen): mit Plus in KZ 067 eingetragen, weil es die Zahllast erhöht.`);
        a.amount = 0;
      }
      return;
    }
    if (KZ_TAX_ONLY.has(meta.kz) ? a.tax < 0 : a.amount < 0) {
      if (KZ_TAX_COLUMN.has(meta.kz) && a.tax < 0) {
        kz("090").amount += a.tax;
        moved("090", a.tax, "negative");
      }
      moved(meta.kz, -(KZ_TAX_ONLY.has(meta.kz) ? a.tax : a.amount), "negative");
      const parent = PARENT_KZ[meta.kz];
      if (parent) {
        kz(parent).amount -= a.amount;
        moved(parent, -a.amount, "negative");
      }
      const parts = [KZ_TAX_COLUMN.has(meta.kz) ? "Steuer in KZ 090 berichtigt" : "", parent ? `KZ ${parent} entsprechend angepasst` : ""].filter(Boolean);
      warnings.push(`KZ ${meta.kz} wäre negativ (Gutschriften > Umsätze) — 0 eingetragen${parts.length ? `, ${parts.join(", ")}` : ""}.`);
      a.amount = 0;
      a.tax = 0;
    }
  };
  // parts first, then the totals they belong to (000 / 070 can only stay negative through unassigned parts)
  if (options.annual) {
    // U1: a negative Kennzahl stays as it is, unless the BMF rules for the form refuse it; then that group is treated as
    // in the UVA. Turnover: 000 ≥ 0 and exempt turnover ≤ 000 − 021. Acquisitions: 071 ≤ 070, no 065 without 070.
    // Reverse charge: 066 ≤ 057.
    const zeroGroup = (total: string, ...more: string[]) => {
      for (const meta of UVA_KZ) if (PARENT_KZ[meta.kz] === total || more.includes(meta.kz)) zeroNegative(meta);
    };
    const taxable = Object.values(REVENUE_RATE_KZ).reduce((t, k) => t + kz(k).amount, 0);
    if (taxable < 0 || kz("000").amount < 0) zeroGroup("000");
    if (kz("070").amount < Math.max(0, kz("071").amount)) zeroGroup("070", "065");
    if (kz("057").tax < 0) zeroGroup("", "057", "066");
  } else {
    for (const meta of UVA_KZ) if (PARENT_KZ[meta.kz]) zeroNegative(meta);
    for (const meta of UVA_KZ) if (!PARENT_KZ[meta.kz]) zeroNegative(meta);
  }

  const sumTax = (ks: string[]) => ks.reduce((t, k) => t + kz(k).tax, 0);
  const vatCents = sumTax(["022", "029", "006", "037", "056", "057", "072", "073", "008", "088"]) + kz("090").amount;
  const inputVatCents = ["060", "061", "065", "066"].reduce((t, k) => t + kz(k).amount, 0) - kz("067").amount;
  const resultCents = vatCents - inputVatCents;
  kz("095").amount = resultCents;

  if (info.unassigned.sources.size) warnings.push("Umsätze mit 0 % oder unbekanntem Steuersatz im Inland sind keiner Kennzahl zugeordnet (siehe unten).");

  const lines: UvaLine[] = UVA_KZ.map((meta) => {
    const a = kz(meta.kz);
    return {
      kz: meta.kz,
      label: meta.label,
      section: meta.section,
      amountCents: KZ_TAX_ONLY.has(meta.kz) ? a.tax : a.amount,
      taxCents: KZ_TAX_COLUMN.has(meta.kz) && !KZ_TAX_ONLY.has(meta.kz) ? a.tax : null,
      sources: a.list(),
    };
  });

  const infoLines: UvaInfoLine[] = [
    {
      key: "eu_services",
      label: "EU-Leistungen an Unternehmer (Reverse Charge)",
      hint: euIn021
        ? "In KZ 000 und KZ 021 ausgewiesen; zusätzlich in der ZM melden."
        : "Leistungsort im EU-Ausland (§ 3a Abs. 6): in Österreich nicht steuerbar, nicht in der UVA — nur in der ZM.",
      netCents: info.eu_services.amount,
      sources: info.eu_services.list(),
    },
    {
      key: "third_country",
      label: "Leistungen an Drittland-Kunden (z.B. Schweiz)",
      hint: "Leistungsort im Ausland: in Österreich nicht steuerbar, nicht in der UVA.",
      netCents: info.third_country.amount,
      sources: info.third_country.list(),
    },
    {
      key: "unassigned",
      label: "Inland ohne zuordenbaren Steuersatz",
      hint: "Inlandsumsätze mit 0 % oder unbekanntem Satz — Zuordnung (z.B. KZ 020 steuerfrei, durchlaufende Posten) mit Steuerberatung klären.",
      netCents: info.unassigned.amount,
      sources: info.unassigned.list(),
    },
  ];

  const smallBusiness = status.smallBusinessThroughout(period.from, period.to);
  return {
    period,
    basis,
    vatPeriod: data.settings.vatPeriod,
    smallBusiness,
    required: !smallBusiness || lines.some((l) => l.amountCents !== 0 && !["000", "021", "016"].includes(l.kz)),
    euServicesIn021: euIn021,
    dueDate: uvaDueDate(period),
    lines,
    info: infoLines,
    vatCents,
    inputVatCents,
    resultCents,
    warnings: [
      ...new Set([
        ...warnings,
        ...unconvertedWarning(data, unconverted),
        // like uvaExpenseEvents
        ...incompleteExpenseWarning(data, period.from, period.to, (e) =>
          e.treatment === "domestic" && e.paidAt && e.paidAt > e.issueDate && status.vatBasisAt(e.issueDate) === "cash" ? e.paidAt : e.issueDate,
        ),
      ]),
    ],
    incompleteSales: incomplete,
    adjustments,
    empty: lines.every((l) => l.sources.length === 0 && l.amountCents === 0) && infoLines.every((i) => i.sources.length === 0),
  };
}

/** Kennzahl → amount (for FinanzOnline / tests): only non-zero lines. */
export function uvaValues(r: UvaReport): Record<string, { amount: number; tax: number | null }> {
  const out: Record<string, { amount: number; tax: number | null }> = {};
  for (const l of r.lines) if (l.amountCents !== 0 || (l.taxCents ?? 0) !== 0) out[l.kz] = { amount: l.amountCents, tax: l.taxCents };
  return out;
}

// ── ZM ──────────────────────────────────────────────────────────────────────────

export interface ZmRow {
  /** normalized UID incl. country prefix (Greece: EL) */
  uid: string;
  country: string;
  clientNames: string[];
  amountCents: number;
  triangular: boolean;
  services: boolean;
  documents: UvaSource[];
}

export interface ZmReport {
  period: TaxPeriod;
  dueDate: string;
  rows: ZmRow[];
  totalCents: number;
  warnings: string[];
}

export function normalizeUid(uid: string): string {
  const u = uid.replace(/[\s.\-]/g, "").toUpperCase();
  return u.startsWith("GR") ? `EL${u.slice(2)}` : u;
}

/**
 * An invoice cancelled in full (by one credit note or several) and issued again for the same service: the new one counts in
 * the period of the service, the storno at its own date, so one period has the service twice and the other a negative
 * amount. "Again" = same service date and
 * - the same client (UID or name), issued since the first invoice, or
 * - another client with the same amount, issued since the cancellation (two clients with the same monthly fee are normal).
 * It may also be a refund and a second service of the same day, so this only warns, in both periods.
 */
function replacedInvoiceWarnings(docs: readonly LoadedDoc[], period: TaxPeriod): string[] {
  const invoices = docs.filter((d) => d.ref.type === "invoice" && d.ref.taxMode === "EU_REVERSE_CHARGE");
  const creditsOf = new Map<number, LoadedDoc[]>();
  for (const d of docs) if (d.ref.type === "credit_note" && d.parentId != null) creditsOf.set(d.parentId, [...(creditsOf.get(d.parentId) ?? []), d]);
  const gross = (list: readonly LoadedDoc[]) => list.reduce((t, d) => t + d.totals.grossCents, 0);
  const cancelled = (d: LoadedDoc) => d.totals.grossCents > 0 && gross(creditsOf.get(d.ref.id) ?? []) === d.totals.grossCents;
  const sameClient = (a: LoadedDoc, b: LoadedDoc) => {
    const uid = normalizeUid(a.ref.clientUid);
    return (uid !== "" && uid === normalizeUid(b.ref.clientUid)) || a.ref.clientName.trim().toLowerCase() === b.ref.clientName.trim().toLowerCase();
  };
  return invoices.filter(cancelled).flatMap((old) => {
    const credits = creditsOf.get(old.ref.id)!;
    const elsewhere = credits.filter((c) => inRange(c.ref.serviceDate, period) !== inRange(old.ref.serviceDate, period));
    if (!elsewhere.length) return [];
    const since = credits.map((c) => c.ref.issueDate).sort()[0]!;
    const candidates = invoices.filter((d) => {
      if (d === old || d.ref.serviceDate !== old.ref.serviceDate) return false;
      return sameClient(d, old) ? d.ref.issueDate >= old.ref.issueDate : d.totals.grossCents === old.totals.grossCents && d.ref.issueDate >= since;
    });
    const again = candidates.find((d) => !cancelled(d)) ?? candidates[0];
    if (!again) return [];
    const list = (x: string[]) => (x.length > 1 ? `${x.slice(0, -1).join(", ")} und ${x.at(-1)}` : x[0]!);
    const many = credits.length > 1;
    const counted = list([...new Set(elsewhere.map((c) => formatDate(c.ref.serviceDate)))]);
    const which = many ? list(elsewhere.map((c) => c.ref.number)) : "sie";
    const match = sameClient(again, old) ? "hat dasselbe Leistungsdatum" : `an ${again.ref.clientName} hat denselben Betrag und dasselbe Leistungsdatum`;
    return [
      `${list(credits.map((c) => c.ref.number))} ${many ? "stornieren zusammen" : "storniert"} ${old.ref.number}, und ${again.ref.number} ${match}. Ist das nur eine korrigierte Rechnung für dieselbe Leistung, ${many ? "gehören die Gutschriften" : "gehört die Gutschrift"} in den Zeitraum der Leistung (${formatDate(old.ref.serviceDate)}). nesev zählt ${which} am ${counted}: Dann ist die Leistung in einem Zeitraum doppelt und im anderen abgezogen. Trag die Beträge in diesem Fall direkt in FinanzOnline richtig ein.`,
    ];
  });
}

export function computeZm(source: TaxSource, period: TaxPeriod): ZmReport {
  const data = taxData(source);
  const rows = new Map<string, ZmRow>();
  const warnings = replacedInvoiceWarnings(data.docs, period);
  for (const e of revenueEvents(data, "accrual")) {
    if (e.doc.taxMode !== "EU_REVERSE_CHARGE" || !inRange(e.doc.serviceDate, period)) continue;
    const uid = normalizeUid(e.doc.clientUid);
    if (!uid) warnings.push(`${e.doc.number} (${e.doc.clientName}): keine UID — kann nicht in der ZM gemeldet werden.`);
    const key = uid || `?${e.doc.clientName}`;
    const row = rows.get(key) ?? { uid, country: e.doc.clientCountry, clientNames: [], amountCents: 0, triangular: false, services: true, documents: [] };
    if (!row.clientNames.includes(e.doc.clientName)) row.clientNames.push(e.doc.clientName);
    row.amountCents += e.netCents;
    const note = e.doc.serviceDate === e.doc.issueDate ? e.note : `Leistung, ${e.doc.type === "credit_note" ? "Gutschrift" : "Rechnung"} vom ${formatDate(e.doc.issueDate)}`;
    row.documents.push({ ...docSource(e), date: e.doc.serviceDate, note, netCents: e.netCents, taxCents: 0 });
    rows.set(key, row);
  }
  const list = [...rows.values()].sort((a, b) => a.uid.localeCompare(b.uid));
  for (const r of list) if (r.amountCents < 0) warnings.push(`${r.uid}: negative Summe (Gutschriften) — als Berichtigung melden.`);
  return {
    period,
    dueDate: zmDueDate(period),
    rows: list,
    totalCents: list.reduce((s, r) => s + r.amountCents, 0),
    warnings: [...new Set(warnings)],
  };
}

// ── EAR ─────────────────────────────────────────────────────────────────────────

export interface EarAssetSource {
  id: number;
  /** AV-0001 */
  number: string;
  name: string;
  amountCents: number;
  note: string;
}

export interface EarCategoryRow {
  key: string;
  label: string;
  e1aKz: string;
  hint: string;
  amountCents: number;
  /** AfA rows: the assets behind the amount */
  assets?: EarAssetSource[];
  /** the payments behind an expense category; only with EarOptions.sources */
  expenses?: EarPrivateSource[];
}

export interface EarOptions {
  /** list the expenses behind each category (the forms' drill-down); off by default to keep the EAR response small */
  sources?: boolean;
}

export interface EarGroup {
  group: string;
  amountCents: number;
  categories: EarCategoryRow[];
}

/** An expense payment behind a Privatanteil or (EarCategoryRow.expenses) a category. */
export interface EarPrivateSource {
  /** expense id */
  id: number;
  number: string;
  date: string;
  party: string;
  amountCents: number;
}

/** Privatanteile of a category (not part of the expenses; Privatentnahme). */
export interface EarPrivateRow {
  key: string;
  label: string;
  amountCents: number;
  /** expenses behind an expense category's Privatanteil */
  sources: EarPrivateSource[];
  /** key "afa": the assets behind the private part of the AfA */
  assets?: EarAssetSource[];
}

export interface EarOpenItem {
  kind: "document" | "expense" | "asset";
  id: number;
  docType?: "invoice" | "credit_note";
  number: string;
  date: string;
  party: string;
  /** still open at year end (gross); negative for a supplier's credit */
  openCents: number;
}

export interface EarCorrection {
  kz: string;
  label: string;
  amountCents: number;
  /** where it comes from, e.g. "Bewirtung (50 %): 60,00 € von 120,00 €" */
  note: string;
}

export interface EarReport {
  year: number;
  /** true → amounts gross (Kleinunternehmer the whole year, no Vorsteuer) */
  gross: boolean;
  /** Kleinunternehmer for part of the year only: items count gross or net by their own date */
  mixed: boolean;
  incomeCents: number;
  expensesCents: number;
  /** Gewinn laut EAR (before corrections) */
  profitCents: number;
  /** E1a section 5: profit-increasing positive, profit-decreasing negative, one row per KZ */
  corrections: EarCorrection[];
  /** steuerlicher Gewinn: profitCents + corrections */
  taxProfitCents: number;
  monthly: { month: number; incomeCents: number; expensesCents: number; profitCents: number }[];
  income: { label: string; e1aKz: string; amountCents: number; sources: UvaSource[] }[];
  groups: EarGroup[];
  /** Privatanteile of the expenses paid in the year: excluded from `groups` (info only, no Betriebsausgabe) */
  privateShares: { amountCents: number; categories: EarPrivateRow[] };
  e1a: { kz: string; label: string; amountCents: number }[];
  unpaid: EarOpenItem[];
  warnings: string[];
  /** asset sales of the year without VAT rate / payment date (each also a warning) */
  incompleteSales: IncompleteSale[];
  /** expenses of the year booked as GWG above the limit (each line also a warning) */
  gwgOverLimit: { id: number; number: string }[];
  /** expenses deducted at once and again through their assets' AfA, if either counts in the year (each also a warning) */
  deductedTwice: DeductedTwice[];
}

export function computeEar(source: TaxSource, year: number, options: EarOptions = {}): EarReport {
  const data = taxData(source);
  const { db, status, docs, sales, expenses: expenseList } = data;
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const gross = status.smallBusinessThroughout(from, to);
  const mixed = !gross && status.smallBusinessSometime(from, to);
  const warnings: string[] = [];
  const monthly = Array.from({ length: 12 }, (_, month) => ({ month, incomeCents: 0, expensesCents: 0, profitCents: 0 }));
  const monthOf = (d: string) => Number(d.slice(5, 7)) - 1;

  const docDates = statusDates(docs);
  const incomeAcc = new Acc();
  const saleAcc = new Acc();
  /** disposals of the year with at most 50 % business use (asset number → warning) */
  const sharedDisposals = new Map<string, string>();
  const checkShare = (a: { number: string; name: string; businessShareBp: number }) => {
    if (a.businessShareBp > HALF_BUSINESS_SHARE_BP) return;
    sharedDisposals.set(
      a.number,
      isBusinessProperty(a.businessShareBp)
        ? `${a.number} ${a.name}: genau ${formatBp(a.businessShareBp)} betrieblich genutzt. Ob die Anlage zum Betriebs- oder Privatvermögen gehört, ist dann deine Wahl (EStR 2000 Rz 479); nesev behandelt sie als Betriebsvermögen, Erlös und Restbuchwert zählen zur Gänze.`
        : `${a.number} ${a.name}: nur ${formatBp(a.businessShareBp)} betrieblich genutzt und damit Privatvermögen (EStR 2000 Rz 479/480). Erlös und Restbuchwert zählen nicht in der EAR; die laufende AfA bleibt mit dem betrieblichen Anteil enthalten.`,
    );
  };
  const saleNote = (s: AssetSale, full: number, note: string) => {
    checkShare(s);
    return isBusinessProperty(s.businessShareBp) ? note : `${note} · Privatvermögen, ${formatCents(full)} zählen nicht`;
  };
  const docById = new Map(docs.map((d) => [d.ref.id, d]));
  const events = revenueEvents(data, "cash").map((e) => {
    // issued as Kleinunternehmer (credit notes: their invoice): gross; otherwise the VAT is owed → net
    const smallBusiness = status.smallBusinessAt(docDates.get(e.doc.id)!);
    return { ...e, smallBusiness, income: smallBusiness ? e.netCents + e.taxCents : e.netCents };
  });
  const assetParts = splitAssetParts(
    events.map((e) => ({ documentId: e.doc.id, date: e.date, amountCents: e.income, taxCents: e.taxCents })),
    sales,
    // only a credit note belongs to its parent; an invoice's parent is the offer it was made from
    (id) => {
      const d = docById.get(id);
      return d?.ref.type === "credit_note" ? (d.parentId ?? id) : id;
    },
    (id) => docById.get(id)?.totals.groups.reduce((t, g) => t + g.netCents, 0) ?? 0,
  );
  for (const [i, e] of events.entries()) {
    if (e.date < from || e.date > to) continue;
    const parts = assetParts[i]!;
    const month = monthly[monthOf(e.date)]!;
    let [amount, tax] = [e.income, e.taxCents];
    for (const p of parts) {
      amount -= p.amountCents;
      tax -= p.taxCents;
      month.incomeCents += p.businessCents;
      saleAcc.add(p.businessCents, p.taxCents, saleSource(p.sale, e.date, saleNote(p.sale, p.amountCents, `${DOCUMENT_TYPE_LABELS[e.doc.type]} ${e.doc.number}`)));
    }
    month.incomeCents += amount;
    if (!parts.length || amount || tax) incomeAcc.add(amount, tax, docSource(e), e.smallBusiness ? amount - tax : amount, tax);
  }
  for (const s of manualSales(sales)) {
    if (!s.paidAt || s.paidAt < from || s.paidAt > to) continue;
    const full = status.smallBusinessAt(s.disposalDate) ? s.proceedsCents + s.taxCents : s.proceedsCents;
    const business = businessDisposalOf(full, s.businessShareBp);
    saleAcc.add(business, s.taxCents, saleSource(s, s.paidAt, saleNote(s, full, `verkauft am ${formatDate(s.disposalDate)}`)));
    monthly[monthOf(s.paidAt)]!.incomeCents += business;
  }
  for (const s of sales) if (s.disposalDate >= from && s.disposalDate <= to) checkShare(s);
  const incomplete = sales.filter((s) => s.incomplete && s.disposalDate >= from && s.disposalDate <= to).map(toIncompleteSale);
  warnings.push(...incomplete.map((s) => s.warning));

  const catAmounts = new Map<string, number>();
  const catSources = new Map<string, EarPrivateSource[]>();
  /** adds to the expense's payment of that day, or lists it */
  const addSource = (list: EarPrivateSource[], e: ExpenseEvent, amountCents: number) => {
    const prev = list.find((x) => x.id === e.expense.id && x.date === e.date);
    if (prev) prev.amountCents += amountCents;
    else list.push({ id: e.expense.id, number: e.expense.number, date: e.date, party: e.expense.supplierName, amountCents });
  };
  const privateBy = new Map<string, EarPrivateRow>();
  const gwgInYear = new Set<number>();
  const expensedInYear = new Set<number>();
  const unconverted = new Set<number>();
  for (const e of expensePaymentEvents(data)) {
    if (e.date < from || e.date > to) continue;
    if (e.expense.unconverted) unconverted.add(e.expense.id);
    if (e.category === ASSET_CATEGORY) continue; // capitalized: counts through the AfA below
    expensedInYear.add(e.expense.id);
    if (e.category === GWG_CATEGORY) gwgInYear.add(e.expense.id);
    // Nettomethode: business share of net + non-deductible tax; Kleinunternehmer (at the Belegdatum): no Vorsteuer
    // at all. The Privatanteil is no Betriebsausgabe (Privatentnahme), listed separately.
    const amount = expenseCostCents(e, e.expense.vatTreatment, status.smallBusinessAt(e.expense.issueDate));
    catAmounts.set(e.category, (catAmounts.get(e.category) ?? 0) + amount);
    monthly[monthOf(e.date)]!.expensesCents += amount;
    if (options.sources) {
      if (!catSources.has(e.category)) catSources.set(e.category, []);
      addSource(catSources.get(e.category)!, e, amount);
    }
    if (e.privateCents) {
      let row = privateBy.get(e.category);
      if (!row) privateBy.set(e.category, (row = { key: e.category, label: categoryLabel(e.category), amountCents: 0, sources: [] }));
      row.amountCents += e.privateCents;
      addSource(row.sources, e, e.privateCents);
    }
  }
  const privateRows = [...privateBy.values()].filter((r) => r.amountCents !== 0);
  for (const r of privateRows) r.sources.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  privateRows.sort((a, b) => {
    const ia = EXPENSE_CATEGORIES.findIndex((c) => c.key === a.key);
    const ib = EXPENSE_CATEGORIES.findIndex((c) => c.key === b.key);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });

  const afa = afaEntries(db, year);
  for (const a of afa) if (a.disposalCents) checkShare({ ...a, number: formatAssetNumber(a.number) });
  warnings.push(...sharedDisposals.values());
  const afaMonthly = monthlyAfa(afa);
  for (const m of monthly) {
    m.expensesCents += afaMonthly[m.month]!;
    m.profitCents = m.incomeCents - m.expensesCents;
  }

  const groups: EarGroup[] = [];
  const known = EXPENSE_CATEGORIES as readonly ExpenseCategory[];
  const allKeys = [...known.map((c) => c.key), ...[...catAmounts.keys()].filter((k) => !getExpenseCategory(k))];
  for (const key of allKeys) {
    const amount = catAmounts.get(key);
    if (!amount) continue;
    const cat = getExpenseCategory(key);
    const groupName = cat?.group ?? "Sonstiges";
    let g = groups.find((x) => x.group === groupName);
    if (!g) groups.push((g = { group: groupName, amountCents: 0, categories: [] }));
    g.amountCents += amount;
    g.categories.push({ key, label: categoryLabel(key), e1aKz: cat?.e1aKz ?? "9230", hint: cat?.hint ?? "", amountCents: amount, ...(options.sources ? { expenses: catSources.get(key)!.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number)) } : {}) });
  }
  // Betriebsausgabe = business share of the AfA, write-off by predominant use (businessDisposalOf); the private part is listed under privateShares
  const shareNote = (a: (typeof afa)[number], full: number, business: number) =>
    a.businessShareBp < 10000 ? `${formatBp(a.businessShareBp)} betrieblich (gesamt ${formatCents(full)}, privat ${formatCents(full - business)})` : "";
  const disposalRow = (kz: "9210" | "9130", key: string, label: string, hint: string): EarCategoryRow => {
    const list = afa.filter((a) => a.businessDisposalCents && disposalBookValueKz(a.disposalKind) === kz);
    return {
      key,
      label,
      e1aKz: kz,
      hint: `${hint}; bei überwiegend privater Nutzung nicht enthalten`,
      amountCents: list.reduce((t, a) => t + a.businessDisposalCents, 0),
      assets: list.map((a) => ({
        id: a.id,
        number: formatAssetNumber(a.number),
        name: a.name,
        amountCents: a.businessDisposalCents,
        note: a.disposalDate ? `ausgeschieden ${formatDate(a.disposalDate)}` : "",
      })),
    };
  };
  const afaRows: EarCategoryRow[] = [
    {
      key: "afa",
      label: "Abschreibungen (AfA) lt. Anlagenverzeichnis",
      e1aKz: "9130",
      hint: "Lineare AfA der Anlagegüter, halbe AfA in einem Jahr mit höchstens sechs Monaten Nutzung; bei Privatanteil nur der betriebliche Teil",
      amountCents: afa.reduce((t, a) => t + a.businessAfaCents, 0),
      assets: afa
        .filter((a) => a.afaCents)
        .map((a) => ({ id: a.id, number: formatAssetNumber(a.number), name: a.name, amountCents: a.businessAfaCents, note: shareNote(a, a.afaCents, a.businessAfaCents) })),
    },
    disposalRow("9130", "afa_abgang", "Restbuchwert verschrotteter / zerstörter Anlagen", "Außerordentliche Abschreibung im Jahr des Ausscheidens"),
    disposalRow("9210", "buchwert_abgang", "Buchwert verkaufter Anlagen", "Restbuchwert im Jahr des Verkaufs; der Erlös steht unter KZ 9060"),
  ].filter((r) => r.amountCents !== 0);
  // private part of the AfA (info, like the expenses' Privatanteile)
  const privateAfa = afa
    .map((a) => ({ a, cents: a.afaCents + a.disposalCents - a.businessAfaCents - a.businessDisposalCents }))
    .filter((x) => x.cents !== 0);
  if (privateAfa.length) {
    privateRows.push({
      key: "afa",
      label: "AfA-Privatanteil (Anlagen)",
      amountCents: privateAfa.reduce((t, x) => t + x.cents, 0),
      sources: [],
      assets: privateAfa.map(({ a, cents }) => ({ id: a.id, number: formatAssetNumber(a.number), name: a.name, amountCents: cents, note: `${formatBp(a.businessShareBp)} betrieblich${a.disposalCents && !a.businessDisposalCents ? ", mit Restbuchwert (Privatvermögen)" : ""}` })),
    });
  }
  if (afaRows.length) {
    let g = groups.find((x) => x.group === "Anlagen");
    if (!g) groups.push((g = { group: "Anlagen", amountCents: 0, categories: [] }));
    g.amountCents += afaRows.reduce((t, r) => t + r.amountCents, 0);
    g.categories.push(...afaRows);
  }
  for (const e of expensesWithoutAsset(db, from, to)) {
    if (e.netCents < 0) {
      warnings.push(`${e.number || e.supplierName}: ${assetCreditText(e.netCents)}`);
      continue;
    }
    warnings.push(`${e.number || e.supplierName}: Anlagegut (${formatCents(e.netCents)} netto) nicht als Ausgabe enthalten, aber noch nicht im Anlagenverzeichnis — im Anlagenverzeichnis anlegen, damit die AfA berücksichtigt wird.`);
  }
  const afaIds = new Set(afa.map((a) => a.id));
  const twice = expensesDeductedTwice(db, status).filter((e) => expensedInYear.has(e.id) || e.assets.some((a) => afaIds.has(a.id)));
  warnings.push(...twice.map((e) => e.warning));
  // GWG lines above the limit are expensed in full like the user booked them, but they should be capitalized
  // (§ 13 EStG: Anschaffungskosten = net + non-deductible VAT; Kleinunternehmer: gross).
  const gwgOverLimit = new Map<number, string>();
  for (const e of expenseList) {
    if (!gwgInYear.has(e.ref.id)) continue;
    for (const l of e.lines) {
      if (l.category !== GWG_CATEGORY) continue;
      const ku = status.smallBusinessAt(e.ref.issueDate);
      // Anschaffungskosten of the whole item (a Privatanteil doesn't lower them); Kleinunternehmer: gross
      const cost = ku ? expenseFullCents(l, e.ref.vatTreatment) : l.acquisitionCents;
      if (cost <= GWG_LIMIT_CENTS) continue;
      gwgOverLimit.set(e.ref.id, e.ref.number || e.ref.supplierName);
      warnings.push(
        `${e.ref.number || e.ref.supplierName}: Geringwertiges Wirtschaftsgut mit ${formatCents(cost)} ${ku ? "brutto" : "netto"} über der GWG-Grenze von ${formatCents(GWG_LIMIT_CENTS)} — voll als Ausgabe enthalten; als Anlagegut (Kategorie „Anlagegüter“) erfassen und abschreiben, sofern es kein Sammelposten mehrerer Geräte ist.`,
      );
    }
  }

  // E1a section 5: costs that are only partly deductible for income tax (§ 20 Abs 1 Z 3 EStG: Bewirtung with an
  // advertising purpose "zur Hälfte"; BMF Ausfüllhilfe E 2 Anm. 39/68). The base is the category's Betriebsausgabe:
  // with non-deductible VAT (Kleinunternehmer), without the Privatanteil.
  const correctionBy = new Map<string, EarCorrection>();
  for (const c of groups.flatMap((g) => g.categories)) {
    const amount = incomeTaxCorrectionCents(getExpenseCategory(c.key), c.amountCents);
    if (!amount) continue;
    const kz = correctionKz(c.e1aKz);
    const note = `${c.label}: ${formatCents(amount)} von ${formatCents(c.amountCents)} nicht abzugsfähig`;
    const prev = correctionBy.get(kz);
    if (prev) {
      prev.amountCents += amount;
      prev.note += `; ${note}`;
    } else correctionBy.set(kz, { kz, label: E1A_LABELS[kz] ?? kz, amountCents: amount, note });
  }
  const corrections = [...correctionBy.values()].sort((a, b) => a.kz.localeCompare(b.kz));

  const incomeCents = incomeAcc.amount + saleAcc.amount;
  const expensesCents = groups.reduce((t, g) => t + g.amountCents, 0);
  const profitCents = incomeCents - expensesCents;

  const e1aMap = new Map<string, number>([
    ["9040", incomeAcc.amount],
    ["9060", saleAcc.amount],
  ]);
  for (const g of groups) for (const c of g.categories) e1aMap.set(c.e1aKz, (e1aMap.get(c.e1aKz) ?? 0) + c.amountCents);
  const e1a = [...e1aMap.entries()]
    .filter(([, v]) => v !== 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([kz, amountCents]) => ({ kz, label: E1A_LABELS[kz] ?? kz, amountCents }));

  // Items of the year still open at year end (not part of this year's EAR)
  const unpaid: EarOpenItem[] = [];
  const openInvoices = openInvoicesAt(docs, events, to);
  for (const d of docs) {
    if (d.ref.type !== "invoice" || d.ref.issueDate < from || d.ref.issueDate > to) continue;
    const open = openInvoices.get(d.ref.id)!;
    if (open > 0) unpaid.push({ kind: "document", id: d.ref.id, docType: "invoice", number: d.ref.number, date: d.ref.issueDate, party: d.ref.clientName, openCents: open });
  }
  for (const e of expenseList) {
    if (e.ref.issueDate < from || e.ref.issueDate > to) continue;
    const payable = e.grossCents;
    const open = payable - expensePayments(e).filter((p) => p.date <= to).reduce((t, p) => t + p.amountCents, 0);
    // a supplier's credit not received yet: negative
    if (open !== 0) unpaid.push({ kind: "expense", id: e.ref.id, number: e.ref.number, date: e.ref.issueDate, party: e.ref.supplierName, openCents: open });
  }
  for (const s of manualSales(sales)) {
    if (!isBusinessProperty(s.businessShareBp)) continue; // never income
    if (s.disposalDate < from || s.disposalDate > to || (s.paidAt && s.paidAt <= to)) continue;
    unpaid.push({ kind: "asset", id: s.id, number: s.number, date: s.disposalDate, party: s.name, openCents: s.proceedsCents + s.taxCents });
  }
  unpaid.sort((a, b) => a.date.localeCompare(b.date));

  return {
    year,
    gross,
    mixed,
    incomeCents,
    expensesCents,
    profitCents,
    corrections,
    taxProfitCents: profitCents + corrections.reduce((t, c) => t + c.amountCents, 0),
    monthly,
    income: [
      { label: "Erlöse aus Lieferungen und Leistungen", e1aKz: "9040", amountCents: incomeAcc.amount, sources: incomeAcc.list() },
      ...(saleAcc.sources.size ? [{ label: "Erlöse aus Anlagenverkäufen", e1aKz: "9060", amountCents: saleAcc.amount, sources: saleAcc.list() }] : []),
    ],
    groups,
    privateShares: { amountCents: privateRows.reduce((t, r) => t + r.amountCents, 0), categories: privateRows },
    e1a,
    unpaid,
    warnings: [...warnings, ...unconvertedWarning(data, unconverted), ...incompleteExpenseWarning(data, from, to, (e) => e.paidAt ?? e.issueDate)],
    incompleteSales: incomplete,
    gwgOverLimit: [...gwgOverLimit].map(([id, number]) => ({ id, number })),
    deductedTwice: twice,
  };
}

/**
 * What the comparison with the Vorsteuerpauschale needs of a year (§ 14 Abs 1 Z 1 UStG, shared/year-end.ts
 * compareInputVat): domestic turnover without asset sales (Hilfsgeschäfte), the actual Vorsteuer, and the part of it
 * that stays deductible besides the flat rate: assets, goods and `directShare` (0..1) of the Fremdleistungen. Assets
 * count from 1,100 of cost by law; here every capitalized line does. Null for a Kleinunternehmer all year.
 */
export function inputVatOfYear(source: TaxSource, year: number, directShare: number): { turnoverCents: number; actualCents: number; separateCents: number } | null {
  const data = taxData(source);
  const { status, docs, sales } = data;
  const [from, to] = [`${year}-01-01`, `${year}-12-31`];
  if (status.smallBusinessThroughout(from, to)) return null;
  const byId = new Map(docs.map((d) => [d.ref.id, d]));
  const events = uvaRevenueEvents(data);
  const parts = splitAssetParts(
    events.map((e) => ({ documentId: e.doc.id, date: e.date, amountCents: e.netCents, taxCents: e.taxCents })),
    sales,
    (id) => (byId.get(id)?.ref.type === "credit_note" ? (byId.get(id)!.parentId ?? id) : id),
    (id) => byId.get(id)?.totals.groups.reduce((t, g) => t + g.netCents, 0) ?? 0,
  );
  let turnoverCents = 0;
  for (const [i, e] of events.entries()) {
    if (e.date < from || e.date > to || isForeignTaxMode(e.doc.taxMode)) continue;
    turnoverCents += e.netCents - parts[i]!.reduce((t, p) => t + p.amountCents, 0);
  }
  let actualCents = 0;
  let separateCents = 0;
  for (const e of uvaExpenseEvents(data)) {
    if (e.date < from || e.date > to || e.expense.vatTreatment === "none" || status.smallBusinessAt(e.expense.issueDate)) continue;
    actualCents += e.deductibleCents;
    const share = e.category === ASSET_CATEGORY || e.category === "wareneinkauf" ? 1 : e.category === "fremdleistungen" ? directShare : 0;
    separateCents += e.deductibleCents * share;
  }
  return { turnoverCents, actualCents, separateCents: roundHalfAwayFromZero(separateCents) };
}

// ── CSV ─────────────────────────────────────────────────────────────────────────

const BASIS_LABEL: Record<VatBasis, string> = { accrual: "Sollbesteuerung", cash: "Istbesteuerung" };

export function uvaSourceRow(prefix: string[], s: UvaSource): string[] {
  const type = s.kind === "asset" ? "Anlagenverkauf" : s.kind === "expense" ? "Ausgabe" : s.docType ? DOCUMENT_TYPE_LABELS[s.docType] : "";
  return [...prefix, type, s.number, formatDate(s.date), s.party, csvAmount(s.netCents), csvAmount(s.taxCents), s.note];
}

export function uvaCsv(r: UvaReport): string {
  const rows: string[][] = [];
  for (const l of r.lines) {
    if (l.amountCents === 0 && !l.taxCents && l.kz !== "095") continue;
    rows.push([l.kz, l.label, csvAmount(l.amountCents), l.taxCents == null ? "" : csvAmount(l.taxCents)]);
  }
  rows.push([], ["Zeitraum", r.period.label, "", ""], ["Besteuerung", BASIS_LABEL[r.basis], "", ""], ["Fällig", formatDate(r.dueDate), "", ""]);
  for (const i of r.info) if (i.sources.length) rows.push([i.label, i.hint, csvAmount(i.netCents), ""]);
  rows.push([], ["Kennzahl", "Typ", "Beleg", "Datum", "Partner", "Netto", "Steuer", "Hinweis"]);
  for (const l of r.lines) for (const s of l.sources) rows.push(uvaSourceRow([l.kz], s));
  for (const i of r.info) for (const s of i.sources) rows.push(uvaSourceRow([i.label], s));
  return toCsv(["Kennzahl", "Bezeichnung", "Betrag", "Steuer"], rows);
}

export function zmCsv(r: ZmReport): string {
  return toCsv(
    ["UID-Nummer", "Land", "Kunde", "Summe Bemessungsgrundlagen", "Dreiecksgeschäft", "Sonstige Leistung", "Belege"],
    r.rows.map((row) => [
      row.uid,
      row.country,
      row.clientNames.join(", "),
      csvAmount(row.amountCents),
      row.triangular ? "ja" : "nein",
      row.services ? "ja" : "nein",
      row.documents.map((d) => d.number).join(", "),
    ]),
  );
}

export function earCsv(r: EarReport): string {
  const rows: string[][] = [];
  for (const i of r.income) rows.push(["Einnahmen", "", i.label, i.e1aKz, csvAmount(i.amountCents)]);
  for (const g of r.groups) for (const c of g.categories) rows.push(["Ausgaben", g.group, c.label, c.e1aKz, csvAmount(-c.amountCents)]);
  rows.push(["Gewinn / Verlust laut EAR", "", "", "", csvAmount(r.profitCents)]);
  for (const c of r.corrections) rows.push(["Steuerliche Korrekturen", "", c.note, c.kz, csvAmount(c.amountCents)]);
  rows.push(["Steuerlicher Gewinn / Verlust", "", "", "", csvAmount(r.taxProfitCents)]);
  if (r.privateShares.categories.length) {
    rows.push([]);
    for (const c of r.privateShares.categories) rows.push(["Privatanteile (keine Betriebsausgabe)", "", c.label, "", csvAmount(c.amountCents)]);
  }
  const assets = r.groups.flatMap((g) => g.categories.flatMap((c) => (c.assets ?? []).map((a) => ({ ...a, category: c.label }))));
  if (assets.length) {
    rows.push([], ["Anlage", "Bezeichnung", "Art", "Hinweis", "Betrag"]);
    for (const a of assets) rows.push([a.number, a.name, a.category, a.note, csvAmount(-a.amountCents)]);
  }
  rows.push([], ["Monat", "Einnahmen", "Ausgaben", "Ergebnis", ""]);
  for (const m of r.monthly) rows.push([`${r.year}-${String(m.month + 1).padStart(2, "0")}`, csvAmount(m.incomeCents), csvAmount(m.expensesCents), csvAmount(m.profitCents), ""]);
  rows.push([], ["E1a-Kennzahl", "Bezeichnung", "Betrag", "", ""]);
  for (const e of [...r.e1a, ...r.corrections]) rows.push([e.kz, e.label, csvAmount(e.amountCents), "", ""]);
  return toCsv(["Bereich", "Gruppe", "Kategorie", "E1a-KZ", r.gross ? "Betrag (brutto)" : "Betrag (netto)"], rows);
}

export const taxFileNames = {
  uva: (p: TaxPeriod) => `uva-${p.key}.csv`,
  zm: (p: TaxPeriod) => `zm-${p.key}.csv`,
  ear: (year: number) => `ear-${year}.csv`,
};

import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { type AutoMatchMode, type MatchInput, normalizeIban } from "../../shared/bank";
import { euroSetHints, isEuroMissing, looksUnconverted, type OriginalAmount, originalAmountOf, ratePlausible, rateText } from "../../shared/currency";
import type { VatTreatment } from "../../shared/expenses";
import type { DbOrTx } from "../db/client";
import { bankMatches, bankTransactions, type BankTransaction, clients, documents, type Expense, expenseLines, expenses, reminders } from "../db/schema";
import { getTransaction, invoicePaymentStates, lastPaymentDate, paidCentsByExpense, type TransactionRow } from "./bank";
import { settleInvoice } from "./documents";
import { euroFromBank, setEuroAmount } from "./expense-lines";
import { guardEach, guardFilings } from "./tax-filings";

// Payment matching: suggestions for open bank transactions, auto-apply, applying/reverting allocations.
//
// Incoming → open invoices (final/sent, open amount from services/bank.ts invoicePaymentStates).
// Outgoing → open expenses (paidAt null, open = gross − allocated).
// Signals (points):
//   invoice number in purpose/reference ("RE-2026-0001", "RE 2026 0001", "RE20260001")  60
//     (also "Rechnung 2026/1", "Nr. 16/2026": an invoice word in place of the prefix; numbers without a prefix
//     of their own, e.g. imported "123", only after a specific one: "Rechnung 123", "Rechnungs-Nr. 123")
//   same number without prefix ("2026/0001")                                               40
//   reminder number (MA-…) of the invoice                                                  55
// Numbers are compared with each candidate's real number, whatever its format (Nummernkreise, imported invoices):
// see numberMention().
//   amount = open amount                                                                   35
//   amount = open + reminder fees/interest                                                 30
//   counterparty IBAN paid this client/supplier before (learned from earlier matches)      30
//   counterparty/purpose name similarity                                                 ≤ 20
//   booked before the invoice date                                                       −40
// Expenses without an amount: the name counts up to 40, never auto-applied. Receipts in a foreign currency without a
// euro amount yet, in addition:
//   the booking gives a plausible exchange rate (shared/currency.ts, ratePlausible)        30, an impossible one −40
//   booked around the invoice date (−3 … +14 days), tells the months of a subscription apart    4
//   (rate and date alone stay below SUGGEST_MIN_SCORE: many payments have a plausible amount)
// Confirming such a match writes the euro amount and, unless one was entered, the payment date into the expense
// (bank_matches.setsAmount); removing the match takes both back. An instalment or a fee booked on its own adds to an amount
// that came from the bank: only by hand, found by searching (bankPaidExpenses).
// Auto-apply ("safe"): number + exact amount, or exact amount + learned IBAN — and only if exactly one
// candidate qualifies for the transaction and no other transaction of the run claims the same target.
// "aggressive" additionally: exact amount + name similarity ≥ 0.8, and number with a partial amount.

const conflict = (message: string) => new HTTPException(409, { message });
const unprocessable = (message: string) => new HTTPException(422, { message });

// ── Normalization ───────────────────────────────────────────────────────────────

/** words that stand for "invoice number" in front of a number without its own prefix ("Rechnung 16/2026") */
const INVOICE_WORDS = new Set(["RE", "RG", "RECHNUNG", "RECHNUNGSNR", "RECHNUNGSNUMMER", "INV", "INVOICE"]);
/** generic "number" words: invoice words only after an invoice word ("Rechnungs-Nr.", "Re.-Nr.") or on their own */
const GENERIC_WORDS = new Set(["NR", "R", "NO"]);
const INVOICE_BEFORE_GENERIC = new Set(["RE", "RG", "RECHNUNG", "RECHNUNGS", "INVOICE", "INV"]);
/** default prefixes of other records: a number behind them is not the invoice's */
const OTHER_PREFIXES = new Set(["MA", "AN", "GS", "ER", "K", "AV"]);
/** at most this many separator characters between the parts of a number ("RE - 16 / 2026") */
const MAX_GAP = 3;

/** A run of letters or digits in a text (upper case) and the separator text in front of it. */
export interface TextRun {
  s: string;
  digit: boolean;
  /** characters between the previous run and this one (from the text start for the first run) */
  before: string;
}

/** "Rechnung RE-16/2026" → RECHNUNG, RE, 16, 2026 (letters and digits split, everything else separates). */
export function textRuns(text: string): TextRun[] {
  const upper = text.toUpperCase();
  let last = 0;
  return [...upper.matchAll(/[A-Z]+|\d+/g)].map((m) => {
    const run = { s: m[0], digit: /\d/.test(m[0][0]!), before: upper.slice(last, m.index) };
    last = m.index + m[0].length;
    return run;
  });
}

const sameNumber = (a: string, b: string) => a.replace(/^0+(?=\d)/, "") === b.replace(/^0+(?=\d)/, "");

/**
 * Index after the text runs from `i` on that spell `num` (the runs of a number), or -1. Letters must be equal,
 * digit groups equal as numbers ("1" = "0001"), or one text group may be several glued number groups ("20260001" =
 * "2026" + "0001", "162026" = "16" + "2026"). Separators between the parts: at most MAX_GAP characters.
 */
function spellsAt(text: TextRun[], i: number, num: TextRun[]): number {
  let k = i;
  let j = 0;
  while (j < num.length) {
    const t = text[k];
    if (!t || (k > i && t.before.length > MAX_GAP)) return -1;
    const n = num[j]!;
    if (t.digit !== n.digit) return -1;
    if (!n.digit || sameNumber(t.s, n.s)) {
      if (!n.digit && t.s !== n.s) return -1;
      j++;
      k++;
      continue;
    }
    // glued digit groups
    let glued = "";
    let m = j;
    while (m < num.length && num[m]!.digit && glued.length < t.s.length) glued += num[m++]!.s;
    if (m - j < 2 || glued !== t.s) return -1;
    j = m;
    k++;
  }
  return k;
}

/** "12/2026", "3.2026": a month and a year, not a number without its prefix */
const MONTH_YEAR = /^(0?[1-9]|1[0-2])\D+(?:19|20)\d\d$/;
/** "2026-1", "2026/0012": year first, the spelling of nesev's default numbers without their prefix */
const YEAR_FIRST = /^(?:19|20)\d\d\D+\d{1,6}$/;

/**
 * Whether the letter run before runs[i] stands for "invoice number". `strict` (numbers without their own prefix,
 * e.g. imported "123"): a generic "Nr." counts only after an invoice word ("Rechnungs-Nr. 123", "Re.-Nr. 123"), so
 * "Kunden-Nr. 123" or "Auftrags-Nr 123" don't. Otherwise a generic "Nr." also counts on its own ("Nr. 16/2026"),
 * but not behind another word.
 */
function invoiceWordBefore(runs: TextRun[], i: number, words: ReadonlySet<string>, strict: boolean): boolean {
  const prev = runs[i - 1]!;
  if (words.has(prev.s)) return true;
  if (words !== INVOICE_WORDS || !GENERIC_WORDS.has(prev.s)) return false;
  const before = i > 1 && prev.before.length <= MAX_GAP && !runs[i - 2]!.digit ? runs[i - 2]! : null;
  if (before && INVOICE_BEFORE_GENERIC.has(before.s)) return true;
  return !strict && !before;
}

/**
 * How a text mentions `number` (any format: "RE-2026-0001", "RE-16/2026", imported "2026-015"):
 * "full" = with its prefix ("RE 16 2026", "re162026") or an invoice word in its place ("Rechnung 16/2026");
 * "weak" = without a prefix: year first like nesev's default numbers ("2026-1", "2026/12" for RE-2026-0012), or at
 * least 6 digits that don't read as month/year ("16/2026" yes, "12/2026" no);
 * null = not at all, or behind another prefix ("MA-2026-0001" doesn't mention "RE-2026-0001").
 */
export function numberMention(text: string | TextRun[], number: string, words: ReadonlySet<string> = INVOICE_WORDS): "full" | "weak" | null {
  const runs = typeof text === "string" ? textRuns(text) : text;
  const num = textRuns(number);
  const firstDigit = num.findIndex((r) => r.digit);
  if (firstDigit < 0) return null;
  const core = num.slice(firstDigit);
  let weak = false;
  for (let i = 0; i < runs.length; i++) {
    if (firstDigit > 0 && spellsAt(runs, i, num) >= 0) return "full";
    const end = spellsAt(runs, i, core);
    if (end < 0) continue;
    const prev = i > 0 && runs[i]!.before.length <= MAX_GAP ? runs[i - 1]! : null;
    if (prev && !prev.digit) {
      if (invoiceWordBefore(runs, i, words, firstDigit === 0)) return "full";
      // another record's prefix: nesev's own (MA, AN, …) or a short one attached without a space ("XY-2026-1")
      if (OTHER_PREFIXES.has(prev.s) || (prev.s.length <= 3 && !/\s/.test(runs[i]!.before))) continue;
    }
    const digits = runs.slice(i, end).reduce((n, r) => n + r.s.length, 0);
    const written = runs
      .slice(i, end)
      .map((r, n) => (n ? r.before : "") + r.s)
      .join("");
    if (YEAR_FIRST.test(written) || (digits >= 6 && !MONTH_YEAR.test(written))) weak = true;
  }
  return weak ? "weak" : null;
}

/** reminder numbers count only with their own prefix */
const NO_WORDS: ReadonlySet<string> = new Set();

const LEGAL_FORMS = new Set([
  "gmbh", "mbh", "ag", "kg", "og", "eu", "ev", "gesbr", "co", "und", "ltd", "inc", "llc", "se", "sa", "bv", "gmbhcokg",
  "firma", "fa", "herr", "frau", "dr", "mag", "ing", "dipl", "the",
]);

function nameTokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/e\.\s?u\./g, "eu")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !LEGAL_FORMS.has(t));
}

/** 0..1 similarity of two party names (legal forms, umlauts and case ignored; prefixes count). */
export function nameSimilarity(a: string, b: string): number {
  const ta = [...new Set(nameTokens(a))];
  const tb = [...new Set(nameTokens(b))];
  if (ta.length === 0 || tb.length === 0) return 0;
  const hit = (x: string, ys: string[]) => ys.some((y) => y === x || (x.length >= 4 && y.length >= 4 && (y.startsWith(x) || x.startsWith(y))));
  const common = ta.filter((x) => hit(x, tb)).length;
  return (2 * common) / (ta.length + tb.length);
}

/** All name tokens of `name` occur in `text` (e.g. "Payment from Huber KG"). */
function nameInText(name: string, text: string): boolean {
  const tn = nameTokens(name);
  if (tn.length === 0) return false;
  const tt = new Set(nameTokens(text));
  return tn.every((t) => tt.has(t));
}

const compact = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

// ── Candidates ──────────────────────────────────────────────────────────────────

export interface InvoiceCandidate {
  kind: "document";
  id: number;
  number: string;
  clientId: number;
  name: string;
  issueDate: string;
  dueDate: string | null;
  grossCents: number;
  /** gross − credited */
  dueCents: number;
  paidCents: number;
  openCents: number;
  /** open + fee + interest of the latest finalized reminder */
  reminderTotalCents: number | null;
  reminderNumbers: string[];
}

export interface ExpenseCandidate {
  kind: "expense";
  id: number;
  number: string;
  supplierInvoiceNumber: string;
  name: string;
  issueDate: string;
  dueDate: string | null;
  grossCents: number;
  dueCents: number;
  paidCents: number;
  openCents: number;
  /** receipt without amounts yet (gross 0): matched by name/purpose only, never auto-applied */
  noAmount: boolean;
  /** amount in the receipt's currency, if that isn't the euro */
  original: OriginalAmount | null;
  /** euro amount that earlier bookings gave the receipt: a further one adds to it (bankPaidExpenses) */
  bankCents: number | null;
  /** what to check once a booking sets the euro amount */
  hints: string[];
}

export type Candidate = InvoiceCandidate | ExpenseCandidate;

export function openInvoices(db: DbOrTx, ids?: number[]): InvoiceCandidate[] {
  const rows = db
    .select({
      id: documents.id,
      number: documents.number,
      clientId: documents.clientId,
      name: sql<string>`coalesce(json_extract(${documents.clientSnapshot}, '$.name'), ${clients.name}, '')`,
      issueDate: documents.issueDate,
      dueDate: documents.dueDate,
      grossCents: documents.grossCents,
    })
    .from(documents)
    .leftJoin(clients, eq(clients.id, documents.clientId))
    .where(
      and(
        eq(documents.type, "invoice"),
        inArray(documents.status, ["final", "sent"]),
        ids ? inArray(documents.id, ids) : undefined,
      ),
    )
    .all();
  if (rows.length === 0) return [];
  const docIds = rows.map((r) => r.id);
  const states = invoicePaymentStates(db, rows);
  const rems = db
    .select()
    .from(reminders)
    .where(and(inArray(reminders.invoiceId, docIds), ne(reminders.status, "draft")))
    .orderBy(desc(reminders.level), desc(reminders.id))
    .all();
  const remsByInvoice = new Map<number, typeof rems>();
  for (const m of rems) {
    const list = remsByInvoice.get(m.invoiceId);
    if (list) list.push(m);
    else remsByInvoice.set(m.invoiceId, [m]);
  }
  return rows.flatMap((r): InvoiceCandidate[] => {
    const { dueCents, paidCents, openCents } = states.get(r.id)!;
    if (openCents <= 0) return [];
    const own = remsByInvoice.get(r.id) ?? [];
    const latest = own[0];
    const extra = latest ? latest.feeCents + latest.interestCents : 0;
    return [
      {
        kind: "document",
        id: r.id,
        number: r.number ?? "",
        clientId: r.clientId,
        name: r.name,
        issueDate: r.issueDate,
        dueDate: r.dueDate,
        grossCents: r.grossCents,
        dueCents,
        paidCents,
        openCents,
        reminderTotalCents: extra > 0 ? openCents + extra : null,
        reminderNumbers: own.map((m) => m.number ?? "").filter(Boolean),
      },
    ];
  });
}

export function openExpenses(db: DbOrTx, ids?: number[]): ExpenseCandidate[] {
  const rows = db
    .select()
    .from(expenses)
    // a receipt without its euro amount needs the booking even if it is marked as paid
    .where(and(or(isNull(expenses.paidAt), and(isNotNull(expenses.originalCurrency), eq(expenses.grossCents, 0))), ids ? inArray(expenses.id, ids) : undefined))
    .all();
  const paid = paidCentsByExpense(db, rows.map((r) => r.id));
  const lineCounts = new Map(
    db.select({ id: expenseLines.expenseId, n: sql<number>`count(*)` }).from(expenseLines).groupBy(expenseLines.expenseId).all().map((l) => [l.id, l.n]),
  );
  return rows.flatMap((r): ExpenseCandidate[] => {
    // a refund: money comes in, so no booking gives it its euro amount
    if (isForeignRefund(r)) return [];
    const paidCents = paid.get(r.id) ?? 0;
    const openCents = r.grossCents - paidCents;
    if (r.paidAt && !isEuroMissing(r)) return [];
    const noAmount = r.grossCents === 0 && paidCents === 0;
    if (openCents <= 0 && !noAmount) return [];
    return [
      {
        kind: "expense",
        noAmount,
        original: originalAmountOf(r),
        bankCents: null,
        hints: isEuroMissing(r) ? euroSetHints({ vatTreatment: r.vatTreatment as VatTreatment, supplierUid: r.supplierUid, lineCount: lineCounts.get(r.id) ?? 0 }) : [],
        id: r.id,
        number: r.number ?? "",
        supplierInvoiceNumber: r.supplierInvoiceNumber,
        name: r.supplierName,
        issueDate: r.issueDate,
        dueDate: r.dueDate,
        grossCents: r.grossCents,
        dueCents: r.grossCents,
        paidCents,
        openCents,
      },
    ];
  });
}

const isForeignRefund = (e: Expense) => (originalAmountOf(e)?.cents ?? 0) < 0;

/** Receipts in a foreign currency whose euro amount came from the bank: a further instalment or a fee can be added by hand. */
function bankPaidExpenses(db: DbOrTx): ExpenseCandidate[] {
  const rows = db
    .select()
    .from(expenses)
    .where(and(isNotNull(expenses.originalCurrency), gt(expenses.grossCents, 0), inArray(expenses.id, db.select({ id: bankMatches.expenseId }).from(bankMatches).where(eq(bankMatches.setsAmount, true)))))
    .all();
  return rows.flatMap((r): ExpenseCandidate[] => {
    const bankCents = euroFromBank(db, r);
    if (bankCents === null) return [];
    return [
      {
        kind: "expense",
        noAmount: false,
        original: originalAmountOf(r),
        bankCents,
        hints: [],
        id: r.id,
        number: r.number ?? "",
        supplierInvoiceNumber: r.supplierInvoiceNumber,
        name: r.supplierName,
        issueDate: r.issueDate,
        dueDate: r.dueDate,
        grossCents: r.grossCents,
        dueCents: r.grossCents,
        paidCents: bankCents,
        openCents: 0,
      },
    ];
  });
}

/** Counterparty IBAN → client ids / normalized supplier names, learned from earlier allocations. */
export interface LearnedIbans {
  clients: Map<string, Set<number>>;
  suppliers: Map<string, Set<string>>;
}

const supplierKey = (name: string) => nameTokens(name).join(" ");

export function learnedIbans(db: DbOrTx): LearnedIbans {
  const rows = db
    .select({
      iban: bankTransactions.counterpartyIban,
      clientId: documents.clientId,
      supplier: expenses.supplierName,
    })
    .from(bankMatches)
    .innerJoin(bankTransactions, eq(bankTransactions.id, bankMatches.transactionId))
    .leftJoin(documents, eq(documents.id, bankMatches.documentId))
    .leftJoin(expenses, eq(expenses.id, bankMatches.expenseId))
    .where(ne(bankTransactions.counterpartyIban, ""))
    .all();
  const out: LearnedIbans = { clients: new Map(), suppliers: new Map() };
  for (const r of rows) {
    const iban = normalizeIban(r.iban);
    if (r.clientId != null) {
      const set = out.clients.get(iban) ?? new Set();
      set.add(r.clientId);
      out.clients.set(iban, set);
    }
    if (r.supplier) {
      const set = out.suppliers.get(iban) ?? new Set();
      set.add(supplierKey(r.supplier));
      out.suppliers.set(iban, set);
    }
  }
  return out;
}

// ── Scoring ─────────────────────────────────────────────────────────────────────

export type ReasonCode =
  | "number"
  | "number_weak"
  | "reminder_number"
  | "supplier_number"
  | "amount_exact"
  | "amount_reminder"
  | "partial"
  | "overpaid"
  | "iban"
  | "name"
  | "name_similar"
  | "before_issue"
  | "no_amount"
  | "euro_missing"
  | "adds_amount"
  | "rate_ok"
  | "rate_off"
  | "date_near";

export const REASON_LABELS: Record<ReasonCode, string> = {
  number: "Rechnungsnummer im Verwendungszweck",
  number_weak: "Rechnungsnummer (ohne Präfix) im Verwendungszweck",
  reminder_number: "Mahnungsnummer im Verwendungszweck",
  supplier_number: "Belegnummer des Lieferanten im Verwendungszweck",
  amount_exact: "Betrag exakt",
  amount_reminder: "Betrag inkl. Mahnspesen",
  partial: "Teilzahlung",
  overpaid: "Überzahlung",
  iban: "IBAN aus früherer Zahlung bekannt",
  name: "Name stimmt überein",
  name_similar: "Name ähnlich",
  before_issue: "Zahlung vor Belegdatum",
  no_amount: "Beleg ohne Beträge",
  euro_missing: "Euro-Betrag fehlt",
  adds_amount: "Weitere Abbuchung, erhöht den Euro-Betrag",
  rate_ok: "Kurs plausibel",
  rate_off: "Kurs passt nicht",
  date_near: "Datum passt",
};

export interface Suggestion {
  kind: "document" | "expense";
  id: number;
  number: string;
  name: string;
  issueDate: string;
  dueDate: string | null;
  grossCents: number;
  dueCents: number;
  paidCents: number;
  openCents: number;
  score: number;
  confidence: "high" | "medium" | "low";
  reasons: { code: ReasonCode; label: string }[];
  /** proposed allocation for one-click "Zuordnen" */
  amountCents: number;
  /** receipt in a foreign currency whose euro amount this allocation will set */
  original: OriginalAmount | null;
  /** euro amount from earlier bookings that this allocation adds to (only with `original`) */
  bankCents: number | null;
  /** what to check after assigning (German) */
  hints: string[];
  /** would be applied automatically (mode "safe" or the account's mode) */
  auto: boolean;
}

interface Scored {
  candidate: Candidate;
  score: number;
  codes: ReasonCode[];
  nameSim: number;
}

type TxLike = Pick<BankTransaction, "id" | "amountCents" | "bookingDate" | "counterpartyName" | "counterpartyIban" | "purpose" | "reference">;

function scorePair(tx: TxLike, remaining: number, c: Candidate, refs: TextRun[], { learned, rates }: Pick<MatchContext, "learned" | "rates">): Scored {
  const codes: ReasonCode[] = [];
  let score = 0;
  const text = `${tx.purpose} ${tx.reference}`;

  if (c.kind === "document") {
    const mention = c.number ? numberMention(refs, c.number) : null;
    if (mention === "full") {
      codes.push("number");
      score += 60;
    } else if (mention === "weak") {
      codes.push("number_weak");
      score += 40;
    } else if (c.reminderNumbers.some((n) => numberMention(refs, n, NO_WORDS) === "full")) {
      codes.push("reminder_number");
      score += 55;
    }
  } else {
    const sin = compact(c.supplierInvoiceNumber);
    if (sin.length >= 4 && /\d/.test(sin) && compact(text).includes(sin)) {
      codes.push("supplier_number");
      score += 55;
    }
  }

  const noAmount = c.kind === "expense" && c.noAmount;
  if (c.kind === "expense" && setsEuros(c)) {
    codes.push(c.bankCents === null ? "euro_missing" : "adds_amount");
    const ok = remaining > 0 ? ratePlausible(c.original!, (c.bankCents ?? 0) + remaining, rateAround(rates, c.original!.currency, tx.bookingDate)) : null;
    if (ok !== null) {
      codes.push(ok ? "rate_ok" : "rate_off");
      score += ok ? 30 : -40;
    }
    const days = daysFrom(c.issueDate, tx.bookingDate);
    if (days >= -3 && days <= 14) {
      codes.push("date_near");
      score += 4;
    }
  } else if (noAmount) {
    codes.push("no_amount");
  } else if (remaining === c.openCents) {
    codes.push("amount_exact");
    score += 35;
  } else if (c.kind === "document" && c.reminderTotalCents === remaining) {
    codes.push("amount_reminder");
    score += 30;
  } else if (remaining < c.openCents) {
    codes.push("partial");
  } else {
    codes.push("overpaid");
  }

  const iban = normalizeIban(tx.counterpartyIban);
  if (iban) {
    const known =
      c.kind === "document" ? learned.clients.get(iban)?.has(c.clientId) : learned.suppliers.get(iban)?.has(supplierKey(c.name));
    if (known) {
      codes.push("iban");
      score += 30;
    }
  }

  let nameSim = tx.counterpartyName ? nameSimilarity(tx.counterpartyName, c.name) : 0;
  if (nameSim < 0.8 && nameInText(c.name, `${tx.counterpartyName} ${tx.purpose}`)) nameSim = 0.8;
  if (nameSim >= 0.5) {
    codes.push(nameSim >= 0.8 ? "name" : "name_similar");
    // without an amount the name is the main signal
    score += Math.round((noAmount ? 40 : 20) * nameSim);
  }

  const tolerance = c.kind === "expense" ? -30 : 0; // expenses are often paid right before the receipt is dated
  if (daysFrom(c.issueDate, tx.bookingDate) < tolerance) {
    codes.push("before_issue");
    score -= 40;
  }
  return { candidate: c, score, codes, nameSim };
}

/** Allocating to it writes its euro amount. */
const setsEuros = (c: Candidate): c is ExpenseCandidate => c.kind === "expense" && !!c.original && (c.noAmount || c.bankCents !== null);

function daysFrom(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const SUGGEST_MIN_SCORE = 35;
const MAX_SUGGESTIONS = 3;

function qualifiesForAuto(s: Scored, mode: AutoMatchMode): boolean {
  if (mode === "off" || s.codes.includes("before_issue") || s.codes.includes("no_amount") || s.codes.includes("euro_missing")) return false;
  const has = (c: ReasonCode) => s.codes.includes(c);
  const number = has("number") || has("number_weak") || has("reminder_number") || has("supplier_number");
  const exact = has("amount_exact") || has("amount_reminder");
  if (number && exact) return true;
  if (has("amount_exact") && has("iban")) return true;
  if (mode === "aggressive") {
    if (has("amount_exact") && s.nameSim >= 0.8) return true;
    if ((has("number") || has("reminder_number") || has("supplier_number")) && has("partial")) return true;
  }
  return false;
}

export interface MatchContext {
  invoices: InvoiceCandidate[];
  expenses: ExpenseCandidate[];
  learned: LearnedIbans;
  rates: KnownRate[];
}

/** Exchange rate of an earlier receipt in a foreign currency, from its two amounts. */
export interface KnownRate {
  currency: string;
  date: string;
  /** units of the currency per euro */
  rate: number;
}

/** From 5,00 on: below that the rounding to the cent makes the rate too vague. */
const MIN_RATE_CENTS = 500;

function knownRates(db: DbOrTx): KnownRate[] {
  return db
    .select()
    .from(expenses)
    .where(and(isNotNull(expenses.originalCurrency), gt(expenses.originalCents, MIN_RATE_CENTS - 1), gt(expenses.grossCents, 0)))
    .all()
    .filter((e) => ratePlausible(originalAmountOf(e)!, e.grossCents) !== false && !looksUnconverted(e))
    .map((e) => ({ currency: e.originalCurrency!, date: e.paidAt ?? e.issueDate, rate: e.originalCents! / e.grossCents }));
}

/** The known rate closest to `date`, at most half a year away. */
function rateAround(rates: readonly KnownRate[], currency: string, date: string): number | null {
  let best: { days: number; rate: number } | null = null;
  for (const r of rates) {
    const days = Math.abs(daysFrom(r.date, date));
    if (r.currency === currency && days <= 183 && (!best || days < best.days)) best = { days, rate: r.rate };
  }
  return best?.rate ?? null;
}

export function loadContext(db: DbOrTx): MatchContext {
  return { invoices: openInvoices(db), expenses: openExpenses(db), learned: learnedIbans(db), rates: knownRates(db) };
}

function scoreAll(tx: TxLike, remaining: number, ctx: MatchContext): Scored[] {
  if (remaining <= 0 || tx.amountCents === 0) return [];
  const refs = textRuns(`${tx.purpose} ${tx.reference}`);
  const pool: Candidate[] = tx.amountCents > 0 ? ctx.invoices : ctx.expenses;
  return pool
    .map((c) => scorePair(tx, remaining, c, refs, ctx))
    .filter((s) => s.score >= SUGGEST_MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.candidate.issueDate.localeCompare(b.candidate.issueDate));
}

/** Allocation for a candidate: up to its open amount when the purpose names several documents (split), else all. */
function proposedAmount(remaining: number, s: Scored, numberHits: number): number {
  const c = s.candidate;
  if (remaining <= c.openCents || (c.kind === "expense" && c.noAmount) || setsEuros(c)) return remaining;
  if (s.codes.includes("amount_reminder")) return remaining;
  return numberHits > 1 ? c.openCents : remaining;
}

function toSuggestion(s: Scored, remaining: number, numberHits: number, auto: boolean): Suggestion {
  const c = s.candidate;
  const amountCents = proposedAmount(remaining, s, numberHits);
  const { original, bankCents, hints } = setsEuros(c) ? c : { original: null, bankCents: null, hints: [] };
  const rate = original && rateText(original, (bankCents ?? 0) + amountCents);
  const labelOf = (code: ReasonCode) => REASON_LABELS[code] + (rate && (code === "rate_ok" || code === "rate_off") ? ` (${rate})` : "");
  return {
    kind: c.kind,
    id: c.id,
    number: c.number,
    name: c.name,
    issueDate: c.issueDate,
    dueDate: c.dueDate,
    grossCents: c.grossCents,
    dueCents: c.dueCents,
    paidCents: c.paidCents,
    openCents: c.openCents,
    score: s.score,
    confidence: s.score >= 90 ? "high" : s.score >= 60 ? "medium" : "low",
    reasons: s.codes.map((code) => ({ code, label: labelOf(code) })),
    amountCents,
    original,
    bankCents,
    hints,
    auto,
  };
}

const numberHitCount = (scored: Scored[]) =>
  scored.filter((s) => s.codes.some((c) => c === "number" || c === "number_weak" || c === "reminder_number" || c === "supplier_number")).length;

/** Suggestions for one transaction (best first). */
export function suggestFor(tx: TxLike, remaining: number, ctx: MatchContext, mode: AutoMatchMode = "safe"): Suggestion[] {
  const scored = scoreAll(tx, remaining, ctx);
  const autoable = scored.filter((s) => qualifiesForAuto(s, mode));
  const hits = numberHitCount(scored);
  return scored
    .slice(0, MAX_SUGGESTIONS)
    .map((s) => toSuggestion(s, remaining, hits, autoable.length === 1 && autoable[0] === s));
}

/** Suggestions for open rows of a transaction list. */
export function withSuggestions<T extends TransactionRow>(db: DbOrTx, rows: T[]): (T & { suggestions: Suggestion[] })[] {
  const open = rows.filter((r) => r.status === "open" && r.remainingCents > 0);
  const ctx = open.length ? loadContext(db) : null;
  return rows.map((r) => ({
    ...r,
    suggestions: ctx && r.status === "open" && r.remainingCents > 0 ? suggestFor(r, r.remainingCents, ctx) : [],
  }));
}

/**
 * Open targets for the manual dialog, best match first. A search also finds receipts in a foreign currency that got their
 * euro amount from the bank (a further instalment, a fee).
 */
export function searchCandidates(
  db: DbOrTx,
  opts: { direction: "in" | "out"; q?: string; transactionId?: number },
): Suggestion[] {
  const ctx = loadContext(db);
  const tx = opts.transactionId ? getTransaction(db, opts.transactionId) : null;
  const q = opts.q?.trim().toLowerCase() ?? "";
  const pool: Candidate[] = opts.direction === "in" ? ctx.invoices : q ? [...ctx.expenses, ...bankPaidExpenses(db)] : ctx.expenses;
  const matchesQuery = (c: Candidate) =>
    !q ||
    c.number.toLowerCase().includes(q) ||
    compact(c.number).includes(compact(q)) ||
    c.name.toLowerCase().includes(q) ||
    (c.kind === "expense" && c.supplierInvoiceNumber.toLowerCase().includes(q)) ||
    String(c.openCents / 100).replace(".", ",").startsWith(q.replace(/\./g, ""));
  const remaining = tx ? tx.remainingCents : 0;
  const refs = tx ? textRuns(`${tx.purpose} ${tx.reference}`) : [];
  return pool
    .filter(matchesQuery)
    .map((c) => (tx ? scorePair(tx, remaining, c, refs, ctx) : { candidate: c, score: 0, codes: [], nameSim: 0 }))
    .sort((a, b) => b.score - a.score || b.candidate.issueDate.localeCompare(a.candidate.issueDate))
    .slice(0, 50)
    .map((s) => {
      const suggestion = toSuggestion(s, remaining, 0, false);
      const open = s.candidate.openCents;
      return { ...suggestion, amountCents: suggestion.original ? remaining : Math.min(remaining || open, open) };
    });
}

// ── Applying / reverting ────────────────────────────────────────────────────────

function sumAllocated(db: DbOrTx, transactionId: number): number {
  return (
    db
      .select({ s: sql<number>`coalesce(sum(${bankMatches.amountCents}), 0)` })
      .from(bankMatches)
      .where(eq(bankMatches.transactionId, transactionId))
      .get()?.s ?? 0
  );
}

function refreshTxStatus(db: DbOrTx, transactionId: number): void {
  const tx = db.select().from(bankTransactions).where(eq(bankTransactions.id, transactionId)).get();
  if (!tx || tx.status === "ignored") return;
  const allocated = sumAllocated(db, transactionId);
  const status = allocated >= Math.abs(tx.amountCents) ? "matched" : "open";
  if (status !== tx.status) db.update(bankTransactions).set({ status }).where(eq(bankTransactions.id, transactionId)).run();
}

function settleExpense(db: DbOrTx, expenseId: number, bankDates: Set<string>): void {
  const exp = db.select().from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!exp) return;
  const paid = paidCentsByExpense(db, [expenseId]).get(expenseId) ?? 0;
  const covered = paid > 0 && paid >= exp.grossCents;
  const last = lastPaymentDate(db, { expenseId });
  let paidAt = exp.paidAt;
  if (covered && (paidAt == null || bankDates.has(paidAt))) paidAt = last;
  else if (!covered && paidAt != null && bankDates.has(paidAt)) paidAt = null;
  if (paidAt !== exp.paidAt) db.update(expenses).set({ paidAt }).where(eq(expenses.id, expenseId)).run();
}

function bookingDatesOf(db: DbOrTx, target: { documentId?: number; expenseId?: number }): Set<string> {
  const rows = db
    .select({ d: bankTransactions.bookingDate })
    .from(bankMatches)
    .innerJoin(bankTransactions, eq(bankTransactions.id, bankMatches.transactionId))
    .where(target.documentId ? eq(bankMatches.documentId, target.documentId) : eq(bankMatches.expenseId, target.expenseId!))
    .all();
  return new Set(rows.map((r) => r.d));
}

/**
 * Allocate (part of) a transaction to invoices / expenses. Incoming money goes to invoices (final, sent or
 * already paid), outgoing to expenses or credit notes (refunds). The allocations may not exceed the
 * transaction's unallocated amount; a target may be overpaid. An expense in a foreign currency without a euro amount
 * takes the allocated amount as its own; one that got it that way takes a further booking assigned by hand on top.
 */
export function applyMatch(db: DbOrTx, transactionId: number, input: MatchInput, source: "auto" | "manual" = "manual"): TransactionRow {
  guardFilings(db, (t) => {
    const tx = t.select().from(bankTransactions).where(eq(bankTransactions.id, transactionId)).get();
    if (!tx) throw new HTTPException(404, { message: "Buchung nicht gefunden" });
    if (tx.status === "ignored") throw conflict("Die Buchung ist ignoriert");
    const incoming = tx.amountCents > 0;

    // merge duplicate targets
    const merged = new Map<string, { documentId?: number; expenseId?: number; amountCents: number }>();
    for (const a of input.allocations) {
      const key = a.documentId ? `d${a.documentId}` : `e${a.expenseId}`;
      const cur = merged.get(key) ?? { documentId: a.documentId ?? undefined, expenseId: a.expenseId ?? undefined, amountCents: 0 };
      cur.amountCents += a.amountCents;
      merged.set(key, cur);
    }
    const total = [...merged.values()].reduce((s, a) => s + a.amountCents, 0);
    const free = Math.abs(tx.amountCents) - sumAllocated(t, transactionId);
    if (total > free) throw unprocessable("Die Zuordnung übersteigt den noch offenen Buchungsbetrag");

    // payment dates that came from the bank, they may move to a later booking
    const bankDates = new Map<number, Set<string>>();
    for (const a of merged.values()) {
      let setsAmount = false;
      if (a.documentId) {
        const doc = t.select().from(documents).where(eq(documents.id, a.documentId)).get();
        if (!doc) throw unprocessable("Beleg nicht gefunden");
        if (doc.status === "draft") throw unprocessable("Entwürfe können nicht zugeordnet werden");
        if (incoming && doc.type !== "invoice") throw unprocessable("Zahlungseingänge können nur Rechnungen zugeordnet werden");
        if (!incoming && doc.type !== "credit_note") throw unprocessable("Zahlungsausgänge können nur Ausgaben oder Gutschriften zugeordnet werden");
      } else {
        if (incoming) throw unprocessable("Zahlungseingänge können nur Rechnungen zugeordnet werden");
        const e = t.select().from(expenses).where(eq(expenses.id, a.expenseId!)).get();
        if (!e) throw unprocessable("Ausgabe nicht gefunden");
        if (isForeignRefund(e)) throw unprocessable("Die Ausgabe ist eine Gutschrift in Fremdwährung, eine Abbuchung passt nicht dazu. Trag den Euro-Betrag in der Ausgabe ein.");
        const fromBank = source === "manual" ? euroFromBank(t, e) : null;
        if (fromBank !== null) {
          bankDates.set(e.id, bookingDatesOf(t, { expenseId: e.id }));
          setEuroAmount(t, e, fromBank + a.amountCents);
        }
        setsAmount = fromBank !== null || isEuroMissing(e);
      }
      t.insert(bankMatches)
        .values({ transactionId, documentId: a.documentId ?? null, expenseId: a.expenseId ?? null, amountCents: a.amountCents, source, setsAmount })
        .run();
      if (a.expenseId) takeMatchedAmount(t, a.expenseId); // if the euro amount is missing
    }
    refreshTxStatus(t, transactionId);
    for (const a of merged.values()) {
      if (a.documentId) settleInvoice(t, a.documentId, new Set());
      else settleExpense(t, a.expenseId!, bankDates.get(a.expenseId!) ?? new Set());
    }
  });
  return getTransaction(db, transactionId);
}

/**
 * An expense in a foreign currency without a euro amount takes what its bookings debited. Also for one matched before it got
 * its currency (its euros were the foreign amount and are gone now). `shares`: proportions of the lines, if known.
 */
export function takeMatchedAmount(t: DbOrTx, expenseId: number, shares?: readonly number[]): void {
  const e = t.select().from(expenses).where(eq(expenses.id, expenseId)).get();
  const paid = paidCentsByExpense(t, [expenseId]).get(expenseId) ?? 0;
  if (!e || !paid || !isEuroMissing(e) || isForeignRefund(e)) return;
  t.update(bankMatches).set({ setsAmount: true }).where(eq(bankMatches.expenseId, expenseId)).run();
  setEuroAmount(t, e, paid, shares);
  settleExpense(t, expenseId, bookingDatesOf(t, { expenseId }));
}

/** Remove allocations (one match or all of a transaction) and revert payment states set by the bank. */
export function unmatch(db: DbOrTx, by: { transactionId: number } | { matchId: number }): TransactionRow {
  const transactionId = guardFilings(db, (t) => {
    const rows = t
      .select()
      .from(bankMatches)
      .where("matchId" in by ? eq(bankMatches.id, by.matchId) : eq(bankMatches.transactionId, by.transactionId))
      .all();
    if ("matchId" in by && rows.length === 0) throw new HTTPException(404, { message: "Zuordnung nicht gefunden" });
    const txId = "matchId" in by ? rows[0]!.transactionId : by.transactionId;
    const targets = rows.map((r) => ({ documentId: r.documentId ?? undefined, expenseId: r.expenseId ?? undefined }));
    const before = targets.map((tg) => bookingDatesOf(t, tg));
    const ids = [...new Set(rows.flatMap((r) => (r.setsAmount && r.expenseId ? [r.expenseId] : [])))];
    const fromBank = (ids.length ? t.select().from(expenses).where(inArray(expenses.id, ids)).all() : []).filter((e) => euroFromBank(t, e) !== null);
    t.delete(bankMatches)
      .where(inArray(bankMatches.id, rows.map((r) => r.id)))
      .run();
    refreshTxStatus(t, txId);
    // each booking takes back its share of the euro amount; one changed by hand stays
    for (const e of fromBank) setEuroAmount(t, e, e.grossCents - rows.filter((r) => r.setsAmount && r.expenseId === e.id).reduce((s, r) => s + r.amountCents, 0));
    targets.forEach((tg, i) => {
      if (tg.documentId) settleInvoice(t, tg.documentId, before[i]!);
      else if (tg.expenseId) settleExpense(t, tg.expenseId, before[i]!);
    });
    return txId;
  });
  return getTransaction(db, transactionId);
}

/**
 * Remove all bank allocations of a document ("Zahlung zurücksetzen" with removeAllocations): the transactions
 * become open again. The document status is left to the caller (changeStatus "unpaid").
 */
export function removeDocumentAllocations(db: DbOrTx, documentId: number): void {
  guardFilings(db, (t) => {
    const rows = t.select().from(bankMatches).where(eq(bankMatches.documentId, documentId)).all();
    if (rows.length === 0) return;
    t.delete(bankMatches).where(eq(bankMatches.documentId, documentId)).run();
    for (const txId of new Set(rows.map((r) => r.transactionId))) refreshTxStatus(t, txId);
  });
}

/**
 * Apply unique high-confidence matches to open transactions (all, or the given ones).
 * Matches that would change a filed tax period (services/tax-filings.ts) are left as suggestions and counted in `locked`.
 */
export function autoMatch(
  db: DbOrTx,
  opts: { mode: AutoMatchMode; transactionIds?: number[]; accountId?: number },
): { matched: number; locked: number } {
  const none = { matched: 0, locked: 0 };
  if (opts.mode === "off") return none;
  if (opts.transactionIds && opts.transactionIds.length === 0) return none;
  const txs = db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.status, "open"),
        opts.transactionIds ? inArray(bankTransactions.id, opts.transactionIds) : undefined,
        opts.accountId ? eq(bankTransactions.accountId, opts.accountId) : undefined,
        ne(bankTransactions.amountCents, 0),
      ),
    )
    .all();
  if (txs.length === 0) return none;
  const ctx = loadContext(db);
  const proposals: { tx: BankTransaction; s: Scored; amount: number }[] = [];
  for (const tx of txs) {
    const remaining = Math.abs(tx.amountCents) - sumAllocated(db, tx.id);
    const scored = scoreAll(tx, remaining, ctx);
    const autoable = scored.filter((s) => qualifiesForAuto(s, opts.mode));
    if (autoable.length !== 1) continue;
    proposals.push({ tx, s: autoable[0]!, amount: proposedAmount(remaining, autoable[0]!, numberHitCount(scored)) });
  }
  // a target claimed by several transactions is ambiguous → leave all of them as suggestions
  const claims = new Map<string, number>();
  const key = (p: (typeof proposals)[number]) => `${p.s.candidate.kind}-${p.s.candidate.id}`;
  for (const p of proposals) claims.set(key(p), (claims.get(key(p)) ?? 0) + 1);
  const unique = proposals.filter((p) => claims.get(key(p)) === 1);
  const locked = guardEach(db, unique, (t, p) => {
    const c = p.s.candidate;
    applyMatch(t, p.tx.id, { allocations: [c.kind === "document" ? { documentId: c.id, amountCents: p.amount } : { expenseId: c.id, amountCents: p.amount }] }, "auto");
  });
  return { matched: unique.length - locked, locked };
}


import { and, asc, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { formatDate, todayIso } from "../../shared/dates";
import { formatCents } from "../../shared/money";
import type { TaxFilingCreate } from "../../shared/schemas/tax-filing";
import {
  changedRows,
  compareFigures,
  type FilingComparisonRow,
  filingName,
  type FiguresOfKind,
  type FilingFigures,
  filingSections,
  isEmptyZm,
  parseFigures,
  sameFigures,
  TAX_FILING_KIND_LABELS,
  type TaxFilingKind,
  uvaFigures,
  yearFigures,
  zmFigures,
} from "../../shared/tax-filings";
import { parsePeriod, type TaxPeriod } from "../../shared/tax-report";
import type { DbOrTx } from "../db/client";
import { type TaxFilingRow, taxFilings } from "../db/schema";
import { computeUva, computeZm, taxData, TaxData, type TaxSource } from "./tax";
import { getAnswers } from "./tax-answers";
import { yearAmounts } from "./tax-years";
import { computeU1 } from "./u1";

// Filed tax reports and the lock on them.
//
// The lock goes by effect, not by date: guardFilings() runs a write in a transaction, computes the figures of every
// active filing before and after it and rolls back with a 409 when one of them moved. So it needs no rules about which
// field of which record counts in which period; whatever computeUva, computeZm, computeEar, computeYearEnd (with the
// year-end answers) and computeU1 take into account is covered.
// The data behind the figures is loaded once before and once after the write (TaxData in tax.ts), never kept from one
// write to the next: another process (MCP) may have written in between.
// Every write that can reach those figures goes through it: see docs/architecture.md, "Filed periods (lock)", and
// tax-filings-coverage.test.ts, which fails for a mutating route nobody has classified.

const conflict = (message: string) => new HTTPException(409, { message });
const unprocessable = (message: string) => new HTTPException(422, { message });

/** A write was refused because it would change reported figures. The write is rolled back completely. */
export class FilingLockError extends HTTPException {
  constructor(message: string) {
    super(409, { message });
    this.name = "FilingLockError";
  }
}

export type TaxFiling = FiguresOfKind & {
  id: number;
  periodKey: string;
  periodLabel: string;
  filedOn: string;
  note: string;
  /** null = active (locks its period) */
  reopenedAt: string | null;
  reopenReason: string;
  createdAt: string;
};

function toFiling(r: TaxFilingRow): TaxFiling {
  return {
    id: r.id,
    kind: r.kind,
    periodKey: r.periodKey,
    periodLabel: parsePeriod(r.periodKey)?.label ?? r.periodKey,
    filedOn: r.filedOn,
    figures: parseFigures(r.kind, r.figures),
    note: r.note,
    reopenedAt: r.reopenedAt,
    reopenReason: r.reopenReason,
    createdAt: r.createdAt,
  } as TaxFiling; // parseFigures returns the figures of r.kind
}

// ── Figures ─────────────────────────────────────────────────────────────────────

function liveFigures(source: TaxSource, kind: TaxFilingKind, period: TaxPeriod, euServicesIn021: boolean): FilingFigures {
  const data = taxData(source);
  if (kind === "uva") return uvaFigures(computeUva(data, period, { euServicesIn021 }));
  if (kind === "zm") return zmFigures(computeZm(data, period));
  const { ear, result } = yearAmounts(data, period.year);
  return yearFigures(ear, result, getAnswers(data.db, period.year), computeU1(data, period.year));
}

/** Today's figures for a filing's period, computed the way it was filed. */
function currentFigures(source: TaxSource, f: TaxFiling): FilingFigures {
  return liveFigures(source, f.kind, parsePeriod(f.periodKey)!, f.kind === "uva" && f.figures.euServicesIn021);
}

/** currentFigures of every filing, from one load of the data. */
function allFigures(db: DbOrTx, filings: readonly TaxFiling[]): FilingFigures[] {
  const data = new TaxData(db);
  return filings.map((f) => currentFigures(data, f));
}

// ── Lock ────────────────────────────────────────────────────────────────────────

const activeFilings = (db: DbOrTx) => db.select().from(taxFilings).where(isNull(taxFilings.reopenedAt)).all().map(toFiling);

/** "Jahreserklärung 2026 (abgegeben am 10.06.2027; KZ 9234: 5.850,00 € → 0,00 €)" */
function movedText(f: TaxFiling, moved: readonly FilingComparisonRow[]): string {
  // name the cause rather than a total that follows from it
  const m = moved.find((r) => r.key !== "095" && !["summary", "yearResult", "e1"].includes(r.section)) ?? moved[0]!;
  const when = isEmptyZm(f.kind, f.figures) ? "abgeschlossen" : "abgegeben";
  if (m.text) return `${filingName(f.kind, f.periodKey)} (${when} am ${formatDate(f.filedOn)}; ${m.label}: ${m.text.reported} → ${m.text.current})`;
  const name = f.kind === "uva" || (f.kind === "year" && m.label.startsWith("KZ ")) ? m.label.split(" ").slice(0, 2).join(" ") : m.label;
  return `${filingName(f.kind, f.periodKey)} (${when} am ${formatDate(f.filedOn)}; ${name}: ${formatCents(m.reportedCents)} → ${formatCents(m.currentCents)})`;
}

function lockMessage(hits: { filing: TaxFiling; moved: FilingComparisonRow[] }[]): string {
  const list = hits.map(({ filing, moved }) => movedText(filing, moved));
  const many = hits.length > 1;
  return (
    `Nicht gespeichert: Die Änderung würde ${many ? "bereits abgegebene Meldungen" : "eine bereits abgegebene Meldung"} verändern: ${list.join(", ")}. ` +
    `Bitte Beleg- und Zahlungsdatum prüfen oder unter „Steuern“ beim ${many ? "jeweiligen " : ""}Zeitraum „Korrigieren“ wählen, danach ändern und die Meldung berichtigt neu abgeben.`
  );
}

/** Inside a guarded write (synchronous, so a plain flag is enough): nested guards leave the check to the outermost. */
let guarding = false;

function runInGuard<T>(write: () => T): T {
  guarding = true;
  try {
    return write();
  } finally {
    guarding = false;
  }
}

/**
 * Runs `write` in a transaction and refuses it (FilingLockError, rolled back) if it changes the figures of an active
 * filing. Compared with the live figures before the write, not the frozen ones, so a deviation that is already there
 * doesn't block unrelated work; a write that brings the figures back to the reported ones is allowed.
 * Without active filings nothing is computed. `write` must be synchronous, and callers with files must only touch them
 * after this returns (or clean up when it throws).
 */
export function guardFilings<T>(db: DbOrTx, write: (tx: DbOrTx) => T): T {
  if (guarding) return db.transaction((tx) => write(tx));
  return db.transaction((tx) => {
    const filings = activeFilings(tx);
    if (filings.length === 0) return write(tx);
    const before = allFigures(tx, filings);
    const result = runInGuard(() => write(tx));
    const after = allFigures(tx, filings);
    const hits = filings.flatMap((filing, i) => {
      const moved = refusedRows(filing, before[i]!, after[i]!);
      return moved.length ? [{ filing, moved }] : [];
    });
    if (hits.length) throw new FilingLockError(lockMessage(hits));
    return result;
  });
}

const REFUSED = Symbol("batch would change a filed period");

/**
 * guardFilings for a list of independent writes that must not fail: `write` runs for every item, the ones that would
 * change an active filing are left out (rolled back). Returns how many were left out. A batch that is refused is halved
 * until only those are left. All in one transaction, so the figures after an accepted batch are the ones before the next.
 */
export function guardEach<T>(db: DbOrTx, items: readonly T[], write: (tx: DbOrTx, item: T) => void): number {
  return db.transaction((tx) => {
    const filings = guarding ? [] : activeFilings(tx);
    if (filings.length === 0) {
      for (const item of items) write(tx, item);
      return 0;
    }
    let before = allFigures(tx, filings);
    // the filing that refused last is checked first: neighbouring items usually hit the same one
    const order = filings.map((_, i) => i);

    const accepted = (batch: readonly T[]): boolean => {
      try {
        before = tx.transaction((t) => {
          runInGuard(() => batch.forEach((item) => write(t, item)));
          const data = new TaxData(t);
          const after: FilingFigures[] = [];
          for (const [n, i] of order.entries()) {
            after[i] = currentFigures(data, filings[i]!);
            if (refusedRows(filings[i]!, before[i]!, after[i]!).length === 0) continue;
            order.unshift(...order.splice(n, 1));
            throw REFUSED;
          }
          return after;
        });
        return true;
      } catch (err) {
        if (err !== REFUSED) throw err;
        return false;
      }
    };

    /** Items left out. `refused`: known to be refused as a whole, so it isn't tried. */
    const run = (batch: readonly T[], refused = false): number => {
      if (batch.length === 0 || (!refused && accepted(batch))) return 0;
      if (batch.length === 1) return 1;
      const half = Math.ceil(batch.length / 2);
      const left = run(batch.slice(0, half));
      // the first half went through completely, but both together don't: then the second half doesn't either
      return left + run(batch.slice(half), left === 0);
    };
    return run(items);
  });
}

/** What a write changed in a filing's figures and is not allowed to; [] = fine. */
function refusedRows(filing: TaxFiling, before: FilingFigures, after: FilingFigures): FilingComparisonRow[] {
  if (changedRows(compareFigures(filing.kind, filing.figures, after)).length === 0) return [];
  return movedRows(filing, before, after);
}

/** Entries and answers that differ between two sets of live figures, as far as the filing has reported them. */
function movedRows(filing: TaxFiling, before: FilingFigures, after: FilingFigures): FilingComparisonRow[] {
  const reported = filingSections(filing.kind, filing.figures);
  const answers = new Set(filing.kind === "year" ? filing.figures.answers?.map((x) => x.key) : []);
  return changedRows(compareFigures(filing.kind, before, after)).filter((r) => (r.section === "answers" ? answers.has(r.key) : r.section in reported));
}

/**
 * Hint before finalizing an EU reverse-charge document: its period's UVA is filed (these services aren't in it, so the
 * lock lets the document through), but no ZM is marked as filed, and the document changes that ZM. Null otherwise.
 * `zmDate`: the document's date for the ZM (serviceDateOf in services/tax.ts). `finalizedAt`: for a document that is
 * already final, only if it became so after the UVA was marked as filed.
 */
export function openZmWarning(db: DbOrTx, zmDate: string, finalizedAt?: string | null): string | null {
  const covers = (f: TaxFilingRow) => {
    const p = parsePeriod(f.periodKey)!;
    return zmDate >= p.from && zmDate <= p.to;
  };
  const filings = db.select().from(taxFilings).where(isNull(taxFilings.reopenedAt)).all().filter(covers);
  const uva = filings.find((f) => f.kind === "uva");
  if (!uva || filings.some((f) => f.kind === "zm") || (finalizedAt && finalizedAt < uva.createdAt)) return null;
  const zm = filingName("zm", uva.periodKey);
  return `Der Beleg ändert die ${zm}: Die UVA für diesen Zeitraum ist abgegeben, die ZM ist in nesev nicht als abgegeben markiert. Falls du sie schon eingereicht hast, danach berichtigen; sonst muss dieser Umsatz noch hinein. Maßgeblich ist das Ende des Leistungszeitraums, sonst das Belegdatum.`;
}

// ── Effect of filing and reopening on other filings ─────────────────────────────
//
// Filing or reopening a period changes no record, but later years look at it: the Gewinnfreibetrag to add back (KZ 9234)
// is the one the earlier year was filed with, and the U 1 looks at the filed UVAs. Never refused, because reopening has
// to be possible at any time; the user is told before (filingEffects) and after (`affected`).

/** Another active filing whose current figures move. */
export interface AffectedFiling {
  /** filing, date and the figure that moves (movedText) */
  text: string;
  /** afterwards the figures are the reported ones again */
  restored: boolean;
}

/** Runs `write` and compares the other active filings before and after it. `reopening`: the filing it reopens. */
function withEffects<T>(tx: DbOrTx, reopening: number | null, write: () => T): { result: T; affected: AffectedFiling[] } {
  const others = activeFilings(tx).filter((f) => f.id !== reopening);
  if (!others.length) return { result: write(), affected: [] };
  const before = allFigures(tx, others);
  const result = write();
  const after = allFigures(tx, others);
  const affected = others.flatMap((f, i) => {
    const moved = movedRows(f, before[i]!, after[i]!);
    return moved.length ? [{ text: movedText(f, moved), restored: changedRows(compareFigures(f.kind, f.figures, after[i]!)).length === 0 }] : [];
  });
  return { result, affected };
}

const DRY_RUN = Symbol("roll back a dry run");

/**
 * What filing the period now, or reopening it if it is filed, does to other active filings. Does it in a transaction
 * that is always rolled back.
 */
export function filingEffects(db: DbOrTx, q: { kind: TaxFilingKind; period: string; euServicesIn021?: boolean }): AffectedFiling[] {
  const period = parsePeriod(q.period)!;
  let affected: AffectedFiling[] = [];
  try {
    db.transaction((tx) => {
      const active = filingsOfKind(tx, q.kind).find((r) => r.periodKey === period.key && !r.reopenedAt);
      affected = withEffects(tx, active?.id ?? null, () => {
        if (active) return markReopened(tx, active.id, "");
        const figures = liveFigures(tx, q.kind, period, q.kind === "uva" && !!q.euServicesIn021);
        return insertFiling(tx, { kind: q.kind, periodKey: period.key, filedOn: todayIso(), note: "" }, figures);
      }).affected;
      throw DRY_RUN;
    });
  } catch (err) {
    if (err !== DRY_RUN) throw err;
  }
  return affected;
}

const insertFiling = (tx: DbOrTx, row: { kind: TaxFilingKind; periodKey: string; filedOn: string; note: string }, figures: FilingFigures): TaxFilingRow =>
  tx.insert(taxFilings).values({ ...row, figures: figures as unknown as Record<string, unknown> }).returning().get();

const markReopened = (tx: DbOrTx, id: number, reason: string): TaxFilingRow =>
  tx
    .update(taxFilings)
    .set({ reopenedAt: new Date().toISOString(), reopenReason: reason })
    .where(and(eq(taxFilings.id, id), isNull(taxFilings.reopenedAt)))
    .returning()
    .get();

// ── Filing, reopening, status ───────────────────────────────────────────────────

/** Why the period can't be filed now (German), or null. `rows` = every filing of the kind. */
function filingBlocker(kind: TaxFilingKind, period: TaxPeriod, rows: TaxFilingRow[], today: string): string | null {
  if (kind === "year" ? period.kind !== "year" : period.kind === "year") {
    return kind === "year" ? "Die Jahreserklärung braucht ein Kalenderjahr." : `Eine ${TAX_FILING_KIND_LABELS[kind]} gibt es nur für einen Monat oder ein Quartal.`;
  }
  if (period.to >= today) return `Der Zeitraum ${period.label} ist noch nicht zu Ende.`;
  for (const r of rows) {
    if (r.reopenedAt) continue;
    const other = parsePeriod(r.periodKey)!;
    if (other.key === period.key) return `${filingName(kind, period.key)} ist bereits als abgegeben markiert.`;
    if (other.from <= period.to && other.to >= period.from) {
      return `${period.label} überschneidet sich mit der abgegebenen ${TAX_FILING_KIND_LABELS[kind]} ${other.label}.`;
    }
  }
  return null;
}

const filingsOfKind = (db: DbOrTx, kind: TaxFilingKind) =>
  db.select().from(taxFilings).where(eq(taxFilings.kind, kind)).orderBy(asc(taxFilings.id)).all();

/** The filing, and the other active filings whose figures moved with it. */
export type FiledResult = TaxFiling & { affected: AffectedFiling[] };

export function createTaxFiling(db: DbOrTx, input: TaxFilingCreate, today = todayIso()): FiledResult {
  const period = parsePeriod(input.periodKey)!;
  return db.transaction((tx) => {
    const rows = filingsOfKind(tx, input.kind);
    const blocker = filingBlocker(input.kind, period, rows, today);
    if (blocker) throw conflict(blocker);
    if (input.filedOn > today) throw unprocessable("Das Abgabedatum liegt in der Zukunft.");
    if (input.filedOn <= period.to) throw unprocessable("Das Abgabedatum muss nach dem Ende des Zeitraums liegen.");
    const previous = rows.filter((r) => r.periodKey === period.key).at(-1);
    if (previous && input.filedOn < previous.filedOn) {
      throw unprocessable(`Das Abgabedatum liegt vor der vorherigen Abgabe (${formatDate(previous.filedOn)}).`);
    }
    const figures = liveFigures(tx, input.kind, period, input.kind === "uva" && input.euServicesIn021);
    // only what the user has seen gets frozen (another tab, an import or the assistant may have changed something)
    if (!sameFigures(input.kind, parseFigures(input.kind, input.expected), figures)) throw conflict("Werte haben sich geändert, bitte neu prüfen.");
    const { result, affected } = withEffects(tx, null, () => insertFiling(tx, { kind: input.kind, periodKey: period.key, filedOn: input.filedOn, note: input.note }, figures));
    return { ...toFiling(result), affected };
  });
}

/** „Korrigieren“: unlocks the period. The filing stays in the history; the corrected one is filed as a new row. */
export function reopenTaxFiling(db: DbOrTx, id: number, reason: string): FiledResult {
  return db.transaction((tx) => {
    const row = tx.select().from(taxFilings).where(eq(taxFilings.id, id)).get();
    if (!row) throw new HTTPException(404, { message: "Meldung nicht gefunden" });
    if (row.reopenedAt) throw conflict("Diese Meldung wurde bereits zur Korrektur geöffnet.");
    const { result, affected } = withEffects(tx, id, () => markReopened(tx, id, reason));
    return { ...toFiling(result), affected };
  });
}

/** Every filing of a calendar year (all kinds), oldest first. */
export function listTaxFilings(db: DbOrTx, year: number): TaxFiling[] {
  return db
    .select()
    .from(taxFilings)
    .orderBy(asc(taxFilings.id))
    .all()
    .filter((r) => parsePeriod(r.periodKey)?.year === year)
    .map(toFiling);
}

export interface TaxFilingStatus {
  kind: TaxFilingKind;
  period: TaxPeriod;
  /** open: never filed · filed: locked · correcting: reopened and not filed again yet */
  state: "open" | "filed" | "correcting";
  /** why „Als abgegeben markieren“ isn't possible (state open/correcting), or null */
  blocker: string | null;
  /** the newest filing of the period (state filed/correcting) */
  filing: TaxFiling | null;
  /** all filings of the period, newest first */
  history: TaxFiling[];
  /** newest filing vs. today's figures; [] when never filed */
  comparison: FilingComparisonRow[];
  /** entries of `comparison` that differ */
  changedCount: number;
}

export function taxFilingStatus(source: TaxSource, kind: TaxFilingKind, periodKey: string, today = todayIso()): TaxFilingStatus {
  const data = taxData(source);
  const period = parsePeriod(periodKey)!;
  const rows = filingsOfKind(data.db, kind);
  const history = rows.filter((r) => r.periodKey === period.key).map(toFiling).reverse();
  const filing = history[0] ?? null;
  const state = !filing ? "open" : filing.reopenedAt ? "correcting" : "filed";
  const comparison = filing ? compareFigures(kind, filing.figures, currentFigures(data, filing)) : [];
  return {
    kind,
    period,
    state,
    blocker: state === "filed" ? null : filingBlocker(kind, period, rows, today),
    filing,
    history,
    comparison,
    changedCount: changedRows(comparison).length,
  };
}

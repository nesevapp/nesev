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
  type FilingFigures,
  filingSections,
  isEmptyZm,
  parseFigures,
  sameFigures,
  TAX_FILING_KIND_LABELS,
  type TaxFilingKind,
  type UvaFigures,
  uvaFigures,
  type YearFigures,
  yearFigures,
  zmFigures,
} from "../../shared/tax-filings";
import { parsePeriod, type TaxPeriod } from "../../shared/tax-report";
import type { DbOrTx } from "../db/client";
import { type TaxFilingRow, taxFilings } from "../db/schema";
import { computeEar, computeUva, computeZm } from "./tax";
import { computeYearEnd, getAnswers } from "./tax-years";
import { computeU1 } from "./u1";

// Filed tax reports and the lock on them.
//
// The lock goes by effect, not by date: guardFilings() runs a write in a transaction, computes the figures of every
// active filing before and after it and rolls back with a 409 when one of them moved. So it needs no rules about which
// field of which record counts in which period; whatever computeUva/computeZm/computeEar take into account is covered.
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

export interface TaxFiling {
  id: number;
  kind: TaxFilingKind;
  periodKey: string;
  periodLabel: string;
  filedOn: string;
  figures: FilingFigures;
  note: string;
  /** null = active (locks its period) */
  reopenedAt: string | null;
  reopenReason: string;
  createdAt: string;
}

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
  };
}

// ── Figures ─────────────────────────────────────────────────────────────────────

function liveFigures(db: DbOrTx, kind: TaxFilingKind, period: TaxPeriod, euServicesIn021: boolean): FilingFigures {
  if (kind === "uva") return uvaFigures(computeUva(db, period, { euServicesIn021 }));
  if (kind === "zm") return zmFigures(computeZm(db, period));
  const ear = computeEar(db, period.year);
  return yearFigures(ear, computeYearEnd(db, period.year, { ear, figuresOnly: true }), getAnswers(db, period.year), computeU1(db, period.year));
}

/** Today's figures for a filing's period, computed the way it was filed. */
function currentFigures(db: DbOrTx, f: TaxFiling): FilingFigures {
  return liveFigures(db, f.kind, parsePeriod(f.periodKey)!, f.kind === "uva" && (f.figures as UvaFigures).euServicesIn021);
}

// ── Lock ────────────────────────────────────────────────────────────────────────

const activeFilings = (db: DbOrTx) => db.select().from(taxFilings).where(isNull(taxFilings.reopenedAt)).all().map(toFiling);

function lockMessage(hits: { filing: TaxFiling; moved: FilingComparisonRow[] }[]): string {
  const list = hits.map(({ filing: f, moved }) => {
    // name the cause rather than a total that follows from it
    const m = moved.find((r) => r.key !== "095" && !["summary", "yearResult", "e1"].includes(r.section)) ?? moved[0]!;
    const when = isEmptyZm(f.kind, f.figures) ? "abgeschlossen" : "abgegeben";
    if (m.text) return `${filingName(f.kind, f.periodKey)} (${when} am ${formatDate(f.filedOn)}; ${m.label}: ${m.text.reported} → ${m.text.current})`;
    const name = f.kind === "uva" || (f.kind === "year" && m.label.startsWith("KZ ")) ? m.label.split(" ").slice(0, 2).join(" ") : m.label;
    return `${filingName(f.kind, f.periodKey)} (${when} am ${formatDate(f.filedOn)}; ${name}: ${formatCents(m.reportedCents)} → ${formatCents(m.currentCents)})`;
  });
  const many = hits.length > 1;
  return (
    `Nicht gespeichert: Die Änderung würde ${many ? "bereits abgegebene Meldungen" : "eine bereits abgegebene Meldung"} verändern: ${list.join(", ")}. ` +
    `Bitte Beleg- und Zahlungsdatum prüfen oder unter „Steuern“ beim ${many ? "jeweiligen " : ""}Zeitraum „Korrigieren“ wählen, danach ändern und die Meldung berichtigt neu abgeben.`
  );
}

/** Inside a guarded write (synchronous, so a plain flag is enough): nested guards leave the check to the outermost. */
let guarding = false;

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
    const before = filings.map((f) => currentFigures(tx, f));
    guarding = true;
    let result: T;
    try {
      result = write(tx);
    } finally {
      guarding = false;
    }
    const hits = filings.flatMap((filing, i) => {
      const after = currentFigures(tx, filing);
      if (changedRows(compareFigures(filing.kind, filing.figures, after)).length === 0) return [];
      const moved = movedRows(filing, before[i]!, after);
      return moved.length ? [{ filing, moved }] : [];
    });
    if (hits.length) throw new FilingLockError(lockMessage(hits));
    return result;
  });
}

/** Entries and answers that differ between two sets of live figures, as far as the filing has reported them. */
function movedRows(filing: TaxFiling, before: FilingFigures, after: FilingFigures): FilingComparisonRow[] {
  const reported = filingSections(filing.kind, filing.figures);
  const answers = new Set(filing.kind === "year" ? (filing.figures as YearFigures).answers?.map((x) => x.key) : []);
  return changedRows(compareFigures(filing.kind, before, after)).filter((r) => (r.section === "answers" ? answers.has(r.key) : r.section in reported));
}

/**
 * Hint before finalizing an EU reverse-charge document: its period's UVA is filed (these services aren't in it, so the
 * lock lets the document through), but no ZM is marked as filed, and the document changes that ZM. Null otherwise.
 * `zmDate`: the document's date for the ZM (serviceDateOf in services/tax.ts).
 */
export function openZmWarning(db: DbOrTx, zmDate: string): string | null {
  const covers = (f: TaxFilingRow) => {
    const p = parsePeriod(f.periodKey)!;
    return zmDate >= p.from && zmDate <= p.to;
  };
  const filings = db.select().from(taxFilings).where(isNull(taxFilings.reopenedAt)).all().filter(covers);
  const uva = filings.find((f) => f.kind === "uva");
  if (!uva || filings.some((f) => f.kind === "zm")) return null;
  const zm = filingName("zm", uva.periodKey);
  return `Der Beleg ändert die ${zm}: Die UVA für diesen Zeitraum ist abgegeben, die ZM ist in nesev nicht als abgegeben markiert. Falls du sie schon eingereicht hast, danach berichtigen; sonst muss dieser Umsatz noch hinein. Maßgeblich ist das Ende des Leistungszeitraums, sonst das Belegdatum.`;
}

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

export function createTaxFiling(db: DbOrTx, input: TaxFilingCreate, today = todayIso()): TaxFiling {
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
    return toFiling(
      tx
        .insert(taxFilings)
        .values({ kind: input.kind, periodKey: period.key, filedOn: input.filedOn, note: input.note, figures: figures as unknown as Record<string, unknown> })
        .returning()
        .get(),
    );
  });
}

/** „Korrigieren“: unlocks the period. The filing stays in the history; the corrected one is filed as a new row. */
export function reopenTaxFiling(db: DbOrTx, id: number, reason: string): TaxFiling {
  return db.transaction((tx) => {
    const row = tx.select().from(taxFilings).where(eq(taxFilings.id, id)).get();
    if (!row) throw new HTTPException(404, { message: "Meldung nicht gefunden" });
    if (row.reopenedAt) throw conflict("Diese Meldung wurde bereits zur Korrektur geöffnet.");
    return toFiling(
      tx
        .update(taxFilings)
        .set({ reopenedAt: new Date().toISOString(), reopenReason: reason })
        .where(and(eq(taxFilings.id, id), isNull(taxFilings.reopenedAt)))
        .returning()
        .get(),
    );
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

export function taxFilingStatus(db: DbOrTx, kind: TaxFilingKind, periodKey: string, today = todayIso()): TaxFilingStatus {
  const period = parsePeriod(periodKey)!;
  const rows = filingsOfKind(db, kind);
  const history = rows.filter((r) => r.periodKey === period.key).map(toFiling).reverse();
  const filing = history[0] ?? null;
  const state = !filing ? "open" : filing.reopenedAt ? "correcting" : "filed";
  const comparison = filing ? compareFigures(kind, filing.figures, currentFigures(db, filing)) : [];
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

import { join } from "node:path";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { type AnalysisQueueItem, type AnalysisStatus, type ReceiptExtraction, separateOriginalAmount, type TextSource } from "../../shared/receipts";
import type { DbOrTx } from "../db/client";
import { expenses, type ReceiptAnalysis, receiptAnalyses } from "../db/schema";
import { DATA_DIR } from "../lib/paths";
import { AbortedError } from "../lib/ocr/run";
import { analyzeReceipt, type AnalyzeOutput } from "./receipt-pipeline";
import { getLlamaLease, getLlamaServer } from "./receipt-llama";
import { getOcrSettings } from "./receipt-settings";
import { getSettings } from "./settings";
import { taxStatusAt } from "./tax-status";

// Queue of receipt analyses. Uploading never enqueues anything; the user queues runs explicitly and a single
// in-process worker handles them one at a time. Cancelling a queued run removes it from the queue; cancelling
// the running one aborts its subprocess / model request.

export type AnalysisDTO = Omit<ReceiptAnalysis, "status" | "textSource" | "result"> & {
  status: AnalysisStatus;
  textSource: TextSource | null;
  result: ReceiptExtraction | null;
  /** the expense's receipt changed since this analysis */
  stale: boolean;
};

const now = () => new Date().toISOString();

function toDTO(row: ReceiptAnalysis, currentPath: string | null): AnalysisDTO {
  const result = row.result as ReceiptExtraction | null;
  return {
    ...row,
    status: row.status as AnalysisStatus,
    textSource: row.textSource as TextSource | null,
    result: result ? { ...result, fields: separateOriginalAmount(result.fields) } : null,
    stale: row.attachmentPath !== currentPath,
  };
}

export interface EnqueueResult {
  queued: number[];
  skipped: { expenseId: number; reason: string }[];
}

/**
 * What an expense's analysis reads: the attached file, else the mail that is its receipt; null = no receipt. For queries
 * on `expenses`; names written out, because Drizzle leaves out the table in selects from a single one.
 */
const receiptPath = sql<string | null>`coalesce(expenses.attachment_path, (
  select m.stored_path from mail_links l join mails m on m.id = l.mail_id where l.expense_id = expenses.id order by m.id limit 1))`;

/** Queues one run per expense; skips expenses without receipt and ones already queued or running. */
export function enqueueAnalyses(db: DbOrTx, expenseIds: readonly number[]): EnqueueResult {
  const result: EnqueueResult = { queued: [], skipped: [] };
  db.transaction((tx) => {
    for (const expenseId of new Set(expenseIds)) {
      const expense = tx
        .select({ id: expenses.id, receiptPath })
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .get();
      if (!expense) {
        result.skipped.push({ expenseId, reason: "Ausgabe nicht gefunden" });
        continue;
      }
      if (!expense.receiptPath) {
        result.skipped.push({ expenseId, reason: "kein Beleg" });
        continue;
      }
      const active = tx
        .select({ id: receiptAnalyses.id })
        .from(receiptAnalyses)
        .where(and(eq(receiptAnalyses.expenseId, expenseId), inArray(receiptAnalyses.status, ["queued", "running"])))
        .get();
      if (active) {
        result.skipped.push({ expenseId, reason: "bereits in Warteschlange" });
        continue;
      }
      tx.insert(receiptAnalyses).values({ expenseId, status: "queued", attachmentPath: expense.receiptPath }).run();
      result.queued.push(expenseId);
    }
  });
  return result;
}

export function getAnalysis(db: DbOrTx, id: number): ReceiptAnalysis | undefined {
  return db.select().from(receiptAnalyses).where(eq(receiptAnalyses.id, id)).get();
}

/** Newest analysis of an expense (any status), or null. */
export function latestAnalysis(db: DbOrTx, expenseId: number): AnalysisDTO | null {
  const expense = db.select({ receiptPath }).from(expenses).where(eq(expenses.id, expenseId)).get();
  if (!expense) throw new HTTPException(404, { message: "Ausgabe nicht gefunden" });
  const row = db
    .select()
    .from(receiptAnalyses)
    .where(eq(receiptAnalyses.expenseId, expenseId))
    .orderBy(desc(receiptAnalyses.id))
    .limit(1)
    .get();
  return row ? toDTO(row, expense.receiptPath) : null;
}

export interface QueueOverview {
  /** latest analysis per expense */
  items: AnalysisQueueItem[];
  queued: number;
  running: number;
}

export function queueOverview(db: DbOrTx): QueueOverview {
  const rows = db
    .select({
      analysisId: receiptAnalyses.id,
      expenseId: receiptAnalyses.expenseId,
      status: receiptAnalyses.status,
      analysedPath: receiptAnalyses.attachmentPath,
      currentPath: receiptPath,
      appliedAt: receiptAnalyses.appliedAt,
      hasResult: sql<number>`${receiptAnalyses.result} is not null`,
      error: receiptAnalyses.error,
      createdAt: receiptAnalyses.createdAt,
      startedAt: receiptAnalyses.startedAt,
      finishedAt: receiptAnalyses.finishedAt,
    })
    .from(receiptAnalyses)
    .innerJoin(expenses, eq(expenses.id, receiptAnalyses.expenseId))
    .where(
      sql`${receiptAnalyses.id} = (select max(ra.id) from receipt_analyses ra where ra.expense_id = ${receiptAnalyses.expenseId})`,
    )
    .orderBy(asc(receiptAnalyses.id))
    .all();
  const items: AnalysisQueueItem[] = rows.map(({ analysedPath, currentPath, hasResult, ...r }) => ({
    ...r,
    status: r.status as AnalysisStatus,
    stale: analysedPath !== currentPath,
    hasResult: !!hasResult,
  }));
  return {
    items,
    queued: items.filter((i) => i.status === "queued").length,
    running: items.filter((i) => i.status === "running").length,
  };
}

export function countQueued(db: DbOrTx): number {
  return db.select({ n: sql<number>`count(*)` }).from(receiptAnalyses).where(eq(receiptAnalyses.status, "queued")).get()?.n ?? 0;
}

/** Marks a queued or running analysis as cancelled (the worker aborts a running one). */
export function cancelAnalysis(db: DbOrTx, id: number): ReceiptAnalysis {
  const row = getAnalysis(db, id);
  if (!row) throw new HTTPException(404, { message: "Analyse nicht gefunden" });
  if (row.status !== "queued" && row.status !== "running") return row;
  return db
    .update(receiptAnalyses)
    .set({ status: "cancelled", finishedAt: now(), error: "Abgebrochen" })
    .where(eq(receiptAnalyses.id, id))
    .returning()
    .get();
}

/**
 * Cancels the queued/running analyses of an expense (before its receipt is replaced/removed or it is deleted) and
 * aborts the one this process' worker is running. Returns the cancelled ids.
 */
export function cancelExpenseAnalyses(
  db: DbOrTx,
  expenseId: number,
  worker: Pick<ReceiptWorker, "cancel"> | undefined = (globalThis as { [WORKER_KEY]?: ReceiptWorker })[WORKER_KEY],
): number[] {
  const ids = db
    .update(receiptAnalyses)
    .set({ status: "cancelled", finishedAt: now(), error: "Abgebrochen" })
    .where(and(eq(receiptAnalyses.expenseId, expenseId), inArray(receiptAnalyses.status, ["queued", "running"])))
    .returning({ id: receiptAnalyses.id })
    .all()
    .map((r) => r.id);
  for (const id of ids) worker?.cancel(id);
  return ids;
}

/** Called after the user saved the expense with applied suggestions. */
export function markApplied(db: DbOrTx, id: number): ReceiptAnalysis {
  const row = getAnalysis(db, id);
  if (!row) throw new HTTPException(404, { message: "Analyse nicht gefunden" });
  return db.update(receiptAnalyses).set({ appliedAt: now() }).where(eq(receiptAnalyses.id, id)).returning().get();
}

/** A run is claimed at most this often; one interrupted again (e.g. it crashes the server) fails instead. */
export const MAX_ANALYSIS_ATTEMPTS = 2;
export const INTERRUPTED_ERROR = "Analyse wurde wiederholt durch einen Neustart unterbrochen – bitte erneut starten";

/**
 * Server start: runs interrupted by a restart go back to the queue, unless they were already claimed
 * MAX_ANALYSIS_ATTEMPTS times (then they fail, so a run that brings the server down doesn't loop forever).
 * Returns the number requeued.
 */
export function recoverStaleRuns(db: DbOrTx): number {
  return db.transaction((tx) => {
    tx.update(receiptAnalyses)
      .set({ status: "failed", error: INTERRUPTED_ERROR, finishedAt: now() })
      .where(and(eq(receiptAnalyses.status, "running"), gte(receiptAnalyses.attempts, MAX_ANALYSIS_ATTEMPTS)))
      .run();
    return tx
      .update(receiptAnalyses)
      .set({ status: "queued", startedAt: null })
      .where(eq(receiptAnalyses.status, "running"))
      .returning({ id: receiptAnalyses.id })
      .all().length;
  });
}

/** Oldest queued run → running (with the expense's current receipt). */
export function claimNext(db: DbOrTx): ReceiptAnalysis | undefined {
  return db.transaction((tx) => {
    const next = tx
      .select({ id: receiptAnalyses.id, current: receiptPath })
      .from(receiptAnalyses)
      .innerJoin(expenses, eq(expenses.id, receiptAnalyses.expenseId))
      .where(eq(receiptAnalyses.status, "queued"))
      .orderBy(asc(receiptAnalyses.id))
      .limit(1)
      .get();
    if (!next) return undefined;
    return tx
      .update(receiptAnalyses)
      .set({
        status: "running",
        startedAt: now(),
        attachmentPath: next.current,
        error: "",
        attempts: sql`${receiptAnalyses.attempts} + 1`,
      })
      .where(eq(receiptAnalyses.id, next.id))
      .returning()
      .get();
  });
}

/** Stores the outcome unless the run was cancelled (or deleted) meanwhile. */
export function finishRun(db: DbOrTx, id: number, out: AnalyzeOutput): boolean {
  const updated = db
    .update(receiptAnalyses)
    .set({
      status: out.status,
      textSource: out.textSource,
      text: out.text,
      result: out.result,
      model: out.model,
      error: out.error,
      finishedAt: now(),
    })
    .where(and(eq(receiptAnalyses.id, id), eq(receiptAnalyses.status, "running")))
    .returning({ id: receiptAnalyses.id })
    .all();
  return updated.length > 0;
}

export function failRun(db: DbOrTx, id: number, error: string): void {
  db.update(receiptAnalyses)
    .set({ status: "failed", error, finishedAt: now() })
    .where(and(eq(receiptAnalyses.id, id), eq(receiptAnalyses.status, "running")))
    .run();
}

// --- worker --------------------------------------------------------------------------------------------

export interface RunContext {
  signal: AbortSignal;
}

export type RunFn = (db: DbOrTx, row: ReceiptAnalysis, ctx: RunContext) => Promise<AnalyzeOutput>;

export class ReceiptWorker {
  private loop: Promise<void> | null = null;
  private current: { id: number; controller: AbortController } | null = null;

  constructor(
    private readonly db: DbOrTx,
    private readonly run: RunFn,
    /** after the queue ran empty (stops llama-server) */
    private readonly onBatchEnd?: () => Promise<void>,
  ) {}

  get busy(): boolean {
    return this.loop !== null;
  }

  /** Starts processing if idle. Never called on upload — only after an explicit enqueue. */
  kick(): void {
    this.loop ??= this.process().finally(() => {
      this.loop = null;
      // something was queued between the last claim and the loop ending
      if (countQueued(this.db) > 0) this.kick();
    });
  }

  /** Resolves once the queue is empty (tests). */
  async idle(): Promise<void> {
    while (this.loop) await this.loop;
  }

  cancel(id: number): void {
    if (this.current?.id === id) this.current.controller.abort();
  }

  private async process(): Promise<void> {
    for (;;) {
      const row = claimNext(this.db);
      if (!row) break;
      const controller = new AbortController();
      this.current = { id: row.id, controller };
      try {
        const out = await this.run(this.db, row, { signal: controller.signal });
        finishRun(this.db, row.id, out);
      } catch (err) {
        if (!(err instanceof AbortedError) && !controller.signal.aborted) {
          console.error(`receipt analysis ${row.id} failed`, err);
          failRun(this.db, row.id, (err as Error).message || "Analyse fehlgeschlagen");
        }
      } finally {
        this.current = null;
      }
    }
    if (this.onBatchEnd) await this.onBatchEnd().catch(() => {});
  }
}

/** The production run: current receipt file, OCR settings, own company data as context. */
export const runAnalysis: RunFn = async (db, row, { signal }) => {
  if (!row.attachmentPath) throw new Error("Kein Beleg vorhanden");
  const settings = getOcrSettings(db);
  const company = getSettings(db);
  // Kleinunternehmer at the expense's Belegdatum (a fresh draft: the upload day) – decides GWG/asset limits gross vs. net
  const issueDate = db.select({ issueDate: expenses.issueDate }).from(expenses).where(eq(expenses.id, row.expenseId)).get()?.issueDate;
  const { smallBusiness } = taxStatusAt(db, issueDate);
  return analyzeReceipt({
    file: join(DATA_DIR, row.attachmentPath),
    settings,
    context: { ownName: company.companyName, ownUid: company.uid, ownIban: company.iban, smallBusiness },
    signal,
    db,
    expenseId: row.expenseId,
  });
};

const WORKER_KEY = Symbol.for("nesev.receiptWorker");

/** Process-wide worker (kept across `bun --hot` reloads). */
export function getReceiptWorker(db: DbOrTx): ReceiptWorker {
  const g = globalThis as { [WORKER_KEY]?: ReceiptWorker };
  g[WORKER_KEY] ??= new ReceiptWorker(db, runAnalysis, async () => {
    // nesev's own llama-server: stop it now, or after 5 min idle (a new batch reuses it). While the assistant is
    // using it (or used it in the last minutes) it stays up; the idle stop still applies.
    const llama = getLlamaServer();
    const lease = getLlamaLease();
    if (!llama.activeKey() || lease.busy) return;
    if (getOcrSettings(db).unloadAfterBatch && !lease.recentlyUsed("chat")) await llama.stop();
    else llama.scheduleIdleStop();
  });
  return g[WORKER_KEY];
}

const INIT_KEY = Symbol.for("nesev.receiptWorkerInit");

/** Once per process: requeue runs interrupted by a restart and continue the user's queue. */
export function initReceiptQueue(db: DbOrTx): void {
  const g = globalThis as { [INIT_KEY]?: boolean };
  if (g[INIT_KEY]) return;
  g[INIT_KEY] = true;
  recoverStaleRuns(db);
  if (countQueued(db) > 0) getReceiptWorker(db).kick();
}

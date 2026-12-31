import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { copyFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { and, asc, desc, eq, gte, inArray, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { DOCUMENT_TYPE_LABELS } from "../../shared/documents";
import {
  compareTotals,
  type CreditTarget,
  IMPORT_MAX_BYTES,
  type ImportExtraction,
  type ImportListItem,
  type ImportNumberingYear,
  type ImportStatus,
} from "../../shared/document-import";
import { formatCents } from "../../shared/money";
import type { TextSource } from "../../shared/receipts";
import type { ImportCommit } from "../../shared/schemas/document-import";
import { missingSellerFields, sellerMissingMessage } from "../../shared/seller";
import { requiresClientUid, TAX_MODE_LABELS, type TaxMode } from "../../shared/tax";
import type { ClientSnapshot } from "../../shared/types";
import { calcTotals } from "../../shared/totals";
import type { DbOrTx } from "../db/client";
import { bankMatches, type Client, clients, type Document, type DocumentImport, documentImports, documentItems, documents, reminders } from "../db/schema";
import { DATA_DIR } from "../lib/paths";
import { AbortedError } from "../lib/ocr/run";
import { clientSnapshot, createClient, getClient } from "./clients";
import { analyzeImport, type ImportAnalyzeOutput } from "./document-import-pipeline";
import { creditedCentsByInvoice, lastPaymentDate } from "./bank";
import { changeStatus, settleInvoice } from "./documents";
import { getLlamaLease, getLlamaServer } from "./receipt-llama";
import { normalizeSupplierName, normalizeUid } from "./receipt-parse";
import { getReceiptWorker } from "./receipt-queue";
import { getOcrSettings } from "./receipt-settings";
import { getSettings, sellerSnapshot } from "./settings";
import { loadAssetSales } from "./asset-sales";
import { serviceDateOf } from "./tax";
import { guardFilings, openZmWarning } from "./tax-filings";
import { taxStatusAt } from "./tax-status";

// Import of earlier invoices from PDF (see src/shared/document-import.ts):
// - upload stages the PDF under <data dir>/imports/ (dedupe by sha256) and never analyses it;
// - the user queues analyses explicitly; one in-process worker runs them one at a time (like receipt-queue.ts);
// - the import creates a finalized invoice (source "import") in one transaction with the verbatim number, client and
//   seller snapshots and the original PDF moved to pdfs/ as its frozen PDF (never re-rendered, never nextNumber());
// - undo deletes the document and moves the PDF back to staging, only while nothing references the invoice.

export const IMPORTS_REL_DIR = "imports";

export type ImportRowDTO = Omit<DocumentImport, "status" | "textSource" | "result"> & {
  status: ImportStatus;
  textSource: TextSource | null;
  result: ImportExtraction | null;
};

export interface ClientMatch {
  id: number;
  number: number;
  name: string;
  uid: string;
  city: string;
  country: string;
  archived: boolean;
  by: "uid" | "name";
  /** 0..1 */
  score: number;
}

export type ImportDetail = ImportRowDTO & {
  clientMatches: ClientMatch[];
  documentNumber: string | null;
  /** the suggested number already belongs to a document (e.g. the same invoice uploaded twice) */
  numberConflict: string | null;
  /** a storno's invoice, found by the referenced number (null: not found / not imported yet) */
  referencedInvoice: CreditTarget | null;
};

const now = () => new Date().toISOString();
const notFound = () => new HTTPException(404, { message: "Import nicht gefunden" });
const conflict = (message: string) => new HTTPException(409, { message });
const unprocessable = (message: string) => new HTTPException(422, { message });

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const safeName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+/, "")
    .slice(-80);

function toDTO(row: DocumentImport): ImportRowDTO {
  return {
    ...row,
    status: row.status as ImportStatus,
    textSource: row.textSource as TextSource | null,
    result: (row.result as ImportExtraction | null) ?? null,
  };
}

function requireRow(db: DbOrTx, id: number): DocumentImport {
  const row = db.select().from(documentImports).where(eq(documentImports.id, id)).get();
  if (!row) throw notFound();
  return row;
}

// --- staging ---------------------------------------------------------------------------------------------

export type StageResult = { kind: "added"; item: ImportRowDTO } | { kind: "duplicate"; reason: string; item?: ImportRowDTO };

const isPdf = (bytes: Uint8Array) => new TextDecoder().decode(bytes.slice(0, 1024)).includes("%PDF-");

/**
 * Stages one invoice PDF (copy under imports/, status "new"). Never analyses it. Same file again: reported as a
 * duplicate while staged or imported; a dismissed one (or one whose imported document was deleted) comes back as new.
 */
export async function stageImportFile(db: DbOrTx, input: { name: string; bytes: Uint8Array }, opts: { dataDir?: string } = {}): Promise<StageResult> {
  const dataDir = opts.dataDir ?? DATA_DIR;
  if (!input.name.toLowerCase().endsWith(".pdf") && !isPdf(input.bytes)) throw new HTTPException(400, { message: `„${input.name}“: nur PDF-Dateien erlaubt` });
  if (input.bytes.byteLength === 0) throw new HTTPException(400, { message: `„${input.name}“ ist leer` });
  if (input.bytes.byteLength > IMPORT_MAX_BYTES) throw new HTTPException(400, { message: `„${input.name}“ ist zu groß (max. 20 MB)` });
  if (!isPdf(input.bytes)) throw new HTTPException(400, { message: `„${input.name}“ ist keine gültige PDF-Datei` });

  const hash = sha256(input.bytes);
  const existing = db.select().from(documentImports).where(eq(documentImports.sha256, hash)).get();
  const reusable = existing && (existing.status === "dismissed" || (existing.status === "imported" && existing.documentId == null));
  if (existing && !reusable) {
    if (existing.status === "imported") {
      const doc = db.select({ number: documents.number }).from(documents).where(eq(documents.id, existing.documentId!)).get();
      return { kind: "duplicate", item: toDTO(existing), reason: `bereits importiert als ${doc?.number ?? "Rechnung"}` };
    }
    return { kind: "duplicate", item: toDTO(existing), reason: "bereits hochgeladen" };
  }

  const stem = safeName(input.name.replace(/\.pdf$/i, "")) || "rechnung";
  const relPath = `${IMPORTS_REL_DIR}/${hash.slice(0, 12)}-${stem}.pdf`;
  mkdirSync(join(dataDir, IMPORTS_REL_DIR), { recursive: true });
  await Bun.write(join(dataDir, relPath), input.bytes);

  const values = {
    fileName: input.name.slice(0, 255),
    storedPath: relPath,
    sha256: hash,
    sizeBytes: input.bytes.byteLength,
    status: "new" as const,
    textSource: null,
    text: "",
    result: null,
    model: "",
    error: "",
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    documentId: null,
  };
  // the checks ran before the await: the unique sha256 decides a concurrent upload of the same file
  const item = existing
    ? db.update(documentImports).set(values).where(and(eq(documentImports.id, existing.id), eq(documentImports.status, existing.status))).returning().get()
    : db.insert(documentImports).values(values).onConflictDoNothing({ target: documentImports.sha256 }).returning().get();
  if (!item) {
    const winner = db.select().from(documentImports).where(eq(documentImports.sha256, hash)).get();
    if (winner?.storedPath !== relPath) await unlink(join(dataDir, relPath)).catch(() => {});
    return { kind: "duplicate", item: winner ? toDTO(winner) : undefined, reason: "bereits hochgeladen" };
  }
  return { kind: "added", item: toDTO(item) };
}

export async function stageUploadedFiles(
  db: DbOrTx,
  files: File[],
  opts: { dataDir?: string } = {},
): Promise<{ added: ImportRowDTO[]; duplicates: { name: string; reason: string }[] }> {
  const added: ImportRowDTO[] = [];
  const duplicates: { name: string; reason: string }[] = [];
  for (const file of files) {
    try {
      const r = await stageImportFile(db, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }, opts);
      if (r.kind === "added") added.push(r.item);
      else duplicates.push({ name: file.name, reason: r.reason });
    } catch (err) {
      // one bad file doesn't fail the others
      if (err instanceof HTTPException && err.status === 400) duplicates.push({ name: file.name, reason: err.message });
      else throw err;
    }
  }
  return { added, duplicates };
}

// --- reads -----------------------------------------------------------------------------------------------

export function listImports(db: DbOrTx, status: "open" | "all" = "open"): ImportListItem[] {
  const rows = db
    .select({ row: documentImports, documentNumber: documents.number })
    .from(documentImports)
    .leftJoin(documents, eq(documents.id, documentImports.documentId))
    .where(status === "open" ? notInArray(documentImports.status, ["imported", "dismissed"]) : undefined)
    .orderBy(asc(documentImports.id))
    .all();
  return rows.map(({ row, documentNumber }) => {
    const f = (row.result as ImportExtraction | null)?.fields;
    return {
      id: row.id,
      fileName: row.fileName,
      sizeBytes: row.sizeBytes,
      status: row.status as ImportStatus,
      error: row.error,
      attempts: row.attempts,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      documentId: row.documentId,
      number: f?.number?.value ?? null,
      clientName: f?.clientName?.value ?? null,
      issueDate: f?.issueDate?.value ?? null,
      grossCents: f?.totals?.value.grossCents ?? null,
      kind: f?.kind?.value ?? null,
      documentNumber: documentNumber ?? null,
    };
  });
}

const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/\b(gmbh|ag|og|kg|e\.?\s?u\.?|ltd|limited|inc|llc|se|co|gesmbh|und|&)\b/g, " ")
      .split(/[^a-z0-9äöüß]+/)
      .filter((t) => t.length >= 2),
  );

/** Existing clients for the PDF's client: same UID first, then name similarity (normalized equal, prefix, word overlap). */
export function matchClients(db: DbOrTx, name: string | undefined, uid: string | undefined, limit = 5): ClientMatch[] {
  const all = db.select().from(clients).all();
  const out = new Map<number, ClientMatch>();
  const add = (c: Client, by: ClientMatch["by"], score: number) => {
    const prev = out.get(c.id);
    if (prev && prev.score >= score) return;
    out.set(c.id, { id: c.id, number: c.number, name: c.name, uid: c.uid, city: c.city, country: c.country, archived: c.archivedAt != null, by, score });
  };
  const wantedUid = uid ? normalizeUid(uid) : "";
  if (wantedUid) for (const c of all) if (c.uid && normalizeUid(c.uid) === wantedUid) add(c, "uid", 1);
  if (name?.trim()) {
    const n = normalizeSupplierName(name);
    const t = tokens(name);
    for (const c of all) {
      const cn = normalizeSupplierName(c.name);
      if (!cn || !n) continue;
      if (cn === n) add(c, "name", 0.9);
      else if (Math.min(cn.length, n.length) >= 4 && (cn.startsWith(n) || n.startsWith(cn))) add(c, "name", 0.75);
      else {
        const ct = tokens(c.name);
        const common = [...t].filter((x) => ct.has(x)).length;
        const jaccard = common / (t.size + ct.size - common || 1);
        if (jaccard >= 0.5) add(c, "name", Math.round(jaccard * 0.7 * 100) / 100);
      }
    }
  }
  return [...out.values()].sort((a, b) => b.score - a.score || Number(a.archived) - Number(b.archived)).slice(0, limit);
}

export function getImport(db: DbOrTx, id: number): ImportDetail {
  const row = toDTO(requireRow(db, id));
  const f = row.result?.fields;
  const documentNumber = row.documentId
    ? (db.select({ number: documents.number }).from(documents).where(eq(documents.id, row.documentId)).get()?.number ?? null)
    : null;
  const suggested = row.status === "imported" ? null : f?.number?.value?.trim();
  const ref = f?.kind?.value === "credit_note" ? f.referencedNumber?.value?.trim() : undefined;
  return {
    ...row,
    clientMatches: matchClients(db, f?.clientName?.value, f?.clientUid?.value),
    documentNumber,
    numberConflict: suggested ? numberTaken(db, suggested) : null,
    referencedInvoice: ref ? (creditTargets(db, { number: ref })[0] ?? null) : null,
  };
}

/**
 * Finalized invoices (nesev's own and imported) a storno can be imported for, newest first, with what their credit
 * notes already cover. `number` narrows to one invoice.
 */
export function creditTargets(db: DbOrTx, filter: { number?: string } = {}): CreditTarget[] {
  const rows = db
    .select({
      id: documents.id,
      number: documents.number,
      issueDate: documents.issueDate,
      snapshot: documents.clientSnapshot,
      clientName: clients.name,
      taxMode: documents.taxMode,
      grossCents: documents.grossCents,
      source: documents.source,
    })
    .from(documents)
    .leftJoin(clients, eq(clients.id, documents.clientId))
    .where(
      and(
        eq(documents.type, "invoice"),
        ne(documents.status, "draft"),
        isNotNull(documents.number),
        filter.number ? eq(documents.number, filter.number) : undefined,
      ),
    )
    .orderBy(desc(documents.issueDate), desc(documents.id))
    .all();
  const credited = creditedCentsByInvoice(db, rows.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    number: r.number!,
    issueDate: r.issueDate,
    clientName: r.snapshot?.name ?? r.clientName ?? "",
    taxMode: r.taxMode,
    grossCents: r.grossCents,
    creditedCents: credited.get(r.id) ?? 0,
    source: r.source,
  }));
}

/**
 * Highest imported number per year of the issue date (natural order), for the numbering hint. Imported stornos
 * count too: the old tool may have numbered them in the invoice series (RE-8/2026 = storno of RE-7/2026).
 */
export function importNumbering(db: DbOrTx): ImportNumberingYear[] {
  const rows = db
    .select({ number: documents.number, issueDate: documents.issueDate, type: documents.type })
    .from(documents)
    .where(and(eq(documents.source, "import"), inArray(documents.type, ["invoice", "credit_note"]), isNotNull(documents.number)))
    .all();
  const byYear = new Map<number, { numbers: string[]; creditNotes: number }>();
  for (const r of rows) {
    const year = Number(r.issueDate.slice(0, 4));
    const y = byYear.get(year) ?? { numbers: [], creditNotes: 0 };
    y.numbers.push(r.number!);
    if (r.type === "credit_note") y.creditNotes++;
    byYear.set(year, y);
  }
  const collator = new Intl.Collator("de", { numeric: true });
  return [...byYear.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, y]) => ({ year, count: y.numbers.length, creditNotes: y.creditNotes, highest: [...y.numbers].sort(collator.compare).at(-1)! }));
}

// --- queue -----------------------------------------------------------------------------------------------

export interface ImportEnqueueResult {
  queued: number[];
  skipped: { id: number; reason: string }[];
}

/** Queues an analysis per staged item (new, analyzed or failed; a re-run replaces the previous result when it finishes). */
export function enqueueImports(db: DbOrTx, ids: readonly number[]): ImportEnqueueResult {
  const result: ImportEnqueueResult = { queued: [], skipped: [] };
  db.transaction((tx) => {
    for (const id of new Set(ids)) {
      const row = tx.select().from(documentImports).where(eq(documentImports.id, id)).get();
      if (!row) result.skipped.push({ id, reason: "nicht gefunden" });
      else if (row.status === "queued" || row.status === "running") result.skipped.push({ id, reason: "bereits in Warteschlange" });
      else if (row.status === "imported" || row.status === "dismissed" || !row.storedPath) result.skipped.push({ id, reason: "nicht mehr im Import" });
      else {
        tx.update(documentImports).set({ status: "queued", error: "", attempts: 0 }).where(eq(documentImports.id, id)).run();
        result.queued.push(id);
      }
    }
  });
  return result;
}

export function countQueuedImports(db: DbOrTx): number {
  return db.select({ n: sql<number>`count(*)` }).from(documentImports).where(eq(documentImports.status, "queued")).get()?.n ?? 0;
}

/** Back to the state before the run (analyzed if an earlier result exists, else new). */
export function cancelImport(db: DbOrTx, id: number, worker: Pick<ImportWorker, "cancel"> | undefined = currentWorker()): ImportRowDTO {
  const row = requireRow(db, id);
  if (row.status !== "queued" && row.status !== "running") return toDTO(row);
  const updated = db
    .update(documentImports)
    .set({ status: row.result ? "analyzed" : "new", error: "Abgebrochen", finishedAt: now() })
    .where(eq(documentImports.id, id))
    .returning()
    .get();
  worker?.cancel(id);
  return toDTO(updated);
}

export const MAX_IMPORT_ATTEMPTS = 2;
export const IMPORT_INTERRUPTED_ERROR = "Analyse wurde wiederholt durch einen Neustart unterbrochen – bitte erneut starten";

/** Server start: interrupted runs go back to the queue, or fail after MAX_IMPORT_ATTEMPTS claims. */
export function recoverStaleImports(db: DbOrTx): number {
  return db.transaction((tx) => {
    tx.update(documentImports)
      .set({ status: "failed", error: IMPORT_INTERRUPTED_ERROR, finishedAt: now() })
      .where(and(eq(documentImports.status, "running"), gte(documentImports.attempts, MAX_IMPORT_ATTEMPTS)))
      .run();
    return tx
      .update(documentImports)
      .set({ status: "queued", startedAt: null })
      .where(eq(documentImports.status, "running"))
      .returning({ id: documentImports.id })
      .all().length;
  });
}

export function claimNextImport(db: DbOrTx): DocumentImport | undefined {
  return db.transaction((tx) => {
    const next = tx
      .select({ id: documentImports.id })
      .from(documentImports)
      .where(eq(documentImports.status, "queued"))
      .orderBy(asc(documentImports.id))
      .limit(1)
      .get();
    if (!next) return undefined;
    return tx
      .update(documentImports)
      .set({ status: "running", startedAt: now(), finishedAt: null, error: "", attempts: sql`${documentImports.attempts} + 1` })
      .where(eq(documentImports.id, next.id))
      .returning()
      .get();
  });
}

/** Stores the outcome unless the run was cancelled or the item dismissed meanwhile. */
export function finishImportRun(db: DbOrTx, id: number, out: ImportAnalyzeOutput): boolean {
  return (
    db
      .update(documentImports)
      .set({ status: out.status, textSource: out.textSource, text: out.text, result: out.result, model: out.model, error: out.error, finishedAt: now() })
      .where(and(eq(documentImports.id, id), eq(documentImports.status, "running")))
      .returning({ id: documentImports.id })
      .all().length > 0
  );
}

export function failImportRun(db: DbOrTx, id: number, error: string): void {
  db.update(documentImports)
    .set({ status: "failed", error, finishedAt: now() })
    .where(and(eq(documentImports.id, id), eq(documentImports.status, "running")))
    .run();
}

export type ImportRunFn = (db: DbOrTx, row: DocumentImport, ctx: { signal: AbortSignal }) => Promise<ImportAnalyzeOutput>;

export class ImportWorker {
  private loop: Promise<void> | null = null;
  private current: { id: number; controller: AbortController } | null = null;

  constructor(
    private readonly db: DbOrTx,
    private readonly run: ImportRunFn,
    private readonly onBatchEnd?: () => Promise<void>,
  ) {}

  get busy(): boolean {
    return this.loop !== null;
  }

  /** Starts processing if idle. Only after an explicit enqueue (or the recovery at start). */
  kick(): void {
    this.loop ??= this.process().finally(() => {
      this.loop = null;
      if (countQueuedImports(this.db) > 0) this.kick();
    });
  }

  async idle(): Promise<void> {
    while (this.loop) await this.loop;
  }

  cancel(id: number): void {
    if (this.current?.id === id) this.current.controller.abort();
  }

  private async process(): Promise<void> {
    for (;;) {
      const row = claimNextImport(this.db);
      if (!row) break;
      const controller = new AbortController();
      this.current = { id: row.id, controller };
      try {
        const out = await this.run(this.db, row, { signal: controller.signal });
        finishImportRun(this.db, row.id, out);
      } catch (err) {
        if (!(err instanceof AbortedError) && !controller.signal.aborted) {
          console.error(`invoice import analysis ${row.id} failed`, err);
          failImportRun(this.db, row.id, (err as Error).message || "Analyse fehlgeschlagen");
        }
      } finally {
        this.current = null;
      }
    }
    if (this.onBatchEnd) await this.onBatchEnd().catch(() => {});
  }
}

/** Production run: the staged PDF, the receipt OCR settings (engine, model), own company data as context. */
export const runImportAnalysis: ImportRunFn = async (db, row, { signal }) => {
  if (!row.storedPath) throw new Error("Datei fehlt");
  const s = getSettings(db);
  return analyzeImport({
    file: join(DATA_DIR, row.storedPath),
    settings: getOcrSettings(db),
    context: { ownName: s.companyName || s.ownerName, ownUid: s.uid, ownIban: s.iban },
    smallBusinessAt: (date) => taxStatusAt(db, date).smallBusiness,
    signal,
  });
};

const WORKER_KEY = Symbol.for("nesev.documentImportWorker");

function currentWorker(): ImportWorker | undefined {
  return (globalThis as { [WORKER_KEY]?: ImportWorker })[WORKER_KEY];
}

/** Process-wide worker (kept across `bun --hot` reloads). */
export function getImportWorker(db: DbOrTx): ImportWorker {
  const g = globalThis as { [WORKER_KEY]?: ImportWorker };
  g[WORKER_KEY] ??= new ImportWorker(db, runImportAnalysis, async () => {
    // same policy as the receipt worker: stop nesev's llama-server after the batch (or after 5 min idle), unless
    // the assistant or the receipt worker is using it
    const llama = getLlamaServer();
    const lease = getLlamaLease();
    if (!llama.activeKey() || lease.busy || getReceiptWorker(db).busy) return;
    if (getOcrSettings(db).unloadAfterBatch && !lease.recentlyUsed("chat")) await llama.stop();
    else llama.scheduleIdleStop();
  });
  return g[WORKER_KEY];
}

const INIT_KEY = Symbol.for("nesev.documentImportInit");

/** Once per process (main.ts): requeue runs interrupted by a restart and continue the user's queue. */
export function initDocumentImportQueue(db: DbOrTx): void {
  const g = globalThis as { [INIT_KEY]?: boolean };
  if (g[INIT_KEY]) return;
  g[INIT_KEY] = true;
  recoverStaleImports(db);
  if (countQueuedImports(db) > 0) getImportWorker(db).kick();
}

// --- dismiss ---------------------------------------------------------------------------------------------

/** Verwerfen: the staged file is deleted; dropping the same PDF again brings it back. Running analyses are cancelled. */
export async function dismissImports(db: DbOrTx, ids: number[], dataDir = DATA_DIR): Promise<number> {
  let n = 0;
  for (const id of new Set(ids)) {
    const row = requireRow(db, id);
    if (row.status === "imported" || row.status === "dismissed") continue;
    if (row.status === "running") currentWorker()?.cancel(id);
    db.update(documentImports).set({ status: "dismissed", storedPath: null, finishedAt: now() }).where(eq(documentImports.id, id)).run();
    if (row.storedPath) await unlink(join(dataDir, row.storedPath)).catch(() => {});
    n++;
  }
  return n;
}

// --- import ----------------------------------------------------------------------------------------------

/** "pdfs/import-RE-1_2026.pdf" – never a subdirectory from a "/" in the number; unique on disk. */
export function importPdfPath(number: string, exists: (rel: string) => boolean): string {
  const stem = `import-${number.replace(/[^\w.-]+/g, "_").replace(/^[._]+/, "").slice(0, 80) || "rechnung"}`;
  for (let i = 1; ; i++) {
    const rel = `pdfs/${stem}${i === 1 ? "" : `-${i}`}.pdf`;
    if (!exists(rel)) return rel;
  }
}

/**
 * Copies the staged PDF to a new file under pdfs/ that this call creates itself (COPYFILE_EXCL; on EEXIST the next
 * suffix), so two concurrent imports whose numbers sanitize to the same name ("RE-1/2026", "RE-1_2026") can never
 * share – or later delete – each other's frozen PDF. Returns the path relative to the data dir.
 */
export async function reserveImportPdf(source: string, number: string, dataDir: string): Promise<string> {
  mkdirSync(join(dataDir, "pdfs"), { recursive: true });
  const taken = new Set<string>();
  for (;;) {
    const rel = importPdfPath(number, (r) => taken.has(r) || existsSync(join(dataDir, r)));
    try {
      await copyFile(source, join(dataDir, rel), fsConstants.COPYFILE_EXCL);
      return rel;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      taken.add(rel);
    }
  }
}

function numberTaken(db: DbOrTx, number: string): string | null {
  const doc = db.select({ id: documents.id, type: documents.type }).from(documents).where(eq(documents.number, number)).get();
  return doc ? `Die Nummer ${number} ist bereits vergeben (${DOCUMENT_TYPE_LABELS[doc.type]})` : null;
}

export interface ImportCommitResult {
  documentId: number;
  type: "invoice" | "credit_note";
  number: string;
  clientId: number;
  createdClient: boolean;
  /** hints about the imported document (German) */
  warnings: string[];
}

/**
 * The invoice a storno is imported for. Mirrors checkCreditNote in services/documents.ts (same German 422s): a
 * finalized invoice, the same tax mode, and all its finalized credit notes plus this one within its gross.
 */
function checkStornoParent(db: DbOrTx, parentId: number, taxMode: TaxMode, grossCents: number): Document {
  const parent = db.select().from(documents).where(eq(documents.id, parentId)).get();
  if (!parent || parent.type !== "invoice" || parent.status === "draft") {
    throw unprocessable("Die Gutschrift gehört zu keiner finalisierten Rechnung – zuerst die Rechnung importieren");
  }
  if (taxMode !== parent.taxMode) {
    throw unprocessable(
      `Die Gutschrift muss die Steuerart der Rechnung ${parent.number} übernehmen (${TAX_MODE_LABELS[parent.taxMode]} statt ${TAX_MODE_LABELS[taxMode]})`,
    );
  }
  const credited = creditedCentsByInvoice(db, [parent.id]).get(parent.id) ?? 0;
  if (credited + grossCents > parent.grossCents) {
    const left = Math.max(0, parent.grossCents - credited);
    throw unprocessable(
      `Gutschriften übersteigen die Rechnung ${parent.number}: ${formatCents(credited + grossCents)} gutgeschrieben, Rechnungsbetrag ${formatCents(parent.grossCents)} (noch offen für Gutschriften: ${formatCents(left)})`,
    );
  }
  return parent;
}

/**
 * Creates the finalized invoice from the reviewed values: client (new or existing), verbatim number (409 when taken),
 * snapshots, items + cached totals via calcTotals, status final or paid (marked by hand), source "import", the
 * original PDF as its frozen PDF. A gross that differs from the PDF's printed gross needs `confirmDifference`.
 * A storno (`type: "credit_note"`) becomes a finalized credit note of `parentId` with positive amounts, the invoice's
 * client snapshot and tax mode (checkStornoParent), and settles the invoice like a finalized credit note does.
 */
export async function commitImport(db: DbOrTx, id: number, input: ImportCommit, opts: { dataDir?: string } = {}): Promise<ImportCommitResult> {
  const dataDir = opts.dataDir ?? DATA_DIR;
  const row = requireRow(db, id);
  if (row.status === "queued" || row.status === "running") throw conflict("Die Analyse läuft noch – bitte warten oder abbrechen");
  if (row.status === "imported") throw conflict("Diese Rechnung wurde bereits importiert");
  if (row.status === "dismissed" || !row.storedPath) throw conflict("Diese Datei wurde verworfen");
  const staged = join(dataDir, row.storedPath);
  if (!existsSync(staged)) throw conflict("Die PDF-Datei fehlt im Import-Ordner – bitte erneut hochladen");

  const number = input.number.trim();
  const taken = numberTaken(db, number);
  if (taken) throw conflict(taken);
  const settings = getSettings(db);
  const missingSeller = missingSellerFields(settings);
  if (missingSeller.length > 0) throw unprocessable(sellerMissingMessage(missingSeller));
  const storno = input.type === "credit_note";
  // linked: a credit note of an invoice in nesev; standalone: the cancelled invoice isn't in nesev (e.g. last year's)
  const linked = storno && input.parentId != null;
  const refNumber = input.referencedNumber.trim();
  if (storno && !linked && refNumber && creditTargets(db, { number: refNumber }).length) {
    throw unprocessable(`Die Rechnung ${refNumber} ist in nesev – bitte das Storno mit ihr verknüpfen`);
  }
  if (storno && !linked && input.externalInvoicePaid == null) {
    throw unprocessable(`Bitte angeben, ob die Rechnung ${refNumber || "zum Storno"} bezahlt war`);
  }
  if (!linked && requiresClientUid(input.taxMode) && !input.client.uid.trim()) throw unprocessable("Reverse Charge erfordert die UID-Nummer des Kunden");
  if (!linked && input.clientId != null && !getClient(db, input.clientId)) throw unprocessable("Kunde nicht gefunden");
  if (input.dueDate && input.dueDate < input.issueDate) throw unprocessable("Fälligkeit liegt vor dem Rechnungsdatum");
  if (input.paidAt && input.paidAt < input.issueDate) throw unprocessable("Zahlungsdatum liegt vor dem Rechnungsdatum");

  const items = input.items.map(({ articleId: _articleId, ...i }) => i);
  const untitled = items.findIndex((i) => !i.title.trim());
  if (untitled >= 0) throw unprocessable(`Position ${untitled + 1}: Bezeichnung fehlt`);
  const totals = calcTotals(items, input.taxMode);
  if (linked) {
    const parent = checkStornoParent(db, input.parentId!, input.taxMode, totals.grossCents);
    if (parent.issueDate > input.issueDate) throw unprocessable(`Das Storno ist älter als die Rechnung ${parent.number} – Datum oder Rechnung prüfen`);
  }
  const printed = (row.result as ImportExtraction | null)?.fields.totals?.value;
  const cmp = compareTotals(items, input.taxMode, printed);
  if (cmp.grossDiffCents != null && cmp.grossDiffCents !== 0 && !input.confirmDifference) {
    throw unprocessable(
      `Der Gesamtbetrag weicht vom PDF ab: berechnet ${formatCents(totals.grossCents)}, laut PDF ${formatCents(printed!.grossCents!)} – Positionen prüfen oder die Abweichung bestätigen`,
    );
  }

  // copy first into a file only this commit owns (the staged file stays until the DB commit), then one transaction;
  // on failure exactly that file is removed again
  const pdfPath = await reserveImportPdf(staged, number, dataDir);
  let result: ImportCommitResult;
  try {
    result = guardFilings(db, (tx) => {
      const current = requireRow(tx, id);
      if (current.status !== row.status || current.storedPath !== row.storedPath) throw conflict("Der Import wurde zwischenzeitlich geändert – bitte neu laden");
      const again = numberTaken(tx, number);
      if (again) throw conflict(again);

      if (linked) return importCreditNote(tx, id, input, { number, totals, pdfPath, settings });

      let client: Client;
      let createdClient = false;
      if (input.clientId != null) client = getClient(tx, input.clientId)!;
      else {
        client = createClient(tx, { ...input.client, addressExtra: "", phone: "", paymentTermsDays: null, defaultTaxMode: null, eInvoiceFormat: null, eInvoiceBuyerReference: "", eInvoiceSupplierId: "", notes: `Angelegt beim Import ${storno ? "des Stornos" : "der Rechnung"} ${number}` });
        createdClient = true;
      }
      // the snapshot shows the client as on the PDF (the client may have moved since)
      const snapshot: ClientSnapshot = {
        clientId: client.id,
        number: client.number,
        type: input.client.type,
        name: input.client.name,
        contactPerson: input.client.contactPerson,
        street: input.client.street,
        addressExtra: "",
        zip: input.client.zip,
        city: input.client.city,
        country: input.client.country,
        uid: input.client.uid,
        email: input.client.email,
      };
      const doc = tx
        .insert(documents)
        .values({
          // an invoice, or a standalone storno (credit note without parent: its invoice isn't in nesev)
          type: input.type,
          status: "final",
          number,
          clientId: client.id,
          clientSnapshot: snapshot,
          sellerSnapshot: sellerSnapshot(settings),
          issueDate: input.issueDate,
          servicePeriodStart: input.servicePeriodStart,
          servicePeriodEnd: input.servicePeriodEnd,
          dueDate: input.dueDate,
          taxMode: input.taxMode,
          title: input.title || (storno ? (refNumber ? `Storno zu Rechnung ${refNumber}` : "Storno") : ""),
          introText: "",
          closingText: "",
          netCents: totals.netCents,
          taxCents: totals.taxCents,
          grossCents: totals.grossCents,
          finalizedAt: now(),
          pdfPath,
          source: "import",
          // standalone storno: whether the cancelled invoice (outside nesev) was paid decides its EAR/Ist effect
          externalInvoicePaid: storno ? input.externalInvoicePaid : null,
        })
        .returning({ id: documents.id })
        .get();
      tx.insert(documentItems)
        .values(items.map((item, position) => ({ ...item, articleId: null, documentId: doc.id, position })))
        .run();
      // the same as „Als bezahlt markieren“ (a payment marked by hand: EAR/Ist-UVA by this date, never moved by the bank matching)
      if (input.paidAt && !storno) changeStatus(tx, doc.id, { action: "paid", paidAt: input.paidAt });
      tx.update(documentImports)
        .set({ status: "imported", documentId: doc.id, storedPath: null, finishedAt: now() })
        .where(eq(documentImports.id, id))
        .run();
      return { documentId: doc.id, type: input.type, number, clientId: client.id, createdClient, warnings: importWarnings(tx, doc.id) };
    });
  } catch (err) {
    await unlink(join(dataDir, pdfPath)).catch(() => {});
    if (/UNIQUE constraint failed: documents\.number/.test(String(err))) throw conflict(`Die Nummer ${number} ist bereits vergeben`);
    throw err;
  }
  await unlink(staged).catch(() => {});
  return result;
}

/** The ZM hint the finalize dialog gives (finalizeWarnings): an imported document is final at once. */
function importWarnings(tx: DbOrTx, documentId: number): string[] {
  const doc = tx.select().from(documents).where(eq(documents.id, documentId)).get()!;
  if (doc.taxMode !== "EU_REVERSE_CHARGE") return [];
  const parent = doc.parentId == null ? null : tx.select().from(documents).where(eq(documents.id, doc.parentId)).get();
  const zm = openZmWarning(tx, serviceDateOf(doc, parent));
  return zm ? [`${zm} War der Beleg in der eingereichten ZM schon enthalten, ist nichts zu tun.`] : [];
}

/** The storno part of commitImport, inside its transaction. */
function importCreditNote(
  tx: DbOrTx,
  importId: number,
  input: ImportCommit,
  c: { number: string; totals: { netCents: number; taxCents: number; grossCents: number }; pdfPath: string; settings: ReturnType<typeof getSettings> },
): ImportCommitResult {
  const parent = checkStornoParent(tx, input.parentId!, input.taxMode, c.totals.grossCents);
  const client = getClient(tx, parent.clientId)!;
  const items = input.items.map(({ articleId: _articleId, ...i }) => i);
  const doc = tx
    .insert(documents)
    .values({
      type: "credit_note",
      status: "final",
      number: c.number,
      clientId: parent.clientId,
      // the invoice's client as frozen on the invoice
      clientSnapshot: parent.clientSnapshot ?? clientSnapshot(client),
      sellerSnapshot: sellerSnapshot(c.settings),
      issueDate: input.issueDate,
      servicePeriodStart: input.servicePeriodStart ?? parent.servicePeriodStart,
      servicePeriodEnd: input.servicePeriodEnd ?? parent.servicePeriodEnd,
      dueDate: input.dueDate,
      taxMode: parent.taxMode,
      title: input.title || `Storno zu Rechnung ${parent.number}`,
      introText: "",
      closingText: "",
      parentId: parent.id,
      buyerReference: parent.buyerReference,
      netCents: c.totals.netCents,
      taxCents: c.totals.taxCents,
      grossCents: c.totals.grossCents,
      finalizedAt: now(),
      pdfPath: c.pdfPath,
      source: "import",
    })
    .returning({ id: documents.id })
    .get();
  tx.insert(documentItems)
    .values(items.map((item, position) => ({ ...item, articleId: null, documentId: doc.id, position })))
    .run();
  // like finalizing a credit note: a fully credited invoice becomes paid (via credit, not cash)
  settleInvoice(tx, parent.id);
  tx.update(documentImports)
    .set({ status: "imported", documentId: doc.id, storedPath: null, finishedAt: now() })
    .where(eq(documentImports.id, importId))
    .run();
  return { documentId: doc.id, type: "credit_note", number: c.number, clientId: parent.clientId, createdClient: false, warnings: importWarnings(tx, doc.id) };
}

// --- undo ------------------------------------------------------------------------------------------------

/** Why an imported invoice can't be removed again (credit notes, reminders, bank allocations), or [] if it can. */
export function undoBlockers(db: DbOrTx, documentId: number): string[] {
  const reasons: string[] = [];
  const children = db.select({ number: documents.number, type: documents.type }).from(documents).where(eq(documents.parentId, documentId)).all();
  for (const c of children) reasons.push(`${DOCUMENT_TYPE_LABELS[c.type]} ${c.number ?? "(Entwurf)"}`);
  const rem = db.select({ number: reminders.number }).from(reminders).where(eq(reminders.invoiceId, documentId)).all();
  if (rem.length) reasons.push(rem.length === 1 ? `Mahnung ${rem[0]!.number ?? "(Entwurf)"}` : `${rem.length} Mahnungen`);
  const matches = db.select({ n: sql<number>`count(*)` }).from(bankMatches).where(eq(bankMatches.documentId, documentId)).get()?.n ?? 0;
  if (matches) reasons.push(matches === 1 ? "eine Bankzuordnung" : `${matches} Bankzuordnungen`);
  return reasons;
}

/**
 * What undoing the import breaks elsewhere (German): asset sales recorded with this invoice keep their proceeds, but lose
 * the VAT rate and payment date that came from it, so they count nowhere until completed (isDisposalIncomplete).
 */
export function undoWarnings(db: DbOrTx, documentId: number): string[] {
  return loadAssetSales(db)
    .filter((s) => s.documentId === documentId)
    .map(
      (s) =>
        `Mit dieser Rechnung ist der Verkauf der Anlage ${s.number} ${s.name} erfasst. Ohne sie zählt der Erlös von ${formatCents(s.proceedsCents)} nicht mehr, und UVA- und Jahresdateien sind gesperrt. Verknüpfe danach in der Anlage unter „Ausscheiden bearbeiten“ die neu importierte Rechnung, oder trag USt-Satz und Zahlungsdatum ein.`,
    );
}

/**
 * „Import rückgängig machen“: deletes the imported invoice (items cascade) and moves its PDF back to the import
 * staging, so it can be corrected and imported again (status analyzed/new). 409 while something references it.
 */
export async function undoImport(db: DbOrTx, documentId: number, opts: { dataDir?: string } = {}): Promise<{ importId: number | null; warnings: string[] }> {
  const dataDir = opts.dataDir ?? DATA_DIR;
  const doc = db.select().from(documents).where(eq(documents.id, documentId)).get();
  if (!doc) throw new HTTPException(404, { message: "Beleg nicht gefunden" });
  if (doc.source !== "import") throw conflict("Nur importierte Rechnungen können so entfernt werden");
  const blockers = undoBlockers(db, documentId);
  if (blockers.length) throw conflict(`Import kann nicht rückgängig gemacht werden, die Rechnung wird verwendet: ${blockers.join(", ")}`);
  const row = db.select().from(documentImports).where(eq(documentImports.documentId, documentId)).orderBy(desc(documentImports.id)).get();
  const warnings = undoWarnings(db, documentId);

  const from = doc.pdfPath ? join(dataDir, doc.pdfPath) : null;
  const back = row ? `${IMPORTS_REL_DIR}/${row.sha256.slice(0, 12)}-${safeName(row.fileName.replace(/\.pdf$/i, "")) || "rechnung"}.pdf` : null;
  let moved = false;
  if (from && back && existsSync(from)) {
    mkdirSync(join(dataDir, IMPORTS_REL_DIR), { recursive: true });
    await rename(from, join(dataDir, back));
    moved = true;
  }
  try {
    guardFilings(db, (tx) => {
      if (undoBlockers(tx, documentId).length) throw conflict("Die Rechnung wird inzwischen verwendet");
      // references without ON DELETE in older databases: none point at documents except the ones checked above
      tx.update(documentImports).set({ documentId: null }).where(eq(documentImports.documentId, documentId)).run();
      tx.delete(documents).where(eq(documents.id, documentId)).run();
      // an imported storno: its invoice is no longer (fully) credited. A paidAt that came from this credit note (or the
      // invoice's own last bank payment) counts as automatic, so settleInvoice reverts or moves it; a hand-marked one stays.
      if (doc.type === "credit_note" && doc.parentId != null) {
        const own = lastPaymentDate(tx, { documentId: doc.parentId });
        settleInvoice(tx, doc.parentId, new Set([doc.issueDate, ...(own ? [own] : [])]));
      }
      if (row) {
        tx.update(documentImports)
          .set({ status: row.result ? "analyzed" : "new", storedPath: moved ? back : null, documentId: null, error: "" })
          .where(eq(documentImports.id, row.id))
          .run();
        if (!moved) tx.update(documentImports).set({ status: "dismissed" }).where(eq(documentImports.id, row.id)).run();
      }
    });
  } catch (err) {
    if (moved) await rename(join(dataDir, back!), from!).catch(() => {});
    throw err;
  }
  // no staging row (shouldn't happen): the PDF just goes
  if (!row && from) await unlink(from).catch(() => {});
  return { importId: row?.id ?? null, warnings };
}

/** For a document view: an imported invoice whose import can be undone (and why not), and what that would break. */
export function importInfo(db: DbOrTx, documentId: number): { importId: number | null; fileName: string | null; blockers: string[]; warnings: string[] } {
  const row = db
    .select({ id: documentImports.id, fileName: documentImports.fileName })
    .from(documentImports)
    .where(eq(documentImports.documentId, documentId))
    .get();
  return { importId: row?.id ?? null, fileName: row?.fileName ?? null, blockers: undoBlockers(db, documentId), warnings: undoWarnings(db, documentId) };
}


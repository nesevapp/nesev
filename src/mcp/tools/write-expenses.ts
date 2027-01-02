import type { McpServer } from "@modelcontextprotocol/server";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { z } from "zod";
import { sniffReceiptType } from "../../server/lib/receipt-type";
import {
  defaultVatTreatment,
  EXPENSE_CATEGORY_KEYS,
  expenseTaxCents,
  getExpenseCategory,
  isSelfAssessed,
  netFromGross,
  RECEIPT_MAX_BYTES,
  RECEIPT_MIME_TYPES,
  VAT_TREATMENTS,
  type VatTreatment,
} from "../../shared/expenses";
import { ApiError, call, idParam } from "../api";
import { euroAmount, isoDate } from "../format";
import { CATEGORY_HINT, originalAmountInput, originalCurrencyInput, taxRateBp, taxRateInput } from "../inputs";
import { CREATES, defineTool, type ToolContext, ToolError } from "../tool";
import { expenseDetail, ExpenseDetail } from "./expenses";

// create_expense: an expense with lines, optionally its receipt file (uploaded through the same endpoint as the UI)
// and the link to a scheduled Fixkosten payment.

const MIME_BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(RECEIPT_MIME_TYPES).map(([mime, ext]) => [ext, mime]));

/**
 * Reads and checks a local receipt file like the UI does (PDF/JPG/PNG/WebP by content, ≤ 20 MB, not empty). Only
 * files inside the user's home folder (after resolving symlinks): the path comes from a model, so it must not reach
 * system files. Offered to stdio MCP clients only, never to the in-app assistant (see create_expense).
 */
export async function readReceiptFile(path: string, home = homedir()): Promise<File> {
  const full = path.startsWith("~/") ? join(home, path.slice(2)) : path;
  if (!isAbsolute(full)) throw new ToolError(`receiptPath muss ein absoluter Pfad sein: ${path}`);
  const info = await stat(full).catch(() => null);
  if (!info?.isFile()) throw new ToolError(`Belegdatei nicht gefunden: ${full}`);
  const [real, realHome] = await Promise.all([realpath(full), realpath(home).catch(() => home)]);
  if (!real.startsWith(realHome.endsWith(sep) ? realHome : realHome + sep)) {
    throw new ToolError(`Nur Belegdateien im Benutzerordner (${realHome}) sind erlaubt: ${full}`);
  }
  if (info.size === 0) throw new ToolError("Belegdatei ist leer");
  if (info.size > RECEIPT_MAX_BYTES) throw new ToolError("Belegdatei ist zu groß (max. 20 MB)");
  const extRaw = full.toLowerCase().split(".").pop() ?? "";
  const ext = extRaw === "jpeg" ? "jpg" : extRaw;
  if (!MIME_BY_EXT[ext]) throw new ToolError("Nur PDF, JPG, PNG oder WebP erlaubt");
  const bytes = new Uint8Array(await Bun.file(real).arrayBuffer());
  const actual = sniffReceiptType(bytes);
  if (actual !== ext) throw new ToolError(`Der Inhalt von ${basename(full)} ist kein gültiges ${ext.toUpperCase()}`);
  return new File([bytes], basename(full), { type: MIME_BY_EXT[ext] });
}

/**
 * Net and VAT of a line entered as net or gross. For self-assessed treatments (reverse charge, ig. Erwerb) the
 * gross is the amount payable, which equals the net; the VAT comes on top (see src/shared/expenses.ts).
 */
export function lineAmounts(net: number | undefined, gross: number | undefined, rateBp: number, treatment: VatTreatment) {
  if (gross === undefined || isSelfAssessed(treatment)) {
    const netCents = gross ?? net!;
    return { netCents, taxCents: expenseTaxCents(netCents, rateBp) };
  }
  return netFromGross(gross, rateBp);
}

export function registerExpenseWriteTools(server: McpServer, ctx: ToolContext) {
  // receiptPath (a local file read) only for stdio MCP clients: the in-app assistant's arguments come from a small
  // model that reads untrusted text (receipts, e-mails), so it gets no file access; z.object drops the key there
  const input = z.object({
    supplierName: z.string().trim().min(1).max(200),
    supplierCountry: z.string().trim().length(2).default("AT").describe("ISO alpha-2"),
    supplierUid: z.string().trim().max(30).optional(),
    supplierInvoiceNumber: z.string().trim().max(100).optional(),
    issueDate: isoDate.describe("invoice date"),
    dueDate: isoDate.optional(),
    paidAt: isoDate.optional().describe("date fully paid; omit if still open"),
    vatTreatment: z.enum(VAT_TREATMENTS).optional().describe("default from country/UID"),
    description: z.string().trim().max(500).optional().describe("short, e.g. 'Internet Oktober'"),
    notes: z.string().max(5000).optional(),
    originalCurrency: originalCurrencyInput.optional(),
    originalAmount: originalAmountInput.optional(),
    lines: z
      .array(
        z.object({
          category: z.enum(EXPENSE_CATEGORY_KEYS).describe(`EAR category key. ${CATEGORY_HINT}`),
          description: z.string().trim().max(500).optional(),
          net: euroAmount.optional().describe("net amount in euros (give net or gross; neither if only originalAmount is known)"),
          gross: euroAmount.optional().describe("gross amount in euros incl. VAT (give net or gross)"),
          taxRate: taxRateInput.default(20),
          tax: euroAmount.optional().describe("VAT in euros as printed on the receipt; default computed"),
          deductiblePercent: z.number().min(0).max(100).optional().describe("deductible share of the VAT; default: category default (100, cars 0)"),
          businessPercent: z
            .number()
            .min(0)
            .max(100)
            .default(100)
            .describe("betrieblicher Anteil in % for mixed-use costs (Privatanteil = 100 − it, e.g. 50 for Internet half private; for anlagen it is the share of the asset's AfA, carried into the asset)"),
        }),
      )
      .min(1)
      .max(200),
    receiptPath: z.string().trim().max(1000).optional().describe("absolute local file path of the receipt"),
    fixedCostId: z.number().int().positive().optional().describe("Fixkosten entry to link"),
    fixedCostSlot: isoDate.optional().describe("scheduled payment date of that Fixkosten entry"),
  });

  defineTool(
    server,
    "create_expense",
    {
      title: "Ausgabe erfassen",
      group: "expenses",
      description:
        "Record an expense (Eingangsrechnung / Beleg). Lines carry the EAR category, net amount OR gross amount in euros, " +
        "VAT rate (20/13/10/0 %; for reverse charge / ig. Erwerb the Austrian rate that is self-assessed, and gross = " +
        "net = amount payable) and the " +
        "deductible share in % (default by category: 100, cars 0) and the business share in % (businessPercent, default 100; the private " +
        "part is no Betriebsausgabe and its VAT isn't deductible). VAT treatment defaults from supplier country and UID like in the UI " +
        "(AT → domestic, EU with UID → reverse_charge, non-EU → reverse_charge). paidAt marks it paid. Receipt in a foreign currency: originalCurrency + originalAmount, never as euros; leave net/gross out while the euro amount is unknown. Optional: " +
        (ctx.inServer ? "" : "receiptPath = absolute path of a local PDF/JPG/PNG/WebP (≤ 20 MB, inside the user's home folder) that is attached as the receipt; ") +
        "fixedCostId + fixedCostSlot link it to a scheduled Fixkosten payment (see list_fixed_costs). Receipt analysis " +
        "(OCR) is never started automatically; use queue_receipt_analysis for that.",
      input: ctx.inServer ? (input.omit({ receiptPath: true }) as unknown as typeof input) : input,
      output: ExpenseDetail,
      annotations: CREATES,
    },
    async ({ lines, receiptPath, fixedCostId, fixedCostSlot, originalAmount: originalCents, ...fields }) => {
      if (!!fixedCostId !== !!fixedCostSlot) throw new ToolError("fixedCostId und fixedCostSlot nur gemeinsam angeben");
      // validate everything before anything is created
      if (receiptPath && ctx.inServer) throw new ToolError("Belege bitte in der App an die Ausgabe hängen (der Assistent liest keine lokalen Dateien)");
      const file = receiptPath ? await readReceiptFile(receiptPath) : null;
      if (fixedCostId) await call(ctx.api.recurringExpenses[":id"].$get({ param: idParam(fixedCostId) }));
      const vatTreatment = fields.vatTreatment ?? defaultVatTreatment(fields.supplierCountry, fields.supplierUid);
      const apiLines = lines.map((l, i) => {
        const where = `Zeile ${i + 1}`;
        if ((l.net === undefined) === (l.gross === undefined) && !(originalCents && l.net === undefined)) throw new ToolError(`${where}: net oder gross angeben (genau eines)`);
        const rate = vatTreatment === "none" ? 0 : taxRateBp(l.taxRate, where);
        const { netCents, taxCents: computed } = lineAmounts(l.net, l.gross ?? (l.net === undefined ? 0 : undefined), rate, vatTreatment);
        const taxCents = l.tax ?? computed;
        return {
          category: l.category,
          description: l.description ?? "",
          netCents,
          taxRateBp: rate,
          taxCents,
          deductibleBp: l.deductiblePercent !== undefined ? Math.round(l.deductiblePercent * 100) : getExpenseCategory(l.category)!.defaultDeductibleBp,
          businessShareBp: Math.round(l.businessPercent * 100),
        };
      });

      const e = await call(ctx.api.expenses.index.$post({ json: { ...fields, originalCents, vatTreatment, lines: apiLines } }));
      const label = `Ausgabe ${e.number ?? "(Entwurf)"} (expense id ${e.id})`;
      const notes: string[] = [];
      try {
        if (file) await call(ctx.api.expenses[":id"].attachment.$post({ param: idParam(e.id), form: { file } }));
        if (fixedCostId && fixedCostSlot) {
          await call(ctx.api.recurringExpenses.links.$post({ json: { recurringExpenseId: fixedCostId, expenseId: e.id, scheduledDate: fixedCostSlot } }));
        }
      } catch (err) {
        if (err instanceof ApiError) throw new ApiError(err.status, `${label} wurde angelegt, aber: ${err.message}`);
        throw err;
      }
      if (file) notes.push(`Beleg ${file.name} angehängt.`);
      const detail = await expenseDetail(ctx, e.id);
      return { text: [`${label} angelegt.`, ...notes, detail.text].join("\n"), data: detail.data };
    },
  );
}

import { DetailedError, hc, parseResponse } from "hono/client";
import type articlesApp from "@server/routes/articles";
import type bankApp from "@server/routes/bank";
import type clientsApp from "@server/routes/clients";
import type dashboardApp from "@server/routes/dashboard";
import type documentsApp from "@server/routes/documents";
import type einvoiceApp from "@server/routes/einvoice";
import type expensesApp from "@server/routes/expenses";
import type exportApp from "@server/routes/export";
import type forecastApp from "@server/routes/forecast";
import type receiptsApp from "@server/routes/receipts";
import type mailInboxApp from "@server/routes/mail-inbox";
import type mailsApp from "@server/routes/mails";
import type receiptInboxApp from "@server/routes/receipt-inbox";
import type documentImportsApp from "@server/routes/document-imports";
import type recurringApp from "@server/routes/recurring";
import type remindersApp from "@server/routes/reminders";
import type settingsApp from "@server/routes/settings";
import type setupApp from "@server/routes/setup";
import type taxApp from "@server/routes/tax";
import type taxFilingsApp from "@server/routes/tax-filings";
import type taxYearsApp from "@server/routes/tax-years";
import type e1App from "@server/routes/e1";
import type u1App from "@server/routes/u1";
import type taxStatusApp from "@server/routes/tax-status";
import type templatesApp from "@server/routes/templates";
import type unitsApp from "@server/routes/units";
import type updateApp from "@server/routes/update";
import type recurringExpensesApp from "@server/routes/recurring-expenses";
import type assetsApp from "@server/routes/assets";
import type searchApp from "@server/routes/search";
import type chatApp from "@server/routes/chat";
import type transcribeApp from "@server/routes/transcribe";

/**
 * One typed hc client per route module, each typed against that module only (not the merged AppType),
 * so the editor's TS server only has to instantiate the routes a resource file actually uses.
 * Only resource modules in src/web/sdk/ use these; features call the functions/hooks exported there.
 *
 * A module's root route ("/") is `.index` on its client: `clients.index.$get()` requests `/api/clients`.
 */
const base = `${window.location.origin}/api`;

export const articles = hc<typeof articlesApp>(`${base}/articles`);
export const bank = hc<typeof bankApp>(`${base}/bank`);
export const clients = hc<typeof clientsApp>(`${base}/clients`);
export const dashboard = hc<typeof dashboardApp>(`${base}/dashboard`);
export const documents = hc<typeof documentsApp>(`${base}/documents`);
export const documentImports = hc<typeof documentImportsApp>(`${base}/document-imports`);
export const einvoice = hc<typeof einvoiceApp>(`${base}/einvoice`);
export const expenses = hc<typeof expensesApp>(`${base}/expenses`);
export const exports = hc<typeof exportApp>(`${base}/export`);
export const forecast = hc<typeof forecastApp>(`${base}/forecast`);
export const receipts = hc<typeof receiptsApp>(`${base}/receipts`);
export const mailInbox = hc<typeof mailInboxApp>(`${base}/mail-inbox`);
export const mails = hc<typeof mailsApp>(`${base}/mails`);
export const receiptInbox = hc<typeof receiptInboxApp>(`${base}/receipt-inbox`);
export const recurring = hc<typeof recurringApp>(`${base}/recurring`);
export const reminders = hc<typeof remindersApp>(`${base}/reminders`);
export const settings = hc<typeof settingsApp>(`${base}/settings`);
export const setup = hc<typeof setupApp>(`${base}/setup`);
export const tax = hc<typeof taxApp>(`${base}/tax`);
export const taxFilings = hc<typeof taxFilingsApp>(`${base}/tax-filings`);
export const taxYears = hc<typeof taxYearsApp>(`${base}/tax-years`);
export const u1 = hc<typeof u1App>(`${base}/tax-years`);
export const e1 = hc<typeof e1App>(`${base}/tax-years`);
export const taxStatus = hc<typeof taxStatusApp>(`${base}/tax-status`);
export const templates = hc<typeof templatesApp>(`${base}/templates`);
export const recurringExpenses = hc<typeof recurringExpensesApp>(`${base}/recurring-expenses`);
export const assets = hc<typeof assetsApp>(`${base}/assets`);
export const search = hc<typeof searchApp>(`${base}/search`);
export const chat = hc<typeof chatApp>(`${base}/chat`);
export const transcribe = hc<typeof transcribeApp>(`${base}/transcribe`);
export const units = hc<typeof unitsApp>(`${base}/units`);
export const update = hc<typeof updateApp>(`${base}/update`);

/** parseResponse() returns the typed JSON body and throws DetailedError on non-2xx. */
export { parseResponse };

/** Route param for `/:id` routes. */
export const idParam = (id: number) => ({ id: String(id) });

/** 409: refused because of the current state (locked period, figures changed since, …). */
export const isConflict = (err: unknown): boolean => err instanceof DetailedError && err.statusCode === 409;

/** Human-readable message from an API error (server sends { error: string }). */
export function apiErrorMessage(err: unknown): string {
  if (err instanceof DetailedError) {
    const detail = err.detail as { data?: { error?: unknown } } | undefined;
    if (typeof detail?.data?.error === "string") return detail.data.error;
    return `Fehler ${err.statusCode ?? ""}`.trim();
  }
  if (err instanceof Error) return err.message;
  return "Unbekannter Fehler";
}

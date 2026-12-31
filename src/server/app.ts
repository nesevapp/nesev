import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import articles from "./routes/articles";
import bank from "./routes/bank";
import clients from "./routes/clients";
import dashboard from "./routes/dashboard";
import documents from "./routes/documents";
import documentImports from "./routes/document-imports";
import einvoice from "./routes/einvoice";
import expenses from "./routes/expenses";
import exportRoutes from "./routes/export";
import files from "./routes/files";
import forecast from "./routes/forecast";
import recurring from "./routes/recurring";
import reminders from "./routes/reminders";
import settings from "./routes/settings";
import setup from "./routes/setup";
import pdf from "./routes/pdf";
import mailInbox from "./routes/mail-inbox";
import mails from "./routes/mails";
import receipts from "./routes/receipts";
import receiptInbox from "./routes/receipt-inbox";
import recurringExpenses from "./routes/recurring-expenses";
import assets from "./routes/assets";
import search from "./routes/search";
import chat from "./routes/chat";
import transcribe from "./routes/transcribe";
import tax from "./routes/tax";
import taxFilings from "./routes/tax-filings";
import taxStatus from "./routes/tax-status";
import taxYears from "./routes/tax-years";
import e1 from "./routes/e1";
import u1 from "./routes/u1";
import templates from "./routes/templates";
import units from "./routes/units";
import update from "./routes/update";
import { originGuard } from "./lib/origin-guard";
import { securityHeaders } from "./lib/security-headers";

const base = new Hono();

base.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: "Interner Serverfehler" }, 500);
});

// DNS rebinding / cross-site guard for everything served (API, files, PDFs, SPA in production): loopback Host only
// (plus NESEV_ALLOWED_HOSTS), and no foreign Origin on writes. See lib/origin-guard.ts.
base.use("*", originGuard());
// nosniff, no referrer, same-origin framing; a CSP for HTML documents (the SPA in production). See lib/security-headers.ts.
base.use("*", securityHeaders());

// Mount points. Feature agents implement the route files; this list should not need changes.
export const app = base
  .route("/api/settings", settings)
  .route("/api/setup", setup)
  .route("/api/clients", clients)
  .route("/api/documents", documents)
  .route("/api/document-imports", documentImports)
  .route("/api/templates", templates)
  .route("/api/pdf", pdf)
  .route("/api/einvoice", einvoice)
  .route("/api/files", files)
  .route("/api/dashboard", dashboard)
  .route("/api/export", exportRoutes)
  .route("/api/articles", articles)
  .route("/api/reminders", reminders)
  .route("/api/recurring", recurring)
  .route("/api/forecast", forecast)
  .route("/api/expenses", expenses)
  .route("/api/bank", bank)
  .route("/api/tax", tax)
  .route("/api/tax-filings", taxFilings)
  .route("/api/tax-years", taxYears)
  .route("/api/tax-years", u1)
  .route("/api/tax-years", e1)
  .route("/api/tax-status", taxStatus)
  .route("/api/units", units)
  .route("/api/receipts", receipts)
  .route("/api/receipt-inbox", receiptInbox)
  .route("/api/mail-inbox", mailInbox)
  .route("/api/mails", mails)
  .route("/api/recurring-expenses", recurringExpenses)
  .route("/api/assets", assets)
  .route("/api/search", search)
  .route("/api/chat", chat)
  .route("/api/transcribe", transcribe)
  .route("/api/update", update);

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

export type AppType = typeof app;

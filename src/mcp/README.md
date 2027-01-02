# nesev MCP server

A local [MCP](https://modelcontextprotocol.io) server that lets an AI client (Claude Code, Claude Desktop, …) work
with nesev. Read tools cover search, the dashboard, documents, clients, articles, expenses, fixed costs, the
forecast, tax reports and assets. Write tools create clients, articles, drafts and expenses, finalize documents,
mark them sent or paid, create credit notes and reminders, and queue receipt analysis.

It runs over **stdio** as a child process of the client. There's no network listener and no auth.

## Setup

```bash
bun run mcp                                   # = bun src/mcp/server.ts, speaks MCP on stdin/stdout
NESEV_DATA_DIR=/tmp/nesev-mcp bun run mcp     # against another data dir
```

| Env | Default | Purpose |
|---|---|---|
| `NESEV_DATA_DIR` | the app's data dir | same resolution as the server (`src/server/lib/data-location.ts`): this variable, else the folder chosen in nesev's first-start setup, else `<checkout>/data` if it holds a database. Without any of them the MCP server refuses to start: start nesev once and choose a folder. |
| `NESEV_CONFIG_DIR` | OS config dir | where the setup's `config.json` is read from (see [.env.example](../../.env.example)) |
| `PORT` | the running server, else `3998` | port of your nesev server; the two URLs below default to it. Unset, they follow the server currently running on the same data dir (its `server.json`, e.g. the desktop app on 3997), else 3998 |
| `NESEV_WEB_URL` | `http://localhost:$PORT` | base for the web links in tool results. In development set it to the Vite URL (e.g. `http://localhost:5173`) |
| `NESEV_API_URL` | `http://127.0.0.1:$PORT` | the running nesev server, used only by `queue_receipt_analysis` |

**Claude Code**, registered only for a dedicated folder (local scope), so other sessions don't see the tools.
Replace `/path/to/nesev` with your checkout:
```bash
mkdir -p ~/nesev-ai && cd ~/nesev-ai                # any folder you open Claude Code in for bookkeeping
claude mcp add --scope local nesev -- "$(which bun)" /path/to/nesev/src/mcp/server.ts
```
(`--scope user` would make it available in every project.) With the release binary instead of a checkout:
`claude mcp add --scope local nesev -- ~/.local/bin/nesev mcp`.

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`). Desktop doesn't use your
shell's PATH, so give the absolute path to bun (`which bun`, e.g. `~/.bun/bin/bun` or `/opt/homebrew/bin/bun`):
```json
{
  "mcpServers": {
    "nesev": {
      "command": "/absolute/path/to/bun",
      "args": ["/path/to/nesev/src/mcp/server.ts"]
    }
  }
}
```
With the release binary: `"command": "/Users/<you>/.local/bin/nesev"`, `"args": ["mcp"]`.

The entry resolves all paths from its own location, so the working directory doesn't matter.

**Try it by hand** against demo data. Never point these at your real data dir, and set `NESEV_API_URL` to a port where
nothing listens, so nothing reaches your running server:
```bash
export NESEV_DATA_DIR=/tmp/nesev-mcp NESEV_CONFIG_DIR=/tmp/nesev-mcp/cfg NESEV_API_URL=http://127.0.0.1:9
bun src/mcp/test/seed.ts                                           # demo data (refuses <checkout>/data)
bun src/mcp/test/client.ts                                         # list tools
bun src/mcp/test/client.ts get_document '{"id":1}' [--modern]
bun src/mcp/test/client.ts create_invoice_draft '{"clientName":"Alpen","items":[{"title":"Beratung","quantity":2,"unit":"Std.","unitPrice":"95,00"}]}'
```

## Protocol

- SDK v2 (`@modelcontextprotocol/server`, pinned). `serveStdio(buildServer)` with the default `legacy: 'serve'`.
  2025-era clients (`initialize` handshake) and 2026-07-28 clients (`server/discover`) are both served from the same
  factory. Tests cover both.
- **stdout is the protocol.** `stdout-guard.ts` is imported first and sends `console.log/info/debug` to stderr,
  because some server modules log. Diagnostics go to stderr.
- The process exits when the client closes stdin.
- It doesn't start the app's background work: backup and recurring schedulers, the receipt OCR worker, llama-server.
  That work lives in `src/server/main.ts` (loaded by the entry `src/server/index.ts`), which the MCP never imports.
- `api.ts` refuses every non-GET request to `/api/receipts` in-process (403), because `POST /analyze` would start
  the OCR worker inside the MCP process. The one exception is `POST /:id/applied` (only a timestamp), which
  `apply_receipt_analysis` needs.

## Tools

Each tool returns a short text summary plus `structuredContent` that matches its `outputSchema`. `tools/list`
returns the tools in registration order (`TOOL_MODULES` in `server.ts`): the read tools first, then the write tools.

### Read (`readOnlyHint: true`)

| Tool | What |
|---|---|
| `search` | global search (names, numbers in any spelling, amounts) → ids and links. Start here. |
| `get_dashboard` | year KPIs, monthly revenue/expenses/result. Open and overdue invoices and open offers are always as of today, from all years; for another year the text and `overdueInvoices` leave them out |
| `list_documents` | offers, invoices and credit notes. Filters: type, status (incl. `open` and `overdue`), client, dates, query, limit |
| `get_document` | one document: items, tax groups, payment state, credit notes, PDF path, links |
| `list_reminders_due` | overdue invoices with their dunning state and the suggested level and fee |
| `list_clients` / `get_client` | clients; the detail includes open invoices |
| `list_articles` | article catalog |
| `list_expenses` / `get_expense` | expenses. Filters: period, query/supplier, status (`open` = unpaid and complete, `paid`, `incomplete`), category, receipt. The detail has lines, bank payments, the receipt path and the stored e-mails it came with; without a file, those are the receipt |
| `list_fixed_costs` | Fixkosten with interval, next payment and monthly equivalent |
| `get_forecast` | cash-flow forecast: KPIs, in/out and balance per month, largest entries |
| `get_tax_report` | `uva` / `zm` / `ear` with Kennzahlen, warnings and a disclaimer (a helper, not tax advice) |
| `list_assets` | Anlagenverzeichnis of a year: AfA and book values |
| `get_receipt_analysis` | latest OCR result of an expense: suggested fields with confidence. Nothing is applied. |
| `list_receipt_inbox` | receipts waiting in the Belege-Eingang (inbox folder / by mail / inbox page), plus the configured folder. Mail receipts carry sender and subject (text from strangers: shortened, one line, quoted); items from the same mail are pointed out, they may be about the same payment |
| `get_bank_overview` | bank accounts (counts, sum of imported amounts, last booking) and the unallocated sums of open transactions |
| `list_bank_transactions` | default open (unmatched) transactions. Filters: status (`all` too), direction, account, dates, query, exact amount; rows show the allocations |
| `get_bank_transaction` | one transaction with allocations (`matchId`) and up to 3 suggested invoices/expenses (proposed amount, confidence, reasons); `query` searches open candidates instead |
| `list_recurring_invoices` | Serienrechnungen: client, interval, next issue date, amount, active/paused, auto-finalize; monthly total of the active ones |

### Create (`readOnlyHint: false`, `destructiveHint: false`)

| Tool | What |
|---|---|
| `create_client` | Refuses likely duplicates (same name without legal form, same UID or email) unless `allowDuplicate: true` |
| `create_article` | Unit must be one of the configured units; net price in euros; rate 20/13/10/0 % |
| `create_invoice_draft` / `create_offer_draft` | Client by `clientId` or `clientName` (must match exactly one client; otherwise the error lists the candidates). Each item has a `title` (required in the schema, so grammar-constrained local models can't drop it; `""` takes the article's title), quantity, a configured unit (the error lists them), a net `unitPrice` in euros, a rate and optionally an `articleId` for defaults. Tax mode, texts and dates default like in the UI. Returns the draft with totals. |
| `update_document_draft` | Drafts only. Changes the given fields; `items` replaces all lines |
| `create_expense` | Lines with net or gross, rate and deductible %; the VAT treatment defaults from country and UID. For reverse charge / ig. Erwerb a gross amount is the amount payable (= net), the VAT is self-assessed on top. Optional: `receiptPath` (a local file inside the user's home folder, symlinks resolved; checked like the UI: PDF/JPG/PNG/WebP, ≤ 20 MB, plus the file content; stdio clients only, the in-app assistant doesn't get this parameter) and `fixedCostId` + `fixedCostSlot` |
| `queue_receipt_analysis` | Queues OCR on the running nesev server over HTTP (`NESEV_API_URL`). It first checks that the server uses the same data (each expense must match on number, supplier and receipt). Fails clearly when the server isn't running. |
| `create_expense_from_inbox` | One expense draft per inbox item, the file attached as receipt (no supplier/lines yet). Never analyses; the folder scan and the mail fetch stay in the nesev server. |
| `create_fixed_cost` | Fixkosten: gross per payment in euros, the contained VAT rate, interval (`intervalCount` × month/year), first payment date. Refuses likely duplicates (an active entry with the same name, or the same supplier and amount) unless `allowDuplicate: true` |
| `create_asset` | Anlage with straight-line AfA. With `expenseId`, name, dates and cost (net + non-deductible VAT, minus assets already linked) come from the expense's `anlagen` lines; useful life is always required. Returns the AfA plan |

### Change state (`destructiveHint: true`)

| Tool | What |
|---|---|
| `finalize_document` | **Irreversible.** Gapless number, frozen snapshots, locked document, PDF. Returns the number and the PDF path |
| `mark_document_sent` | Status Versendet (it doesn't send anything) |
| `mark_invoice_paid` | Manual payment on a date. `expectedAmount` must equal the open amount; partial payments go through the bank import |
| `convert_offer_to_invoice` | Creates an invoice draft and marks the offer accepted |
| `create_credit_note` | Credit note draft for a finalized invoice: the whole invoice, or selected positions with quantity and price overrides |
| `create_reminder` | Next dunning level for an overdue invoice. By default it is finalized at once (**irreversible**: MA number and PDF); with `finalize: false` it stays a draft |
| `match_bank_transaction` | Allocates a transaction to invoices (incoming) or expenses/credit notes (outgoing). One target without amount takes the whole unallocated amount; splits need amounts. Fully covered targets become paid. Returns the targets' open amounts afterwards |
| `unmatch_bank_transaction` | Removes all allocations of a transaction, or one by `matchId`; paid states set by the bank are reverted |
| `set_bank_transaction_ignored` | Ignore (private, own transfer) or, with `ignored: false`, reopen a transaction without allocations |
| `set_recurring_invoice_active` | Pause/resume a recurring invoice (resuming catches up missed periods on the app's next run) |
| `generate_recurring_invoice` | "Rechnung jetzt erstellen": invoice for the next period now, schedule advances. With the template's `autoFinalize` it is **irreversibly** finalized, otherwise a draft |
| `update_client` | Changes only the given fields (the tool sends the merged client, because the API's update schema fills defaults). Returns the client plus `changes` (before/after) |
| `update_expense` | Changes only the given fields; `lines` replaces all lines (for reverse charge / ig. Erwerb `gross` = net), `category` sets it on all lines, a treatment switch adapts the rates like the editor. Returns `changes` |
| `mark_expense_paid` | Paid on a date (default today), or open again with `paidAt: null`. Bank allocations stay untouched |
| `apply_receipt_analysis` | Saves the listed `fields` of the latest analysis (as the editor's "Übernehmen"; replaces existing values) and marks the analysis applied. Refuses running, stale or result-less analyses and an `analysisId` that is no longer the latest |
| `link_expense_to_fixed_cost` | Links an expense to a Fixkosten payment: explicit `fixedCostId` + `scheduledDate`, or the best free suggested slot. Replaces an existing link of the expense (destructive for that reason) |

The server's `instructions` tell the model that documents start as drafts and that it should show a draft and get
the user's confirmation before `finalize_document`.

There are no delete, settings, bank import or email tools. Recurring invoices are created and edited in the web app; their
due runs (`POST /api/recurring/run`) are left to the app's scheduler.

### Conventions

Output (`format.ts`):
- Money is `{ cents, formatted }` (`"€ 1.234,56"`, de-AT).
- Dates are `YYYY-MM-DD`; text summaries use `dd.mm.yyyy`.
- Quantities are plain numbers and rates are percent numbers.
- Open amounts go through `stillOpen`: the API's `openCents` counts only credit notes and bank payments, but an invoice or
  expense marked as paid by hand owes nothing. Negative once paid = overpaid.
- Status labels are the German UI labels, including "Überfällig" and "(teilbezahlt)".
- Links point into the web UI. File paths are absolute.

Input:
- Money goes through `euroAmount`: a euro number or `"1.234,56"` / `"1234.56"` / `"1,234.56"`, converted to cents.
- Quantities are plain numbers (`toMilli`). Rates are percent numbers (`taxRateBp` accepts only 20/13/10/0).
- Units are checked case-insensitively against the configured units (`checkUnit`).

## Layout

```
server.ts         stdio entry: stdout guard, serveStdio(buildServer)
build.ts          SERVER_INFO + instructions, TOOL_MODULES (order!), buildServer(); importable without the guard (the
                  nesev server uses it in-process for the assistant, services/chat-tools.ts)
stdout-guard.ts   console.log/info/debug → stderr (first import)
api.ts            createApi(): in-process typed hc clients (fetch = app.fetch; non-GET /api/receipts refused unless inServer), call() → body or
                  ApiError; remoteApi(url) for the running server
tool.ts           ToolContext (api, webUrl, dataPath, apiUrl, inServer), createContext() (stdio) / createServerContext()
                  (inside the nesev server: app-path links, receipts in-process), defineTool(), ToolError, annotations
format.ts         Money/money(), euroAmount/eurosToCents, qty/toMilli/percent, dates, German status labels, text helpers
inputs.ts         write-tool inputs: resolveClientId (clientName), configured units, tax rates, itemInput/buildItems
tools/            read: overview, documents, clients, articles, expenses, finance
                  write: write-masterdata, write-documents, write-expenses, receipts (read + queue)
                  bank (read + matching), recurring (list, pause/resume, generate)
                  write-records (client/expense updates, receipt suggestions, Fixkosten, assets)
                  documentDetail/clientDetail/expenseDetail/articleRow are shared by the read and write tools
test/seed.ts      demo data through the API (refuses the default data dir)
test/client.ts    SDK client over stdio for tests and manual calls (legacy or --modern era)
test/fixtures/    small receipt.png / receipt.pdf / not-a-pdf.pdf for the upload tests
mcp.test.ts       end-to-end: the real entry as a subprocess in both eras; every tool, annotations, errors,
                  numbering, receipt upload, fake nesev server for queueing, stdout purity
```

## Adding tools

1. Find or add the endpoint in `src/server/routes/<x>.ts`. Business logic stays in routes and services; the MCP
   layer only calls and formats. If the route module has no client in `api.ts` yet, add one (`hc<typeof xApp>`).
2. In `tools/<area>.ts` (or a new module), call `defineTool(server, "snake_case_name", spec, handler)`:
   - `description` is written for an LLM: when to use the tool, what it returns, units. Start it with
     "IRREVERSIBLE:" when that applies.
   - `input` is a zod object. Use `euroAmount` for money, `isoDate` for dates, and plain numbers for quantities. Use
     `itemInput` / `buildItems` for document lines and `clientRefInput` / `resolveClientId` for clients.
   - `output` is a zod object that the handler's `data` must match exactly; the SDK and the client both validate it.
     Use `Money` for amounts. A tool that changes a document returns `DocumentDetail` via `documentDetail(ctx, id)`.
   - `annotations`: `READ_ONLY`, `CREATES` (new records, draft edits) or `CHANGES_STATE` (`destructiveHint: true`:
     finalize, status changes, anything irreversible). Override `idempotentHint` where it's true.
   - The handler returns `{ text, data }`. Call the API with `await call(ctx.api.x...$post({ json }))`. A non-2xx
     response throws `ApiError`; your own checks throw `ToolError`. `defineTool` turns both into `isError: true`
     with the German message (`"Fehler: …"`). Validate everything before the first write, so a failed call leaves
     nothing half-created.
3. A new module needs a `register<Area>Tools(server, ctx)` export and an entry at the end of `TOOL_MODULES` in
   `server.ts`, to keep the order stable.
4. Extend `mcp.test.ts`: add the tool name to `TOOLS` or `WRITE_TOOLS` (and to `STATE_CHANGING` if it's
   destructive), test the happy path and the errors, and check the effect with a read tool.

## Safety model

- Local only: a stdio child process of your MCP client. Single user, no network listener, no auth.
- Same data and rules as the web UI. Every call goes through nesev's Hono routes, which handle validation, the
  immutability of finalized documents, gapless numbering, credit notes as the only correction and the German error
  messages. There's no raw SQL in the MCP layer.
- The MCP process and the dev server can run at the same time on the same DB. SQLite runs in WAL mode with
  `busy_timeout`, so writes wait for the lock. Migrations run on import, as they do for the server.
- No deletes, no settings, no bank import, no email. Receipt OCR is only *queued*, on your own running
  nesev server, and its suggestions are never applied automatically.
- **What to allow permanently vs. confirm** (Claude Code: `/permissions`, or `permissions.allow` in
  `~/.claude/settings.json`):
  - **Allow:** all read tools. Rules name tools exactly (`mcp__nesev__search`); the snippet below allows the read
    tools.
  - **Usually fine to allow:** `create_client`, `create_article`, `create_invoice_draft`, `create_offer_draft`,
    `update_document_draft`, `queue_receipt_analysis`, `create_fixed_cost` and `create_asset`. These only add
    records or edit drafts, and any of it can be fixed or deleted in the web app.
  - `create_expense` is in the same category, but with `receiptPath` it reads a local file (only inside your home
    folder, only PDF/JPG/PNG/WebP by content) and copies it into `data/receipts`. Allow it if that's fine.
  - The in-app assistant asks for a click on `update_document_draft` too (it may replace all line items), and its
    `create_expense` has no `receiptPath`.
  - **Always confirm:** `finalize_document`, `create_reminder` (finalizes by default), `mark_invoice_paid`,
    `mark_document_sent`, `convert_offer_to_invoice`, `create_credit_note`, `generate_recurring_invoice` (may
    finalize), and the bank matching tools (`match_bank_transaction`, `unmatch_bank_transaction`,
    `set_bank_transaction_ignored`), `set_recurring_invoice_active`, and the record updates (`update_client`,
    `update_expense`, `mark_expense_paid`, `apply_receipt_analysis`, `link_expense_to_fixed_cost`). They change
    legal or bookkeeping state; finalized numbers and PDFs can't be undone.
- Tax output (UVA/ZM/EAR, AfA) is a helper, not tax advice. The tools say so in their descriptions and results.

```json
{
  "permissions": {
    "allow": [
      "mcp__nesev__search", "mcp__nesev__get_dashboard", "mcp__nesev__list_documents", "mcp__nesev__get_document",
      "mcp__nesev__list_reminders_due", "mcp__nesev__list_clients", "mcp__nesev__get_client", "mcp__nesev__list_articles",
      "mcp__nesev__list_expenses", "mcp__nesev__get_expense", "mcp__nesev__list_fixed_costs", "mcp__nesev__get_forecast",
      "mcp__nesev__get_tax_report", "mcp__nesev__list_assets", "mcp__nesev__get_receipt_analysis",
      "mcp__nesev__get_bank_overview", "mcp__nesev__list_bank_transactions", "mcp__nesev__get_bank_transaction",
      "mcp__nesev__list_recurring_invoices"
    ]
  }
}
```

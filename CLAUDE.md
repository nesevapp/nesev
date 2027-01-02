# nesev

A lightweight local invoicing and bookkeeping app for Austrian sole traders. Single user, no auth, no cloud: it runs on localhost and all data lives in one data dir (see "Data dir" below).

This file guides AI coding agents and contributors. Put machine-specific notes (your ports, your own instance, where your real data lives) in a gitignored `CLAUDE.local.md` next to it; Claude Code loads it automatically.

- **docs/architecture.md** (+ `docs/assistant.md`) – how each feature works. **ROADMAP.md** – what's next. **docs/tax-notes.md** – open tax questions. **CHANGELOG.md** – user-visible changes. When a feature lands or a decision changes, update the matching file(s).
- **CONVENTIONS.md** – detailed code reference: layout, API/route patterns, forms, units. Read it before writing code.

## Commands
```bash
bun run dev               # API on PORT (default 3998, bun --hot) + Vite (5173, or the next free port) proxying /api
bun run typecheck         # tsc over everything – must be clean
bun test                  # all *.test.ts (in-memory DBs via createTestDb)
bun run build && bun start  # production: Hono serves SPA + API on PORT (default 3998)
bun run db:generate       # after editing src/server/db/schema.ts → new migration file (commit it)
NESEV_DATA_DIR=/tmp/nesev-mcp NESEV_CONFIG_DIR=/tmp/nesev-mcp/cfg NESEV_API_URL=http://127.0.0.1:9 bun run mcp   # MCP server (stdio), see src/mcp/README.md
bun run eval:chat         # assistant eval with the real local model on demo data (own temp dir + port), see src/server/eval/README.md
bun run desktop:build     # macOS desktop app (Tauri, needs Rust): binary + .app + .dmg, see desktop/README.md
```
## Data dir
Resolved once per process (`src/server/lib/data-location.ts`): `NESEV_DATA_DIR` > `dataDir` in the per-user config file (macOS `~/Library/Application Support/nesev/config.json`, Linux `$XDG_CONFIG_HOME/nesev/config.json`, Windows `%APPDATA%\nesev\config.json`; `NESEV_CONFIG_DIR` overrides the folder) > `<checkout>/data` if it already holds `nesev.db` (older installs; skipped when `NESEV_CONFIG_DIR` is set). With none of these the server starts in setup mode and the web app asks for a folder.

**From a checkout without these env vars you get your own real data** (your configured data dir or `<checkout>/data`). Never use it for experiments, and don't touch an instance someone is actually using (see `CLAUDE.local.md` for the local setup, if any). Isolated runs always set both dirs, a dead `NESEV_API_URL` and a free port:
```bash
export NESEV_DATA_DIR=/tmp/nesev-x NESEV_CONFIG_DIR=/tmp/nesev-x/cfg NESEV_API_URL=http://127.0.0.1:9 PORT=39xx
bun run dev:api                         # plus, for the UI: bunx vite --port 51xx --strictPort (same PORT in its env)
```
To try the first-start setup, set only `NESEV_CONFIG_DIR` (empty) and pick a temp folder in the UI. **Stop only processes you started, by PID.** Never `pkill`/`kill` by name, pattern or port range: that can take down a server that isn't yours.

## Stack
Bun · Hono (typed RPC via `hc`, `AppType`) · SQLite (`bun:sqlite`) + Drizzle · React + Vite + Tailwind v4 + shadcn/ui · TanStack Router (code-based) / Query / Table v9 · react-hook-form + zod 4 · pdfme 6 (PDF render + designer) · fflate (zip).

## Layout (short)
- `src/shared/` – logic used by server and web: money, `calcTotals`, tax modes, schemas, expenses/bank/tax-report definitions. No server- or DOM-only imports.
- `src/server/routes/<x>.ts` → mounted at `/api/<x>` in `app.ts`; `services/<x>.ts` hold DB logic plus tests; `lib/` holds numbering, paths, pdf, bank parsers and OCR.
- `src/web/sdk/` – the only API access: typed per-module hc clients, per-resource functions/types/queries/hooks, query keys (`keys.ts`) and cross-resource invalidation (`invalidate.ts`). Features call the API only through `@/sdk`; add new endpoints there.
- `src/web/features/<x>/` – `routes.tsx`, pages, components. Routes are registered in `src/web/app/router.tsx`, nav in `app-shell.tsx`.
- `desktop/` – Tauri shell for the macOS app: runs the release binary as sidecar (`nesev desktop`, protocol in docs/architecture.md#desktop-app-macos).
- `src/mcp/` – stdio MCP server: calls the Hono app in-process via typed `hc` clients (`api.ts`), tools in `tools/<area>.ts` via `defineTool()` (README has the convention).
- `src/server/index.ts` – entry: resolves the data dir (or serves the first-start setup, `server/setup.ts`), then dynamically imports `src/server/main.ts` (opens the DB, starts the background work).
- Data dir: `nesev.db`, `assets/`, `pdfs/` (frozen PDFs), `receipts/` (`inbox/` = waiting in the Belege-Eingang, `mails/` = mail copies), `imports/` (staged invoice-import PDFs), `backups/`, `bin/` (compiled helpers), `server.json` (the running server, see the instance lock below). A checkout's `data/` is gitignored.

## Invariants – don't break these
- Money is integer **cents**, quantity is **milli-units** (1000 = 1), rates are **basis points** (2000 = 20 %). Dates are `YYYY-MM-DD` strings. Format and parse only via `src/shared/money.ts`.
- Expense amounts are always euros. A receipt in a foreign currency keeps its amount in `originalCurrency`/`originalCents`; never convert it or show it as euros (`src/shared/currency.ts`).
- Totals come only from `calcTotals(items, taxMode)` (shared by UI, API and PDF). Documents cache net/tax/gross whenever items change.
- Finalized documents are immutable: gapless number from `nextNumber()` inside the finalize transaction (format per Nummernkreis, `src/shared/numbering.ts`; never parse numbers assuming `RE-YYYY-NNNN`), client/seller snapshots, frozen PDF in `<data dir>/pdfs`. Corrections go through credit notes only. Imported invoices (`documents.source = "import"`) keep their verbatim number and original PDF and are never rendered.
- Credit notes store **positive** amounts. Every revenue figure has to subtract them.
- An invoice's open amount = gross − finalized credit notes − bank allocations (`services/bank.ts` helpers). Use those helpers; don't recompute it ad hoc.
- Kleinunternehmer and Soll/Ist are dated (`tax_status_periods`, `src/shared/tax-status.ts`): figures take them from `loadTaxStatus(db)` per document/expense date, never from `settings.smallBusiness`/`vatBasis` (that is only today's status). Past periods must not change when a new status is added.
- Expenses: `grossCents` = amount payable to the supplier (equals net for reverse charge / ig. Erwerb). Self-assessed tax is owed and deductible (see `src/shared/expenses.ts` header).
- Privatanteil: expense lines and fixed assets carry `businessShareBp`; Vorsteuer, Betriebsausgabe and the private part come only from `splitExpenseLine(s)` (`src/shared/expenses.ts`) and `businessShareOf` (`src/shared/assets.ts`). `grossCents` stays the full amount payable.
- Expense lines with category `anlagen` are capitalized, never expensed (EAR, dashboard): the AfA comes from `fixed_assets` via `src/shared/assets.ts` / `services/assets.ts`. Their input VAT stays deductible in the UVA at once.
- Cropping a photo receipt keeps the original in `expenses.attachmentOriginalPath` (`attachmentPath` = crop); re-crops start from the original, and every replace/remove/delete cleans up both files.
- Receipt OCR never runs on upload (nor on Belege-Eingang pickup). Analysis is queued only on explicit user action. It's fully local (PDF text, Apple Vision, a llama-server that nesev starts itself), and results never overwrite saved data automatically.
- The mailbox (receipts by mail, `services/mail-inbox.ts`) is only read: `EXAMINE` and `BODY.PEEK`, no flag, move or delete. What happened to a mail is recorded only in `mail_inbox_messages`.
- The IMAP password lives only in the system's password store (`lib/secret-store.ts`): never in the DB, backups, logs, error messages or API answers. Mail subjects, senders and file names don't belong in logs either.
- Mails are fetched only in the server process (`startMailInbox` in `main.ts`), never in the MCP process.
- A mail copy (`mails`, `receipts/mails/`) stays while an inbox receipt, an expense or an open review refers to it (`mail_links`), and only `services/mails.ts` writes or deletes copies.
- Filed tax periods are locked by effect (`tax_filings`): every write that can change UVA/ZM/EAR figures runs in `guardFilings()` (`services/tax-filings.ts`), and every mutating route is classified in `tax-filings-coverage.test.ts`. Filings are only added or reopened, never edited or deleted.
- UI language is German. Tax output (UVA/ZM/EAR and the annual U1/E1/E1a) is a helper, not tax advice.

## Gotchas
- **`bun --hot` can keep stale modules** (seen with `src/shared/*` and service files imported by other services): errors like "X is not defined" for an existing export, or old behaviour after an edit. Restart `bun run dev` before debugging further.
- **Importing `src/server/app.ts` must stay side-effect free** (the MCP server imports it in a second process). Startup work (schedulers, receipt-queue recovery, llama-server orphan reaping) belongs in `src/server/main.ts`; `index.ts` only resolves the data dir / setup and imports it. SQLite runs with WAL + `busy_timeout` so both processes can write.
- **Migrations apply on server start only.** After a new migration, restart `bun run dev`; `--hot` doesn't re-run them.
- **drizzle-kit drops `ON DELETE …` when it `ALTER TABLE … ADD` a column with a FK.** Prefer new tables for new relations, or fix the generated SQL by hand. Databases migrated before migration 0001 was fixed by hand may have two such columns (`document_items.article_id`, `documents.recurring_invoice_id`) without SET NULL; services null them explicitly before deleting.
- bun:sqlite transactions are synchronous: no `await` inside `db.transaction`.
- Hono route handlers must be chained on one `new Hono()` or the RPC types are lost.
- Never type an `hc` client against the merged `AppType` in web code (the editor's TS server degrades to `never`); `sdk/client.ts` types each client against its route module. If the editor still shows `never` errors, trust `bun run typecheck`.
- The Apple Vision helper for receipt OCR is compiled on first use into `<data dir>/bin/`.
- Receipt OCR uses only llama.cpp: nesev spawns `llama-server` as its own child (handle on `globalThis`, pid file `<data dir>/llama-server.pid`). In tests use fake `ManagerDeps`, never the real binary. When testing for real, check `pgrep -P <your API pid> llama-server` and kill only that child; stopping your API process (SIGTERM) stops it too. Note: the server inherits nesev's env. An empty model path auto-picks from the GGUFs on disk (Qwen3.5-4B preferred).
- **MCP server: stdout is the JSON-RPC channel.** Anything printed to stdout breaks the client; `src/mcp/stdout-guard.ts` (first import of `src/mcp/server.ts`) routes `console.log/info/debug` to stderr. Don't write to `process.stdout` in server code, and keep the guard the first import.
- **MCP `queue_receipt_analysis` talks to `NESEV_API_URL` (default `http://127.0.0.1:$PORT`, PORT defaulting to 3998, i.e. a nesev instance running on that port, possibly one with real data).** In experiments always set `NESEV_API_URL=http://127.0.0.1:9` (or a fake server) next to `NESEV_DATA_DIR` / `NESEV_CONFIG_DIR`. Receipt analysis must never run in the MCP process; `src/mcp/api.ts` refuses non-GET `/api/receipts` in-process.
- **One llama-server, two users:** receipt OCR and the assistant share it through `getLlamaLease()` (`lib/llama/lease.ts`). Never call `getLlamaServer().ensure()` directly for a request: take the lease (`run(owner, config, fn)`), or the other user may restart the server mid-request. Reasoning is per request (`chat_template_kwargs.enable_thinking`); keep `--reasoning off` in `buildLlamaArgs`.
- **Assistant tool routing:** the in-app assistant offers only some tools per request (`GROUP_ROUTES` in `services/chat-tools.ts`). A new MCP tool needs a `group` in `defineTool`, a card builder in `chat-cards.ts` if it returns a list/figures, and new German keywords in `GROUP_ROUTES` if its group's words don't cover it. Otherwise the 4B never sees it. Assistant-only tools (open/download in the UI) live in `chat-ui-tools.ts`, not in src/mcp.
- **`src/mcp/build.ts` is the importable MCP server** (no stdout guard; `server.ts` is the stdio entry that installs the guard). The assistant loads it lazily (`services/chat-tools.ts`), because src/mcp imports the app. Tests must not import src/mcp or `src/server/db` in-process (that opens the real data dir); spawn a subprocess with `NESEV_DATA_DIR` like `chat.test.ts` / `mcp.test.ts`.
- **One server per data dir** (`lib/instance.ts`, `<data dir>/server.json`): a second `bun run dev`/`bun start`/`nesev start` on the same folder refuses to start. Give each experiment its own `NESEV_DATA_DIR`.
- **Desktop app:** never start a built `nesev.app` from Finder/`open` for experiments (no env vars → it uses the per-user config file and the setup offers the default data folder); start it with the isolated env vars via `open -n --env NESEV_DATA_DIR=… --env NESEV_CONFIG_DIR=… --env NESEV_API_URL=http://127.0.0.1:9 …/nesev.app` (a terminal launch of `Contents/MacOS/nesev-desktop` inherits the terminal's privacy permissions, e.g. no Downloads access, so downloads fail). Its server uses port 3997. WKWebView never shows `window.confirm`/`alert`/`prompt` (confirm returns false): use the app's own dialogs (`UnsavedChangesGuard`, AlertDialog).
- **postal-mime is pinned on purpose:** `lib/mail-attachments.ts` overrides internals missing in its types (`finalize`, `collectNode`, the node tree). When updating it, read that file's `ParserInternals` against the new version and run `mail-attachments.test.ts`.
- SSE responses need keepalive pings: Bun.serve closes connections idle for 10 s.
- `src/server/lib/bank-parsers/fixtures/**` are byte-exact (CRLF, Windows-1252) via `.gitattributes`.

## Working style for this repo
- Bigger features have been built by parallel agents. The lead first lands the schema, migrations, route mounts, nav entries and placeholder pages in one go, so agents only touch their own feature folders. Keep doing that, and never let two agents generate migrations concurrently.
- Verify against reality: typecheck, tests, run the app on an isolated data dir, and look at generated PDFs (rasterize with `pdftoppm`).
- Commit only when asked. Work on `development` (the default branch); never commit or push to `main` directly, it only moves with a release (docs/releasing.md).

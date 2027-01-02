# How nesev works

This is the contributor reference for what each part of nesev does and why. It complements
[CONVENTIONS.md](../CONVENTIONS.md) (how the code is organized) and [CLAUDE.md](../CLAUDE.md) (invariants and
gotchas). The in-app assistant and the MCP server have their own page: [assistant.md](assistant.md). Open tax
questions are collected in [tax-notes.md](tax-notes.md).

nesev is a local, single-user invoicing and bookkeeping app for Austrian sole traders: offers, invoices, credit notes,
clients, a PDF designer, expenses, bank import and tax helpers. EUR only, clients in AT, the EU and third countries
(e.g. CH). No auth; it runs on localhost. The UI is German.

Contents: [Server, data dir and first start](#server-data-dir-and-first-start) ·
[Core rules](#core-rules) · [Clients & articles](#clients--articles) · [PDFs & designer](#pdfs--designer) ·
[E-invoices](#e-invoices) · [Dashboard](#dashboard) · [Reminders](#reminders-mahnwesen) ·
[Recurring invoices, Fixkosten & forecast](#recurring-invoices-fixkosten--forecast) · [Expenses](#expenses-ausgaben) ·
[Receipt OCR](#receipt-ocr) · [Taxes](#taxes) · [Filed periods](#filed-periods-lock) ·
[Jahresabschluss](#jahresabschluss-year-end) · [Fixed assets / AfA](#fixed-assets--afa) · [Bank](#bank) ·
[Frontend SDK](#frontend-sdk) · [Search & shortcuts](#search--shortcuts) · [Guided tour](#guided-tour) ·
[Data, export & backups](#data-export--backups) · [Security](#security) · [Background service](#background-service-macos) ·
[Desktop app](#desktop-app-macos)

---

## Server, data dir and first start

- **One port.** `PORT` (default **3998**, `DEFAULT_PORT` in `src/server/lib/app-files.ts`) is used everywhere: the
  production server serves the API and the built SPA on it, the Vite dev server (5173 or the next free port) proxies
  `/api` to it, the service installer and the MCP server's `NESEV_API_URL` / `NESEV_WEB_URL` defaults follow it.
  The server listens on `127.0.0.1` unless `NESEV_HOST` says otherwise. The desktop app's server uses **3997**
  (see [Desktop app](#desktop-app-macos)).
- **Entry split.** `src/server/index.ts` only resolves the data dir and starts listening: it exports
  `startServer(port | ports[])` (first free port of the list; 0 = any) and calls it itself when it is the main module
  (`bun run dev`, `bun start`); the CLI (`nesev start` / `desktop`) calls the same function. With a data dir it
  dynamically imports `src/server/main.ts`, which opens the DB (migrations run here), adds the SPA fallback in
  production and starts the background work: daily backups, the recurring-invoice scheduler, PDF re-freeze, the
  Belege-Eingang scanner, the mail fetch, receipt-queue recovery and llama-server orphan reaping. `src/server/app.ts`
  (the Hono app, `AppType`) stays side-effect free because the MCP server imports it in a second process.
- **Data dir resolution** (`lib/data-location.ts`, resolved once per process):
  1. `NESEV_DATA_DIR` (demo, tests, eval, experiments, power users);
  2. `dataDir` in the per-user config file: macOS `~/Library/Application Support/nesev/config.json`, Linux
     `$XDG_CONFIG_HOME/nesev/config.json` (default `~/.config`), Windows `%APPDATA%\nesev\config.json`.
     `NESEV_CONFIG_DIR` overrides the folder;
  3. `<checkout>/data` if it already holds `nesev.db` (installs from before the setup existed). Skipped when
     `NESEV_CONFIG_DIR` is set, so experiments with their own config dir never pick up real data.
- **Setup mode.** With none of these, the server serves the SPA plus `/api/setup` (status, folder check, native
  folder dialog, complete); every other API call answers 503 `setupRequired`. The web app asks for a folder and
  suggests the OS app-data dir (recommended, not cloud-synced: macOS `~/Library/Application Support/nesev/Daten`,
  Linux `$XDG_DATA_HOME/nesev`, Windows `%LOCALAPPDATA%\nesev\Daten`), `~/Documents/nesev`, or a custom path with a
  native folder picker. The check (`inspectDataDir`) refuses relative paths, files and unwritable folders, warns
  about non-empty folders and about cloud-synced locations (iCloud Drive, `~/Library/CloudStorage`, Dropbox,
  OneDrive, Google Drive, Nextcloud, and `~/Documents`/`~/Desktop` when iCloud "Desktop & Documents" is on): syncing a
  live SQLite database with its `-wal`/`-shm` files can corrupt it. Picking a folder that already holds `nesev.db`
  continues with that data. Completing creates an empty `nesev.db` in a new folder (it marks the folder as nesev's),
  writes the config file and loads `main.ts` in-process, no restart. `POST /api/setup/restore` does the same from a
  backup (`restoreIntoEmptyDir`). A configured folder without `nesev.db` (moved, drive not connected) counts as not
  set up: the setup names it (`missingDataDir`) instead of the app silently creating empty books.
- **One server per data dir** (`lib/instance.ts`), for every mode (dev, `bun start`, `nesev start`, service,
  desktop): right after the data dir is resolved, before a staged restore is applied or the DB opened, the server
  claims `<data dir>/server.json` (`{pid,url,port,version,shell,ui,startedAt}`, created with O_EXCL; the URL is
  filled in once it listens; `ui` is false for `bun run dev`, which serves only the API) and removes it on exit, SIGINT/SIGTERM/SIGHUP or the export route's restart. An entry is live
  if its pid is alive **and** its URL answers `/api/setup/status` as nesev for the same folder. Stale (overwritten)
  means only: dead pid, connection refused, another program on the port, or a nesev for another folder; a live pid
  whose probe times out (busy event loop) is retried and then counts as live, never as stale; the own pid is never a conflict (`bun --hot` re-runs the module). A
  second server stops with „nesev läuft bereits mit diesem Datenordner auf <url>“; `nesev open` opens that URL
  instead, `nesev desktop` attaches to it (not to a dev server without UI: error instead), and the setup refuses such a
  folder (409; the setup claims the folder before it writes the config, the DB marker or a restored backup, rolls
  back if loading fails, and answers concurrent requests with 409). The background service (`NESEV_SERVICE=1`)
  doesn't exit on a conflict (launchd/systemd would restart it every 10 s) but waits, checking every 10 s, and starts
  once the owner is gone. A starting server (no URL yet) is waited for up to 30 s. Servers of nesev ≤ 0.1.3 write no `server.json` and aren't detected. The stdio MCP
  server isn't part of the lock (it shares the DB through WAL as before), but it uses the running server's URL from
  `server.json` for links and `NESEV_API_URL` when neither those variables nor `PORT` are set.
- **Shipped files vs. data.** `lib/app-files.ts` locates what ships with nesev (migrations, fonts, `dist/web`);
  `lib/paths.ts` the user's data (`DATA_DIR`, `ASSETS_DIR`, `PDFS_DIR`, `RECEIPTS_DIR`, `DB_PATH`; `NESEV_DB`
  overrides the database file). Without a resolved dir, `DATA_DIR` is only a placeholder: `db/index.ts` refuses to
  open a database (nothing is ever written there), and the MCP server refuses to start before the setup.
- **Release binary.** `scripts/build-binary.ts` compiles `src/cli/main.ts` with the shipped files embedded; at start
  they are extracted once per build to the cache dir and `NESEV_APP_ROOT` points `APP_ROOT` there. It is built with
  `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`, so a `.env` or `bunfig.toml` (whose `preload` would
  run code) in the folder it's started from is ignored. Details: [releasing.md](releasing.md).

## Core rules
- **Units:** money in integer cents, quantity in milli-units (1000 = 1), rates in basis points (2000 = 20 %). Dates
  are `YYYY-MM-DD` strings.
- **Totals:** `calcTotals(items, taxMode)` is the only totals function (UI, API, PDF). Line net is rounded per line
  and tax is computed per rate. Documents cache net/tax/gross whenever items change.
- **Tax modes** (per document, defaulted from the client's country and UID, can be overridden):

| Mode | When | Effect |
|---|---|---|
| `AT_DOMESTIC` | AT clients | 20 / 13 / 10 / 0 % per line |
| `EU_REVERSE_CHARGE` | EU B2B with UID | 0 %, reverse-charge note; client UID required |
| `THIRD_COUNTRY` | e.g. CH | 0 %, "nicht im Inland steuerbar" note |
| `SMALL_BUSINESS` | Kleinunternehmer (Steuerstatus at the document date) | 0 %, §6 Abs 1 Z 27 note |

  As Kleinunternehmer, `defaultTaxMode` still gives EU business clients `EU_REVERSE_CHARGE` (only if the own UID is
  set) and non-EU companies `THIRD_COUNTRY`: the place of supply of B2B services is abroad (§3a Abs 6), so the
  exemption doesn't apply. Only domestic (AT-taxable) revenue counts towards the Kleinunternehmer limit.
- **Finalize warnings** (`finalizeWarnings`, `GET /api/documents/:id/finalize-warnings`, shown in the finalize
  dialog): AT VAT over 400 € gross without own UID (§ 11 Abs. 1 Z 2), reverse charge without own UID, Kleinunternehmer mode for a foreign business, AT invoices > 10.000 € to a
  company without UID, Kleinunternehmer mode without that status at the issue date (e.g. recurring invoices after a
  change), VAT charged while Kleinunternehmer (§ 11 Abs. 12). Credit notes must use their invoice's tax mode and may
  not exceed its gross in total.
- **Lifecycle:**
  - Offer: draft → final → sent → accepted / declined.
  - Invoice: draft → final → sent → paid. Overdue is derived from the due date.
  - Credit note: draft → final.
- **Finalize** = one transaction that assigns a gapless number via `nextNumber()` in the type's format (see
  Nummernkreise below; default `AN-`, `RE-`, `GS-`, `MA-`, `ER-YYYY-NNNN`), freezes client and seller snapshots and
  locks the document. Afterwards the PDF is frozen to `<data dir>/pdfs`. Corrections only via credit notes, which
  store positive amounts.
- **Nummernkreise** (`src/shared/numbering.ts`, `lib/numbering.ts`, Einstellungen → Belege → Nummernkreise,
  `GET/PUT /api/settings/numbering?year=`):
  - A pattern per numbered type (offer, invoice, credit note, reminder, expense) with `{JJJJ}`, `{JJ}`, `{N}` and
    `{NN}`…`{NNNNNN}` (zero-padded, wider numbers grow), e.g. `RE-{N}/{JJJJ}` → RE-16/2026. Exactly one number and at
    least one year placeholder (sequences restart every year), literals A–Z a–z 0–9 `- / . _ #`, max 40 characters,
    different patterns per type. `settings.numberFormats` stores only non-default patterns.
  - Next number per (type, year) = `number_sequences.lastNumber + 1`. Raising it is always allowed (to continue
    another tool's series); lowering only down to one above the highest existing number of that type and year (read
    with the new, the previous and the default pattern; offers, invoices and credit notes share the number column,
    so an imported storno RE-8/2026 counts for the invoice series).
  - `nextNumber()`/`peekNextNumber()` read the pattern inside the transaction and skip numbers already in use
    (imported invoices, another document type of the same shape: `documents.number` has one unique index across
    offers, invoices and credit notes), so finalizing never fails on the index; nesev's own sequence stays gapless.
    Finalized numbers never change; a new pattern applies from the next number.
  - File names replace `/` (frozen PDF and download `RE-16_2026.pdf`); the payment QR code carries the number as is.
- **Conversions:** offer → invoice (any status; marks the offer accepted), invoice → credit note, duplicate.

## Clients & articles
- Clients are numbered `K-0001` and can be archived. Delete is blocked while documents reference the client.
- Articles are numbered `A-0001`. Typing a line title in any line-item editor suggests articles, most used first,
  and their values are copied onto the line. "Als Artikel speichern" turns a line into an article. Usage counts up
  when a document is finalized.
- Units come from the configurable list in Einstellungen (default: Std., Stk., Tag, Woche, Monat, Jahr, Pauschal, km).

## PDFs & designer
- pdfme templates per type (offer, invoice, credit note, reminder). A default is seeded and each document can pick a
  template.
- Anything inside the top 30 mm or the bottom ~28 mm repeats on every page (header/footer). The body flows, and the
  items table breaks across pages.
- A letterhead PDF is drawn under the pages: its page 1 under the first page, its page 2 under all following pages.
- Designer: canvas plus one panel ("Aufbau" with ↑/↓ section reordering that really moves content, "Variablen",
  "Eigenschaften"). Text elements support `{placeholders}`.
- **Zahlen mit Code:** invoices and reminders get an EPC QR code (GiroCode, EPC069-12 v002, UTF-8;
  `lib/pdf/epc-qr.ts`):
  - payee = company name (else owner) + IBAN (+ BIC if valid), amount = gross at finalize (reminders: open amount +
    fees + interest), remittance text = invoice number;
  - name/text are cleaned of line breaks, cut to 70/140 characters and, if umlauts etc. push the payload over 331
    bytes, shortened further (text first);
  - no code without a valid IBAN, a name or an amount > 0, nor when Einstellungen → Unternehmen → Bankverbindung →
    „Zahlen mit Code“ (`settings.paymentQr`) is off; designer previews always show it. Caption „Zahlen mit Code“
    under the code; `epcQr` / `epcQrLabel` are placeable designer variables (group Zahlung).
- Frozen PDFs are never re-rendered. Documents have no currency field: everything is EUR.
- Credit notes appear to the customer as **Stornorechnung** (heading, „Storno-Nr.“, „Storno zu Rechnung“,
  „Stornobetrag“, default title „Storno zu Rechnung RE-…“): under § 11 Abs. 8 UStG a „Gutschrift“ is self-billing by
  the customer. In the app the section stays „Gutschriften“ (action „Storno / Gutschrift erstellen“); e-invoice type
  codes are unchanged, and PDFs frozen earlier keep their wording. Imported invoices (below)
  are never rendered at all: the refreeze skips them, rendering returns 409, exports leave out one whose PDF is
  missing, and they get no e-invoice.

## E-invoices
`lib/einvoice/`, `services/einvoice.ts`, `/api/einvoice`.

- Finalized invoices and credit notes only, generated on demand from the frozen document (snapshots, items, cached
  totals checked against `calcTotals`). Pure generators:
  - `buildEbInterface`: ebInterface 6.1 (`http://www.ebinterface.at/schema/6p1/`);
  - `buildXRechnung`: UBL 2.1 Invoice/CreditNote, CustomizationID `…xrechnung_3.0`;
  - `buildFacturX`: CII D16B, guideline `urn:cen.eu:en16931:2017` (profile EN 16931).
  - Credit notes: ebInterface `CreditMemo` + RelatedDocument, UBL `CreditNote` 381 + BillingReference, CII 381 +
    InvoiceReferencedDocument; amounts stay positive.
- Routing fields: the client has `eInvoiceFormat` (preselected), `eInvoiceBuyerReference` (Leitweg-ID /
  Auftragsreferenz default) and `eInvoiceSupplierId` (Lieferantennummer → ebInterface
  `Biller/InvoiceRecipientsBillerID`). A document's `buyerReference` overrides the client default (editor field
  „Leitweg-ID“/„Auftragsreferenz“ when the client has a format) and is copied on convert, credit note and duplicate.
  Routing fields are read live; the addresses come from the snapshots.
- VAT categories: AT_DOMESTIC → S (0 % lines Z), reverse charge → AE (VATEX-EU-AE), small business → E, third
  country → G (VATEX-EU-G; O is not allowed with a seller VAT ID, BR-O-02). Exemption reason = the tax note from the
  settings. Units map to UN/ECE Rec 20 (`units.ts`, unknown → C62). Line discounts become line allowances /
  ReductionListLineItem.
- Checks before download (`eInvoiceProblems`, German, 422 on download, listed in the dialog): seller
  name/address/UID or Steuernummer/IBAN, client PLZ/Ort, client UID for reverse charge; ebInterface: Auftragsreferenz
  + Lieferantennummer (Bund); XRechnung: Leitweg-ID, seller e-mail + phone (BR-DE-5..7), buyer e-mail when the
  reference isn't a Leitweg-ID (a Leitweg-ID goes in as EndpointID scheme 0204). Seller data is frozen at finalize,
  so fixing the settings only helps new documents.
- ZUGFeRD: `embedFacturX` attaches `factur-x.xml` (AFRelationship Alternative, catalog /AF) to a copy of the frozen
  PDF plus XMP (PDF/A-3b id + Factur-X extension schema), an sRGB output intent (CC0 micro profile) and a document
  ID; the frozen PDF stays untouched. Verified with veraPDF 1.30 (PDF/A-3b pass) and Mustang 2.26 (PDF/A + Factur-X
  EN 16931 schematron), also with a transparent PNG logo; custom letterhead PDFs are not checked.
- Validation: golden files and round trips through the receipt parser (`lib/einvoice/einvoice.test.ts`). All samples
  validate against the official ebInterface 6.1, UBL 2.1 and CII D16B XSDs
  (`NESEV_EINVOICE_XSD_DIR=… bun test src/server/lib/einvoice`) and the KoSIT validator 1.6.3 with the XRechnung
  3.0.2 configuration (XRechnung UBL invoice/credit note and EN 16931 CII all ACCEPTABLE).
- Download names: `RE-2026-0001_ebinterface.xml`, `…_xrechnung.xml`, `…_zugferd.pdf`.
- Not supported: sending via USP/Peppol, ebInterface for B2B without Auftragsreferenz (currently required).

## Dashboard
- Tiles for the selected year: Umsatz (net, vs. the same months of the previous year), Ausgaben (net, by document
  date), Ergebnis (Umsatz − Ausgaben, with margin), Bezahlt; second row: open invoices, overdue, open offers.
- Monthly chart: revenue and expenses as columns, result as a line; switches for "Ausgaben" (on by default) and
  "Vorjahr"; a table view with the same columns. Expenses count by document date like revenue (the EAR counts by
  payment date); incomplete drafts have no lines and add nothing.
- `anlagen` lines are replaced by the AfA: each half-year's AfA is spread over its six months (an asset put into
  service in H2 of its first year starts in July; the current year only up to the current month), a disposal
  write-off counts in its month. The current year's expense column is stacked (receipts + AfA in its own shade
  `--chart-afa`, legend „davon AfA“); the API returns `monthly[].afaCents` / `previousAfaCents`.
- **Kleinunternehmergrenze** (shown only when the Steuerstatus is Kleinunternehmer on some day of the selected year;
  `shared/small-business.ts`, `services/small-business.ts`): a card with the net turnover of the year (non-draft
  invoices − credit notes) against € 55.000, markers at € 55.000 and € 60.500.
  - Rules since 2025 (§ 6 Abs. 1 Z 27 UStG, usp.gv.at): limit € 55.000 in the previous and the current year; up
    to 10 % over (≤ € 60.500) the current year stays exempt but the next one isn't; above € 60.500 the exemption ends
    with the invoice that crosses it (the card names its service date).
  - Colours: amber from 80 %, orange in the tolerance band, red when exceeded or when the previous year was over
    € 55.000. The current year shows a projection with draft invoices and the remaining runs of active recurring
    invoices until 31.12.
  - One figure for dashboard, U 1 and year end (`smallBusinessNetTurnover`): without VAT (§ 4 Abs 10 UStG); exempt invoices
    count in full.
  - **Counted by the time of supply (Leistungszeitpunkt):** end of the service period → its start → invoice date, for
    every Kleinunternehmer regardless of Soll/Ist; even with Istbesteuerung the payment date doesn't matter for the
    limit (Forvis Mazars newsletter 09/2025 citing the VwGH; BFG RV/5100868/2012; kapas.at and prh-stb.at articles
    on the Umsatzgrenze). Credit notes subtract by their own issue date. Recurring runs in the projection count by
    the end of the period they cover.
  - A line „davon bereits eingegangen“ shows the paid part (invoices marked paid: all but the credit notes; otherwise bank
    allocations via `invoicePaymentStates`, capped at what is due). The hint text says that not every turnover
    counts (Hilfsgeschäfte …) and that this is a planning aid, not tax advice.

## Invoice import (earlier invoices from PDF)
`services/document-import*.ts`, `/api/document-imports`, `/invoices/import` („Importieren“ on the invoice list). For
users switching from another tool mid-year, so the year's figures (UVA, ZM, EAR, dashboard, Kleinunternehmergrenze)
are complete.
- **Upload** stages PDFs (≤ 20 MB) to `<data dir>/imports/<sha12>-<name>.pdf` (`document_imports`, deduped by
  sha256; a dismissed file comes back on re-upload) and never analyses.
- **Analysis** only on explicit action („Analysieren“, „Hochladen + analysieren“): one worker at a time, interrupted
  runs recovered at start (`main.ts`), 2 attempts. Pipeline: PDF text layer → Apple Vision OCR (scans) → rules +
  the local model through the llama lease (owner „ocr“, text mode, ≥ 16k context) with its own prompt and schema for
  an **outgoing** invoice (the user is the seller). Own name, UID and IBAN are dropped from the client, as are UIDs or
  e-mails not in the text and an invented subject or service period; the tax mode comes from the notes, the printed
  VAT and the client. The lines must reproduce the printed totals through `calcTotals`; otherwise the fallback is one
  line per tax rate („Leistungen lt. Rechnung <Nr>“).
- **Review** (`/invoices/import/$id`): the PDF next to a prefilled form with confidence dots; existing client (UID,
  then name) or „Neuen Kunden anlegen“; tax mode, line items, „berechnet / laut PDF / Differenz“ (a gross difference
  blocks the import unless confirmed, checked on the server too), „Bereits bezahlt am“; then the next PDF.
- **Import** = one transaction: a finalized invoice with `source = "import"`, the number verbatim (unique across all
  documents, else 409), the client snapshot as printed, the seller snapshot from the settings, cached totals, paid
  through the same path as „Als bezahlt markieren“, and the original PDF as frozen PDF (`pdfs/import-<number>.pdf`,
  `/` replaced). It never calls `nextNumber()`; `nextNumber()` skips numbers already in use, so imported RE-1/2026 …
  RE-15/2026 with the pattern `RE-{N}/{JJJJ}` make the next invoice RE-16/2026. Numbers in another shape (e.g.
  „2026-015“) don't block the own series: the import page shows the highest imported number and links to
  Nummernkreise.
- **Adjustment lines** after the item subtotal (Refundierung, Rabatt, Nachlass, abzüglich Anzahlung …) are items
  with a negative amount. When the lines don't reproduce the totals, rule repairs run without the model (a quantity
  read as 1 taken from the line total; a negative line between the subtotal and the net total added as an item,
  also when label and amount are split over two text lines) and are kept only if the totals then match exactly;
  they are marked amber in the review.
- **Stornos** (Stornorechnung, Rechnungskorrektur, Gutschrift headings or negative totals, plus the referenced
  invoice number) become credit notes with positive amounts and their verbatim number, which may be in the invoice
  series (e.g. RE-8/2026; `nextNumber()` skips it, and Nummernkreise count it):
  - referenced invoice in nesev → linked (`parentId`), client snapshot and tax mode from the invoice, the same checks
    as `checkCreditNote` (tax mode, not more than the invoice's gross, not before the invoice), the invoice is settled
    like by a finalized credit note; undoing the storno re-settles it;
  - referenced invoice outside nesev (e.g. last year's from the old tool) → standalone credit note (no `parentId`),
    client and tax mode from the form, title „Storno zu Rechnung <Nr>“, revenue reduced in its own period. The user
    must state whether that invoice was paid (`documents.externalInvoicePaid`): paid → the storno reduces EAR and
    Ist-UVA at its date; not paid → no EAR/Ist effect, only the Soll-UVA is corrected. Change it by undoing and
    re-importing. If the number is a finalized invoice in nesev, the storno must be linked.
- Imported invoices carry an „Importiert“ badge and otherwise behave like finalized ones (reports, reminders, credit
  notes, bank matching). „Import rückgängig machen“ names asset sales that lose the invoice (`undoWarnings`) and deletes the invoice while no credit note, reminder or bank
  allocation references it; the PDF goes back to staging („analyzed“). A client created by the import stays.
- Limits: cent differences when the old tool rounded VAT per line (import only with the confirmation), embedded
  ZUGFeRD XML is not read, text is cut at 14k characters, no multi-page or non-EUR tests; one storno refers to one
  invoice, and a reference written differently from the stored number („7/2026“ vs. „RE-7/2026“) is picked by hand.

## Reminders (Mahnwesen)
- Levels are configurable (default: Zahlungserinnerung €0, 1. Mahnung €10, 2./letzte Mahnung €20, each +7 days). The
  last level can repeat. Optional default interest (simple, actual days / 365).
- Only overdue, finalized, unpaid invoices can get a reminder. Open amount = gross − credit notes − bank payments.
  Fees and interest are not taxable.
- Reminder PDF with GiroCode for the total including fees. Bulk creation from "Fällig zum Mahnen", plus actions on
  the invoice view and the dashboard.

## Recurring invoices, Fixkosten & forecast
**Recurring invoices**
- Intervals: monthly, every N months or yearly. The day of month anchors to the start date (31 Jan → 28/29 Feb → 31
  Mar). Missed periods are caught up with one invoice each, and the end date is respected.
- Generated invoices are either drafts or auto-finalized; a failed finalize leaves a draft.
- A scheduler runs on server start and then hourly. "Jetzt ausführen" and "Rechnung jetzt erstellen" trigger it by
  hand.

**Fixkosten** (`/fixed-costs`, `/api/recurring-expenses`): recurring outgoing payments (name, recipient, expense
category, gross, contained deductible VAT with a 20/13/10/0 % helper, interval anchored like recurring invoices,
start, optional end, active, notes). They only feed the forecast; nothing is booked automatically.
- **Payments ↔ expenses** (`recurring_expense_payments`): an expense can be linked to one scheduled payment („Miete ·
  Nov 2026“). The forecast then skips that slot and counts the expense instead (unpaid → „Offene Ausgabe“, paid →
  nothing); being a real expense it is also in the UVA. Unlinked expenses for Fixkosten are counted twice.
- „Zahlungen & Belege“ per entry: last 12 + next 6 slots with status (verknüpft/bezahlt, geplant, „überfällig – ohne
  Beleg“) and the actions „Ausgabe erfassen“ (`/expenses/new?fixedCost=<id>&slot=<date>`, prefilled and linked on
  save), „Verknüpfen“ (unlinked expenses ± 60 days, matching first), „Verknüpfung lösen“. The list shows slots of the
  last 90 days without a receipt.
- Link suggestions: active entry, free slot, supplier (normalized) or category match, amount ± 5 %, issue/due/paid
  date ± 10 days of the slot; supplier matches rank first. The expense editor shows the link or the best suggestion
  as a one-click „verknüpfen“. Links cascade when the expense or the Fixkosten entry is deleted.

**Forecast** of incoming and outgoing money (gross) over 3, 6 or 12 months, plus the projected account balance
(`services/forecast.ts`):
- Inflows: open invoices on their due date plus that client's average payment delay (overdue = "now"), every planned
  recurring run, optionally drafts and open offers at a set probability. The VAT share is shown separately.
- Outflows (toggle „Ausgänge“): every Fixkosten payment; unpaid expenses (with lines; open = gross − bank
  allocations) on their due date, without one at issue date + 14 days, overdue = "now"; ESt-Vorauszahlung (setting,
  per quarter) on 15.2./15.5./15.8./15.11.
- USt-Zahllast (not for Kleinunternehmer): each UVA period due inside the horizon (15th of the 2nd month after it,
  next working day). Amount = `computeUva()` of what is already recorded + an estimate for what the forecast still
  expects in the period (output VAT of inflows − deductible VAT of Fixkosten/unpaid expenses; dated by basis: Ist =
  payment date, Soll = invoice date, offers = today). Periods not yet over are marked „geschätzt“. Negative = refund.
  Assumes nothing was paid before the due date.
- Balance: „Kontostand am <Datum>“ (setting) + all entries expected on/after that date. Per bucket: balance at the
  end and lowest day-end balance; a KPI and a red banner if the lowest point goes below 0.
- Settings via the page's „Kontostand & Steuern“ popover or Einstellungen → Zahlungsprognose
  (`GET/PUT /api/forecast/settings`).
- Paid via credit note ≠ cash received: the payment-delay history skips such invoices.

## Expenses (Ausgaben)
- Fields: supplier, UID, country, supplier invoice number, dates, VAT treatment (`domestic`, `reverse_charge`,
  `ig_acquisition`, `import`, `none`). Lines carry an EAR category, rate, stored tax (can be overridden to match the
  receipt), deductible share of the VAT (`deductibleBp`) and business share (`businessShareBp`, „Betr. %“).
- **Privatanteil** (`splitExpenseLine` in `src/shared/expenses.ts`): with s = business share, d = deductible share and
  full = net + tax (net for „ohne USt“, the self-assessed tax for RC / ig. Erwerb):
  - Vorsteuer = round(tax × d × s), one rounding; 0 for Kleinunternehmer and „ohne USt“. Self-assessed tax stays owed
    in full (KZ 057/072), only the deductible part (KZ 066/065) is scaled.
  - Expensed lines: Privatanteil = round(full × (1 − s)), Betriebsausgabe = full − Vorsteuer − Privatanteil (the
    parts add up exactly). Internet 60 € gross at 50 %: Vorsteuer 5, Betriebsausgabe 25, privat 30.
  - `anlagen` lines are capitalized in full (net + tax × (1 − d), share ignored); their private part is only the
    private VAT, round(tax × d) − Vorsteuer. The share goes to the asset (see Fixed assets).
  - `grossCents`, bank matching and open amounts are unaffected. The private part is not an expense: EAR lists it
    under „Privatanteile (keine Betriebsausgabe)“, BMD books it to the Privatkonto. Under 10 % business use with
    Vorsteuer the editor hints at § 12 Abs 2 (no enforcement).
  - The editor suggests the supplier's latest share per category for new lines and category changes
    (`GET /api/expenses/suppliers/shares?name=`); the GWG limit is checked on the full cost.
- `grossCents` = amount payable to the supplier. For reverse charge / ig. Erwerb that equals net, and the
  self-assessed tax is owed and deductible (see the header of `src/shared/expenses.ts`).
- **Foreign currency** (`src/shared/currency.ts`): `originalCurrency` + `originalCents` = amount payable as printed
  (hundredths, both null for euros). Lines and cached totals are always euros. Gross 0 with an original amount =
  „Euro-Betrag fehlt“ (`isEuroMissing`, derived, not stored): filter `euro_missing`, left out of UVA/EAR/export with a
  warning that names the expense (in the period it would count: EAR by payment date), a todo in the year checklist. The
  euros come from the bank match (see Bank) or are typed in; refunds (negative) are always typed in. nesev loads no
  exchange rates; the ranges in `CURRENCIES` only tell a possible rate from an impossible one.
  - The amount payable is known, so a change of the VAT treatment keeps it and splits net and tax anew
    (`changeTreatment`; editor, MCP and `updateExpense`). Plain euro expenses are adapted as before.
  - The same number in euros as in the currency (`looksUnconverted`) is counted, but UVA, EAR and checklist warn, unless
    the bank debited exactly that. It is never used as a known rate.
- Receipts (PDF/JPG/PNG/WebP, ≤ 20 MB) go to `<data dir>/receipts/<year>/`. Dropping several files creates
  incomplete drafts (no lines), which reports exclude with a warning.
- **Number** (`ER-…`): given with the first lines, in the year of the Belegdatum (`writeLines` in
  `services/expense-lines.ts`), then never changed. A draft has none, since its date is only provisional: receipts of last
  year would otherwise be numbered in this year. Drafts numbered by versions before 0.3.1 get a new number if their date
  moves to another year before they have lines.
- The list page has a small column chart (gross per month by Belegdatum, computed client-side from the filtered rows;
  matches „Summe brutto“). Shared component `components/charts/column-chart.tsx`.

**Crop/straighten photo receipts** (receipt pane → crop icon; JPG/PNG/WebP only, on explicit action, never on upload):
- The dialog shows the original photo with the outline suggested by the Swift helper (`nesev-ocr detect-document`:
  Vision document segmentation, ignored below confidence 0.3 or 3 % of the image, then `VNDetectRectanglesRequest`
  tuned for long receipts; nothing found → whole image) and four draggable corners (pointer, arrow keys ± 0.4 %,
  Shift ± 2 %; crossed or too small quads can't be saved). Buttons: „Automatisch erkennen“, „Ganzes Bild“, optional
  „Schwarz-Weiß, mehr Kontrast“, „Zuschneiden speichern“.
- `nesev-ocr crop` cuts the quad out with `CIPerspectiveCorrection` (EXIF orientation applied first; quads are
  normalized on the image as displayed), max. 3000 px long side, JPEG q 0.9 (PNG stays PNG). Core Image's output
  aspect was within ~4 % of the real sheet on rendered test photos; a Zhang–He focal-length estimate was tried and
  dropped (no better, worse on small or off-center shots).
- Files: the crop is written next to the original (`<original stem>-crop-<ts>.jpg`), `attachmentPath` → crop,
  `attachmentOriginalPath` → original. Re-cropping always starts from the original and deletes the previous crop;
  „Original wiederherstellen“ deletes the crop and clears `attachmentOriginalPath`. Replacing/removing the receipt or
  deleting the expense removes both files.
- API: `GET /api/expenses/:id/receipt/detect`, `POST …/receipt/crop {quad, enhance}`, `POST …/receipt/restore` (422
  for PDFs or without the helper).
- Analysis reads `attachmentPath` (the crop); earlier analyses become stale („Beleg wurde ersetzt oder zugeschnitten –
  neu analysieren“). On tilted test photos, OCR of the uncropped photo mixed up columns; after cropping the results
  were correct.

**Belege-Eingang** (receipt inbox; `/expenses/inbox`, `services/receipt-inbox.ts`, `/api/receipt-inbox`):
- Folder set in Einstellungen → Belegerkennung (`settings.receiptInboxPath`, saved only via
  `PUT /api/receipt-inbox/folder`: absolute, `~` expanded, must exist, be readable and lie outside the data dir).
- Scanner (started in `main.ts`, one per process on `globalThis`): scans on start, every 45 s and 1.5 s after an
  `fs.watch` event (a hint only; iCloud folders don't report reliably). Top-level files only; hidden files and iCloud
  placeholders (`.x.pdf.icloud`) are ignored. A file is taken when size + mtime are unchanged across two scans.
  PDF/JPG/PNG/WebP/HEIC ≤ 20 MB; HEIC/HEIF is converted to JPEG with `sips` (macOS). A missing or unreadable folder
  gives a German status (`GET /status`), no crash.
- Import: copy to `<data dir>/receipts/inbox/<sha12>-<name>`, a row in `receipt_inbox_items`, the source moved to
  `<folder>/Importiert/` (name collisions → „x (2).pdf“; nothing is deleted). Dedupe by sha256 against open items and
  existing expense receipts (still moved). A dismissed file dropped or uploaded again comes back, and so does one whose
  expense was deleted. If the move fails, the file is remembered by path/size/mtime so it isn't re-read.
- Page: list with preview and multi-select; „Als Ausgabe anlegen“ (one draft per item), „Anlegen + analysieren“ (then
  the web calls `POST /api/receipts/analyze` – explicit), „Verwerfen“, drop zone / „Dateien hinzufügen“, „Jetzt
  prüfen“ (folder and mailbox). A badge on „Ausgaben“ in the sidebar counts new receipts and mails to check.
  Buttons that take an entry off a list use `singleClick()` (`web/lib/single-click.ts`): the second click of a double
  click, or a held Enter key, would otherwise hit the next entry, which has moved under the cursor.
- **Verlauf** (second tab, `services/inbox-history.ts`, `GET /history`): what became of receipts and mails, newest first,
  at most 200: the expense (or that it was deleted), „Verworfen“, „Erledigt“. Read from `receipt_inbox_items` and
  `mail_inbox_messages`, no log of its own; the date is the row's `updated_at`.

**Receipts by mail** (Einstellungen → Belegerkennung → „Rechnungen per E-Mail“; `services/mail-inbox.ts`,
`/api/mail-inbox`; off until set up): reads one IMAP folder, without subfolders, and puts attached receipts into the
Belege-Eingang. As with the folder nothing is analysed and no expense is created.
- **Fetching:** 10 s after the start, then every 15 min unless paused, plus „Jetzt abrufen“. Concurrent calls share one
  fetch; it stops after 10 min and the rest follows next time. One `MailInbox` per process on `globalThis`, started only
  by `main.ts`. The MCP process loads the module too but never fetches: there everything except the status answers 409.
  Routes that wait for the mail server switch off Bun.serve's 10 s idle timeout (`lib/no-idle-timeout.ts`).
- **Connection** (`lib/imap-source.ts`, the only module that knows imapflow): port 993, TLS 1.2 or newer, certificate
  always checked, DNS names only. Read-only (`EXAMINE`, `BODY.PEEK`); a folder the server reports as writable is
  refused. A refused or incomplete answer never counts as "nothing there": the list is compared with the folder's mail
  count, and a mail that isn't delivered counts as gone only if a search confirms it.
- **Tables:** `mail_inbox` (the account, one row; not in `settings`, which the API and MCP tools return),
  `mail_inbox_messages` (one row per mail seen), `mails` (stored copies), `mail_links` (what a copy belongs to: inbox
  item, expense or review entry).
- **Identity of a mail:** UIDVALIDITY + UID + the time the server received it (the size only if that is missing), because
  some servers reuse UIDs under the same UIDVALIDITY. There is no "last UID": every fetch compares the whole list with
  the rows, so a broken mail blocks no others, and an old mail moved into the folder later is still found.
- **Statuses:**

| Status | Meaning |
|---|---|
| `retry` | started or failed, read again on the next fetch |
| `skipped` | received before the start date |
| `done` | all receipts taken |
| `review` | no receipt or something left over, listed under „Mails prüfen“ with the reason |
| `reviewed` | ticked off |
| `converted` | turned into an expense (`expense_id`, null once that is deleted) |

- **Attempts:** at most 3, counted before the download, so a mail that breaks the connection or the process also ends in
  `review`. Mails with the fewest attempts come first. A problem of the mail itself doesn't stop the fetch; a problem with
  the connection, disk or database does, or it would use up the attempts of all mails.
- **Start date:** a calendar day in Vienna. It only counts when the folder is taken in (first fetch, another account,
  folder, start date or UIDVALIDITY), which needs a complete list. A new start date only reconsiders `skipped` mails.
- **UIDVALIDITY changed:** all mails from the start date on are read again. Receipts nesev already has are recognised by
  sha256, and the new result replaces an old review entry of the same mail. A mail still waiting without a copy is
  dropped if one with the same time and size is about to be read.
- **Gone mails:** a mail waiting for another attempt that is no longer in the folder goes to `review`. If the folder
  changes or a UID now belongs to another mail, open entries are set aside (`uid_validity` = `gone-<id>`) and stay with
  their copy, and so do finished ones, for the history.
- **Revision:** every configuration change aborts a running fetch and raises `mail_inbox.revision`; a fetch writes only
  while the revision is the one it started with. Saving checks login and folder first, then stores the password, then the
  configuration.
- **Taking a mail apart** (`lib/mail-attachments.ts`, the only module that runs postal-mime): the content decides what a
  file is, not its name or MIME type. Forwarded mails are read too. Pictures shown in the mail text, calendar entries,
  contacts and signatures are ignored; anything else that isn't taken gives a reason for the review list (encrypted,
  unsupported type, too large, mail possibly incomplete). A receipt nesev already has isn't added again, only linked to
  the mail. One that was dismissed, or whose expense was deleted, doesn't come back (unlike a file dropped again); the
  mail goes to the review list.
- **Limits:** mail 50 MB (larger ones go to `review` without a download), receipt 20 MB, 20 receipts per mail, forwarded
  mails 3 levels deep and 50 per mail.
- **Rechnung fehlt** (`shared/invoice-missing.ts`): a mail without a receipt gets `mails.invoice_state = "missing"` if its
  subject confirms a payment or an order, or its text says that the invoice is ready or sends the reader to an account for
  it. Not if the mail is the invoice itself (an amount plus an invoice number, a VAT line, or VAT and the supplier's UID;
  "gilt als Rechnung"), unless it says that this very invoice is in the account; with number, VAT and UID together it is
  the invoice in any case. A mail that says it is no invoice always gets the mark, and a VAT line is not enough in the
  confirmation of an order. Not for advertising, terms, failed payments or money for the user either; invoices in general
  count only next to a payment. Dates are no amounts. When unsure: no hint.
  - An expense counts as `invoiceMissing` (derived, `invoiceMissingSql`) while it has no file and all its mails are such
    confirmations: badge, filter `invoice_missing`, a warning in the UVA if it deducts input VAT and in the accountant
    export, a todo in the year checklist. Only hints, no figure changes. „Mail reicht als Beleg“ sets `ok`, which a later
    reading of the mail keeps.
- **Mail copies** (`services/mails.ts`): the unchanged mail in `<data dir>/receipts/mails/<year>/<sha12>.eml`, one file
  per mail. Converting an inbox item moves its links to the expense. A copy nothing refers to any more is deleted (item
  dismissed, review ticked off, expense deleted). Files are only deleted while holding the database's write lock, because
  the MCP process may clean up at the same time.
  At server start temp files of a crash are removed once they are a day old; complete copies without a row stay.
- **Review list** („Mails prüfen“): „Mail anzeigen“, „Ausgabe aus Mail anlegen“, „Erneut abrufen“, „Erledigt“.
- **Mail as receipt** (`services/mail-expense.ts`): „Ausgabe aus Mail anlegen“ creates an expense without lines (supplier
  from the sender unless the subject says it was forwarded, date of the mail) with the copy linked. An expense without an
  attachment but with a linked mail counts as having a receipt (list, filter, export, Belegerkennung). The click also
  queues the Belegerkennung, and the editor (history state `fillFromAnalysis`) takes over its suggestions once, as
  „Alle übernehmen“ would: only empty fields, marked, not saved until the user saves.
- **Showing mails** (`services/mail-view.ts`, `lib/mail-html.ts`, `/api/mails/:id`, `…/html`, `…/eml`): text as plain
  text; HTML as a page of its own in an `<iframe sandbox="">` with `MAIL_CSP` (no scripts, no requests, opaque origin). HTML with more
  than 20,000 tags isn't rewritten (it would block the server) and shows a note instead.
  As a second layer the HTML is rewritten: only harmless attributes stay, so links and remote images are gone, and
  pictures sent with the mail are embedded as `data:` URIs.
- **Password** (`lib/secret-store.ts`): macOS keychain through `/usr/bin/security` (passed on stdin, not in the process
  list), elsewhere `Bun.secrets`. The entry is bound to the real path of the data dir, host and user, so after moving the
  data the password has to be entered again. „Zugang entfernen“ deletes it together with the account, the review
  list and the mails' part of the history; receipts and their mails stay.
- **Errors** (`MailInboxErrorKind`, German texts of our own, never the server's):
  - `auth` (login refused): no automatic retry until the user acts, also after a restart, because repeated wrong
    logins can lock an account.
  - `unavailable` at the login (the server is busy or has a problem): tried again on the next fetch. Only with the codes
    `UNAVAILABLE`, `INUSE`, `LIMIT` or a known phrase ("too many connections", "internal error"), and never if the text
    speaks of login data, a refusal or a lock. Without such a code five answers in a row count as `auth`.
  - `password` (none stored), `secret-locked`, `secret-unavailable`: no automatic retry until the user acts or nesev
    restarts (every try could open another unlock dialog).
  - `folder`, `tls`, `network`, `timeout`, `unavailable`, `protocol`, `aborted`, `secret-failed`, `internal`: tried
    again on the next fetch.
  - The Belege-Eingang warns at once about the first two groups, `folder` and `tls`, about the others only once the last
    complete fetch is more than 24 hours ago (or there was none).
- Several receipts of one mail are shown together with a hint, as they may be about the same payment; each still becomes
  its own expense.

## Receipt OCR
- Upload never analyses anything. The user queues an analysis per receipt or in bulk, and a background worker
  processes the queue one receipt at a time. Suggestions only fill empty fields in the editor and are saved only when
  the user saves; „Alle übernehmen“ skips low-confidence (red) suggestions and names them in the toast.
- A mail as receipt (`lib/mail-text.ts`): sender, subject, date and text instead of OCR, always in text mode. The HTML
  version is preferred if it has amounts; links are left out, and an amount alone on its line joins the label before it.
  The sender is the supplier unless the mail was forwarded.
- Pipeline: embedded ZUGFeRD/XRechnung XML (no model) → PDF text layer → Apple Vision OCR (Tesseract fallback) →
  rule-based extractor + local model (llama.cpp, temperature 0, thinking off, JSON-schema `response_format`).
- Model access: only llama.cpp. `services/receipt-llm.ts` holds the prompt, the schema, the answer mapping and the
  HTTP client for llama-server (`POST /v1/chat/completions` with a strict `json_schema`). llama-server enforces the
  schema as a grammar, so there is no prompt-only fallback. (Ollama and OpenAI-compatible providers were removed;
  settings stored with their old keys still load because the schema drops unknown keys.)
- **llama-server lifecycle** (`lib/llama/{paths,server}.ts`, `services/receipt-llama.ts`): nesev spawns
  `llama-server` itself on the first model run of a batch (127.0.0.1, free port, random key via `LLAMA_API_KEY`,
  `--offline --jinja --reasoning off -np 1 --no-webui`, `--mmproj` only in vision mode), waits for `/health` (120 s
  timeout) and reuses it for the batch. It is stopped after the batch (setting "nach der Analyse beenden") or after
  5 min idle, when a settings change affects an idle server, and on nesev exit (SIGINT/SIGTERM/SIGHUP/exit
  handlers). Handles live on `globalThis` (`bun --hot` safe). `<data dir>/llama-server.pid` lets the next start reap
  an orphaned child, but only if that PID still runs llama-server on the recorded port. The assistant shares the same
  server through a lease, see [assistant.md](assistant.md#sharing-llama-server-with-receipt-ocr).
  - Binary: configured path, else `~/.unsloth/llama.cpp/build/bin/llama-server`, `PATH`, `/opt/homebrew/bin`.
  - Models: GGUFs found in the Hugging Face cache (`HF_HUB_CACHE` / `HF_HOME`), `~/.cache/llama.cpp`
    (`LLAMA_CACHE`), `~/Library/Caches/llama.cpp`, `~/.unsloth`, `~/.lmstudio/models` (no mmproj, ≥ 50 MB, split
    models once) or a free path. An empty model path means automatic: a `Qwen3.5-4B` GGUF (one with mmproj first),
    else the first one found.
  - mmproj: configured, else the `mmproj*.gguf` next to the model (F16 > BF16 > F32 > by name).
  - No automatic download. Without any GGUF the status suggests `llama-server -hf unsloth/Qwen3.5-4B-GGUF:UD-Q4_K_XL`.
  - Errors (binary/model missing, load failure from the log tail, timeout) degrade to rules-only. "Testen" starts a
    separate server, reads a sample receipt and stops it.
- Measured on an M4 with Qwen3.5-4B UD-Q4_K_XL (warm page cache, generated PNG receipt): text mode server start
  0.76 s, model 5.1–6.3 s per receipt; vision mode (mmproj-F16) server 1.0 s, model 5.4–7.7 s. All main fields were
  correct.
- Settings (Einstellungen → Belegerkennung): OCR engine; LLM on/off; mode text/vision; model (automatic, a
  discovered GGUF or a path), llama-server path, mmproj, context size; stop after the batch. The status shows the
  Vision helper, Tesseract and llama.cpp (binary, model, vision, server).
- **Checks and post-processing:**
  - Amounts must add up, UID and IBAN must be valid, known suppliers are recognised.
  - Several model rows with the same tax rate (`oneRowPerRate` in `receipt-llm.ts`) are added up only if the result
    makes the grand total (2 cents per row); repeated rows and total rows are left out. If it stays unclear, the first
    row counts. The invoice import uses the same function.
  - Without VAT (`none`, `payableWithoutVat` in `src/shared/receipts.ts`) the suggested line holds the grand total if it
    exceeds the rows by a plausible surcharge (insurance tax, up to 20 %). Any other difference (deposit deducted, cash
    tendered) keeps the rows' sum with a low confidence, so it is never applied in bulk. Reverse charge keeps the net of
    the rows.
  - Currency other than EUR: the total becomes `originalAmount`, `grossCents` and `taxLines` are dropped
    (`separateOriginalAmount`, also on reading older results), so they can't be taken for euros. Taking it over adds a
    line with category and rate but without an amount, and empties lines that hold the same number as euros.
  - Supplier outside the EU, no VAT on the receipt, no earlier expense that says otherwise → Reverse Charge. Travel,
    food, car costs and insurance → ohne USt (taxed abroad or exempt). An explicit `none` becomes
    Reverse Charge for plain services (software, telephone, subcontractors, advertising, advice), else it stays, with a
    warning if reverse charge is the rule.
  - Descriptions are cut to a short form (≤ 6 words / 60 chars; `shortDescription` in `src/shared/receipts.ts`).
  - Category keywords in two tiers: unambiguous trades/suppliers (Elektriker, Installateur, Reparatur, Wartung →
    Instandhaltung; Werkstätte/Tankstelle → KFZ; Steuerberater → Beratung; SVS) at 0.7, which overrides the model
    unless it reports ≥ 0.9; generic keywords stay a 0.45 hint. The user's own company name (also
    without its legal form) is left out of the text.
  - Exchange, return, guarantee and complaint periods are no due date; payment terms next to them still are. The
    supplier's UID may stand below a note that the Leistungsempfänger owes the tax (only real customer blocks are
    skipped).
  - Identifiers: a model UID/IBAN that is the user's own, or (text mode) not in the receipt text, is dropped
    (`groundIdentifiers`); small models tend to copy a UID from the prompt.
  - Gross or net entry per receipt (`amountBasis`, `detectAmountBasis` in `receipt-heuristics.ts`, rules only): the
    item lines above the first total/tax line add up to the net total → net (invoices) or the gross total → gross
    (till receipts); otherwise wording („zzgl.“ / „inkl.“, cash-register terms). E-invoices are always net; no basis
    for reverse charge / ig. Erwerb / no VAT. The editor's „Brutto-Eingabe“ switch follows it until the user flips it.
  - Repair on gross receipts (`repairGrossTaxLines`): when the tax lines don't add up (columns mixed up, garbled
    OCR), it looks for exactly one gross amount per rate that together make the total and recomputes net/tax. Unique
    combinations only; the result is capped at medium confidence with a warning.
  - The status at the expense date (Kleinunternehmer) decides whether the GWG/Anlage limit is gross or net.

## Taxes
`/tax` – a helper, not tax advice. See [tax-notes.md](tax-notes.md) for the open questions.

- **UVA:** month or quarter per settings; Ist- or Sollbesteuerung per the dated Steuerstatus (below). Mapped to the
  U30 Kennzahlen (000, 022/029/006/037, 016, 057/066, 070/072/065, 060, 061, 090 → 095). Each KZ opens the documents
  behind it and has a copy button. The due date is shown.
  KZ 095 = tax − (060 + 061 + 065 + 066) + 067 + 090: negative Vorsteuer is a plus in 067 (`zeroNegative` in `services/tax.ts`).
  Under Ist a payment before the invoice's date counts at that date. Warnings, without changing figures: VAT of a supplier
  abroad or on a receipt in a foreign currency, without an ATU number (`isForeignVatSuspect`, also in the year checklist), a change of the Kleinunternehmer status (KZ 063), credit notes without a matched refund.
- **ZM:** per EU client UID, the sum of reverse-charge services, in the period of the service (`serviceDateOf`: end of the
  service period → its start → invoice date; credit notes by their own date).
- **EAR:** by payment date. Expenses grouped by category with an E1a suggestion. Costs are
  net of the Privatanteil (pro rata through partial payments); the Privatanteile (per category, plus the
  „AfA-Privatanteil (Anlagen)“ per asset) are listed separately, outside the Kennzahlen, and in the CSV. Expense
  lines with category `anlagen` are capitalized; instead the AfA of the year (KZ 9130) and the remaining book value of
  assets disposed in the year (scrapped → 9130, sold → 9210) come from the asset register (group "Anlagen",
  expandable; also in the CSV). Proceeds of asset sales are income under KZ 9060, see
  [Fixed assets](#fixed-assets--afa). A
  warning when an expense of the year has `anlagen` lines but no linked asset. Input VAT on assets stays deductible
  at once in the UVA.
- **Payments and credit notes on the cash basis** (EAR, Ist-UVA; `invoiceCashEvents` in `services/tax.ts`): an
  invoice, its credit notes, payments and refunds are walked through in date order. A payment takes its pro-rata slice,
  per VAT rate, of what is open on that day; a credit note reduces what is open from its date on. So a later credit note
  or payment never changes an earlier one (a filed quarter stays as filed), and the rest falls on later payments. What
  a credit note credits beyond the open amount counts at its refund, else at its date. If it settles the invoice but
  for another rate than the earlier part payment covered, the difference between the rates counts at the credit note's
  date with an amount of 0 (1.000 € at 20 % + 1.000 € at 10 %, 1.200 € received in December, the 10 % item credited in
  March: March gets +478,26 at 20 % and −521,74 at 10 %). Totals per rate are exactly invoice − credit notes.
  Marked paid by hand, the open rest counts as received (the dialog says how much if the bank covers only a part), and a
  refund matched afterwards changes nothing.
- **Supplier credits** (expenses with a negative total) work like expenses with the sign turned: received when marked paid,
  an inflow in the forecast until then, a negative open item in the EAR. The bank import can't match them (money coming in is
  only matched to invoices).
- **Gewinn laut EAR vs. steuerlicher Gewinn:** `EarReport.profitCents` = income − expenses. `corrections` = the
  profit-increasing (positive) or -decreasing (negative) corrections of E1a section 5, one row per KZ;
  `taxProfitCents` = after them. Shown on the page, in the CSV and in the assistant/MCP report.
  - Bewirtung: a category with `incomeTaxDeductibleBp` below 100 % (`bewirtung`, 50 %) stays in full in expenses and
    KZ 9200; the non-deductible half is the correction KZ 9280 (E1a 2025; Ausfüllhilfe Anm. 39/68; § 20 Abs 1 Z 3
    EStG). Base: the Betriebsausgabe, i.e. with non-deductible VAT, without the Privatanteil. Vorsteuer stays full.
  - `bewirtung_voll` „Bewirtung (100 %)“ is for meals without representation (own employees, part of the service
    sold; EStR Rz 4817/4819): KZ 9230, no correction. Receipt analysis never suggests it (not even from the supplier's
    history), the assistant only sets it when the user says so.
- CSV export for each report.

**Steuerstatus with valid-from dates** (`tax_status_periods`; `shared/tax-status.ts`, `services/tax-status.ts`,
changes in `services/tax-status-write.ts`,
`/api/tax-status`, Einstellungen → Belege → Umsatzsteuer → „Steuerstatus“):
- Kleinunternehmer yes/no and Soll/Ist, one row per change („ab 01.01.2026: Regelbesteuert, Soll“), each valid until
  the next one. The first row is „von Beginn an“ (`0001-01-01`); it can be edited but not deleted. One table instead
  of two histories: a row is the complete status, a lookup needs one search, and the list stays readable.
- Rules: unique dates; Soll/Ist may only change on the first day of a UVA period (else 422); Kleinunternehmer may
  change on any day (mid-year loss of the exemption).
- Reports load the history once (`loadTaxStatus` → `TaxStatusTimeline`) and ask it per date:
  - Revenue: by the invoice's issue date; a credit note follows its invoice, so a change neither drops nor doubles
    anything. **Known gap, Ist → Soll:** § 17 Abs 4 UStG taxes turnover from before the change that isn't paid yet in the
    first Voranmeldungszeitraum after it; nesev still counts such an invoice at its payment. `basisChangeWarnings`
    (`services/tax.ts`) names the invoices in the UVA of that period and the U 1 of that year (what is unpaid at its
    end), and in a later period that contains their payment. A change that isn't on 1 January is accepted at the start
    of any UVA period but gets a warning too. Soll → Ist needs nothing more (taxed at issue, not again at payment).
    The UVA's „Besteuerung“ line = status at the period's first day; `UvaReport.smallBusiness` = Kleinunternehmer on
    every day of the period; `required` = false only if nothing but exempt turnover is in it (then the „keine UVA
    nötig“ box).
  - Expenses by their Belegdatum: no Vorsteuer in the UVA while Kleinunternehmer, gross cost in the
    EAR/dashboard/BMD export, gross asset cost in the asset prefill. EAR: `gross` = Kleinunternehmer all year,
    `mixed` = part of the year; income counts gross when the invoice was issued as Kleinunternehmer.
  - Forecast: USt-Zahllast per UVA period unless Kleinunternehmer for the whole period, basis at the period start.
    Dashboard: the limit card for years with Kleinunternehmer days; `statusEndsOn` warns when the limit ends the
    exemption but the history still says Kleinunternehmer.
  - New documents (`documentDefaults`) use the status at the document date; the editor re-derives the tax mode when a
    changed date no longer fits it (toast).
- Today's status: `GET /api/settings` returns `smallBusiness`/`vatBasis` as the status valid today (derived).
  `PUT /api/settings` accepts them only unchanged; a change → 422 pointing to the Steuerstatus list. UI hints read
  today's status from there; reports (and the MCP/assistant tools built on them) never do.

**FinanzOnline upload files** (`services/tax-xml.ts`, `GET /api/tax/{uva,zm}.xml`, pre-check
`GET /api/tax/{uva,zm}/finanzonline`): XML for „Eingaben → Übermittlungen → Datei-Upload“ per the BMF XML
documentation for software vendors.
- U30 schema 07/2026 (the output never uses the 4,9 % KZ 124/125, so it also validates against the 01/2022 schema)
  and the ZM schema from 6.3.2025 (DREIECK/SOLEI = „J“, SUM_BGL in whole euros, may be negative).
- The BMF XSDs are not in the repo: bmf.gv.at content may be reprinted only non-commercially with attribution, which
  doesn't fit AGPL redistribution. `tax-xml.test.ts` downloads them on first run into
  `node_modules/.cache/nesev/finanzonline/` (or reads `NESEV_FINANZONLINE_XSD_DIR`) and validates with `xmllint`;
  offline or without xmllint the schema checks are skipped with a warning, except on CI (`CI` set): there they fail.
- FASTNR = 9 digits (FA-Nr + StNr) parsed from the Steuernummer („12 345/6789“, check digit not verified). Zero KZ
  are omitted (except KZ 000), only 063/067/090 may be negative; 095 and the tax columns are computed by FinanzOnline.
- Blocking checks (German, shown in the popover): missing/invalid Steuernummer, own UID for the ZM, unfinished
  period, > 5 years back, negative KZ, BMF plausibility sums (022+029+006+037 = 000−021−steuerfrei, 070/071/072…,
  066 ≤ 057), asset sales without VAT rate or payment date, ZM without lines, missing/AT/invalid client UIDs.
- Shared with the annual returns: `services/bmf-xml.ts` (elements, INFO_DATEN) and `services/vat-form.ts` (the Kennzahlen blocks and
  the sum checks that U30 and U1 have in common).
- The user uploads the file and checks the values; nesev transmits nothing.

## Filed periods (lock)
„Als abgegeben markieren“ (Steuern → UVA / ZM / Jahresabschluss) freezes the reported figures of a finished period in `tax_filings` and locks them. `services/tax-filings.ts`, `shared/tax-filings.ts`, `/api/tax-filings`, UI `features/tax/filing-panel.tsx`. nesev submits nothing itself.
- **The lock goes by effect, not by date.** `guardFilings(db, write)` runs the write in a transaction, computes the figures of every active filing before and after (`computeUva` / `computeZm` / `computeEar` + `computeYearEnd` + `computeU1`) and rolls back with a 409 (`FilingLockError`, German text naming the period and a changed figure) if one moved. Notes, receipt files, a payment that doesn't count under Soll etc. stay possible. Compared with the live figures before the write, so an existing deviation doesn't block other work; a write that restores the reported figures is allowed. Without active filings it costs one SELECT. Nested guards leave the check to the outermost.
- **One load per pass:** the reports take the database or a `TaxData` (`services/tax.ts`), which loads documents, payments, expenses, asset sales and the status on first use and keeps them. The lock creates one before the write and a new one after it, so its cost hardly grows with the number of filings (about 30 ms instead of 1.3 s for 122 filings over 1000 invoices and 1000 expenses). A `TaxData` never notices a write: create it for one pass of reading, never keep it across a write (another process may write too). What is derived from it is shared, so reports must not change it.
- **Where:** in the service functions (expenses create/update/paid/delete, `finalizeDocument`, `changeStatus`, PDF import and its undo, bank match/unmatch, and `tax-status-write.ts`, `settings-write.ts`, `client-write.ts`) and in the routes for assets, year-end answers and for the document status with `removeAllocations`. The `*-write.ts` modules are apart from the reads because the lock computes figures that need those reads (tax status, settings, clients); a guard in the reading module would be an import cycle. For the same reason `tax-answers.ts` (year-end answers) doesn't import the lock. An expense created without lines skips the guard: it is in no report. MCP, assistant and schedulers use the same functions. **A new write that can change UVA/ZM/EAR figures must go through `guardFilings`**; `tax-filings-coverage.test.ts` lists every mutating route as guarded or why it can't matter, fails for a new one, and checks that each guarded route calls a guard or a service function that does. Callers with files touch them after the guard, or clean up when it throws. A restore replaces the whole database including its filings.
- **Bank auto-match** never fails an import (`guardEach`: one transaction, a refused batch is rolled back to its savepoint and halved until only the refused matches are left out): matches that would change a filed period stay suggestions and are counted (`lockedMatches`; `locked` for POST /auto-match). A recurring invoice whose automatic finalize is refused stays a draft with the reason.
- **Filing:** the period must be over, not actively filed and not overlapping another active filing of its kind (month in a filed quarter). `filedOn` lies after the period, not in the future, not before the previous filing. A UVA remembers the option "EU services in KZ 000/021" and is always recomputed with it.
- **Only what was shown is frozen:** the page sends the figures it displays (`expected`, built by `uvaFigures` / `zmFigures` in `shared/tax-filings.ts` from the report; for the year the server sends them as `figures` of `GET /api/tax-years/:year`); if the server computes others, it answers 409 „Werte haben sich geändert, bitte neu prüfen.“ and the page refetches.
- **ZM next to the UVA:** EU services aren't in the UVA, so a filed UVA alone doesn't stop a backdated EU invoice. `finalizeWarnings` says so when the UVA of its period is filed and no ZM is (`openZmWarning`, by the date that counts for the ZM), and an empty ZM can be confirmed as „Keine ZM nötig“, which locks the period. The same hint reaches documents finalized without that dialog: `warnings` of a PDF import, `warning` of a generated recurring invoice (and `zmWarning` in its list, for those the scheduler made after the UVA was filed), `finalizeHints` of the MCP document tools, and the assistant's confirmation question.
- **„Korrigieren“** needs a reason and sets `reopenedAt`: the period is editable, the page shows reported vs. current per Kennzahl, filing again adds a row. Rows are never deleted. Filing or reopening can move **another** filing (the Gewinnfreibetrag to add back in KZ 9234 is the one the earlier year was filed with). That is never refused; `filingEffects` (`GET /api/tax-filings/effects`) does it in a transaction that is always rolled back, so both dialogs name the other filings before, and the result carries them as `affected`. If the figures of a filed period deviate without that (an update changed a calculation), the page shows a notice with the difference.
- **Figures** are flattened to sections of entries (key, label, cents) and only compared in sections the frozen row has. So a later version can add a section to kind `year` (as the Jahresabschluss did with `yearResult`, `yearE1a`, `yearCorrections`, `yearAllowances`, `yearAssets`, the U 1 with `u1` and the E 1 with `e1`: extend `yearFigures()`) without old filings looking changed; such old filings don't lock the new values either.
- **Answers** of kind `year` (`figures.answers`: income type, Branchenkennzahl, Mischbetrieb, business dates, method, waiver, Arbeitszimmer, § 109a income, number of employers) are frozen next to the amounts, with a value to compare and a German text to show; optional like the sections, and compared per key the filing has. Comparison rows for them carry `text` instead of cents. The yes/no questions about the E 1 file are left out: they are on no form nesev fills and can still be answered after filing.
- MCP `get_tax_report` returns the filing state (`filing`); no tool files or reopens.

## Jahresabschluss (year end)
`/tax?tab=year` – from the EAR to the taxable profit of the E1a. Rules, sources and open points: [tax-notes.md](tax-notes.md#year-end-jahresabschluss).

- **Parts:** `shared/tax-params.ts` (amounts, rates and limits per year, each with its source; `taxParams(year)` is `null` for a year without verified values, and nothing is taken from another year), `shared/schemas/tax-year.ts` (answers in `tax_years.data`; every field optional, missing = not answered; a PUT is a patch, `null` clears), `shared/year-end.ts` (`computeYearEnd(input)`, pure), `services/tax-answers.ts` (reads and writes the answers), `services/tax-years.ts` (loads EAR, answers, assets and earlier years), `/api/tax-years/:year`, UI `features/tax/year/` (one component per card, all fed by the same response).
- **Result** (`YearEndReport`): `result` is a `MethodOutcome` with income, expenses, corrections and allowances as rows (`kz`, `label`, `amountCents`), `profitCents` → `correctedProfitCents` → `taxProfitCents`; `comparison` holds the same for every method; `questions` (scope `e1a` = needed for the result, `compare`, `e1`), `blockers` (to be done by hand, e.g. Arbeitszimmer KZ 9275), `warnings`, `complete` (no `e1a` question and no blocker). `taxAdvice` is the Steuerberatung that becomes a Sonderausgabe next to a flat rate (for the E1). Corrections are signed, allowances unsigned (9221/9227 reduce, 9234 increases). An unsupported year gives `{supported: false, reason}`. Forms and exports read this result and don't compute anything themselves.
- **Order:** E1a section 4 (EAR + Arbeitsplatzpauschale, ergonomic furniture, half of the public transport pass) → section 5 (Investitionsfreibetrag 9276/9277/9344/9345, IFB taxed again 9337, Bewirtung 9280 …) → Gewinnfreibetrag on the corrected profit (9221, 9227; rounded down to the cent, `profitAllowance`), GFB taxed again 9234.
- **Unanswered questions** never raise a deduction: without answers there is no Arbeitsplatzpauschale, without the job's income only the small one, without the rate of the Basispauschalierung the lower one.
- **Allowances per asset** (`fixed_assets.allowance`: `ifb`, `ifb_eco`, `gfb`; rules in `shared/allowances.ts`): one per asset, claimed in the year of acquisition. Saving an asset that can't have it is a 422; what nesev can't check (car, software) is listed in the form. If the profit covers only part of the GFB, the earliest assets get it first; the part actually used per asset is in the register CSV and on the asset page (§ 10 Abs 7, § 11 Abs 6 EStG ask for it). A disposal within four years to the day taxes that part again; force majeure is an answer, forgotten when the disposal is undone or its kind or date changes. One function decides what the amount is (`allowanceOf` in `services/tax-years.ts` → `{cents, preliminary}` or unknown): the active filing of the year of acquisition (`yearAssets`), else computed, a GFB only if that year has revenue in nesev. Register and asset page show a preliminary amount (year not `complete`, or still running) as „vorläufig“; when a GFB is taxed again, a preliminary one is asked for instead. An entered amount (`recaptureIfbCents`/`recaptureGfbCents`) is the total for all assets of its kind, replaces the computed sum and only counts while something of its kind is taxed again.
- **Methods:** actual costs unless the user picks the Basispauschalierung; the Kleinunternehmerpauschalierung is only compared (needs form E1a-K). Eligibility comes with reasons; `null` = depends on something nesev doesn't know. The Vorsteuerpauschale is an information line; the UVA always uses the actual Vorsteuer.
- **Branchenkennzahl:** `shared/branches.ts` holds the official ÖNACE 2025 list (`BranchPicker`). New codes must be in it; an invalid stored one (ÖNACE 2008) becomes an open question.
- **Lock:** answers and allowances run through `guardFilings`. The year is marked as filed here, not on the EAR tab.

### Checklist
Card „Bereit für den Jahresabschluss?“ at the top of the page: `yearChecklist(db, year)` (`services/year-checklist.ts`), `GET /api/tax-years/:year/checklist`. An expense deducted twice (see Beilage E 1a) is a todo with links to both records; Kleinunternehmer get a hint from 80 % of the Erwerbsschwelle on. Items are `todo`, `info` or `ok`, each with links to the records; only `todo` counts as open. `info` is for what nesev can't decide (payments around New Year, months without records, possible GWG): nothing is moved or changed. An empty account gets no todos. Drafts dated in the year are an `info`, and so is furniture next to the Arbeitsplatzpauschale (`home-furniture`). A year without amounts (`taxParams` null) always has a `todo` with the reason. A new check is one more item there plus a link target in `checklist-card.tsx`. The state of the UVA periods comes from `uvaPeriods()` in `services/u1.ts`, shared with the U 1: a period is not needed when a Kleinunternehmer had only exempt turnover in it, or when it lies outside the business dates and has no records; an unfiled period without figures inside them is an `info` (`uva-empty`).

### Beilage E 1a
Card „Beilage E 1a“: everything to type into FinanzOnline in form order. Rules and open points: [tax-notes.md](tax-notes.md#beilage-e-1a).

- **Report:** `buildE1a()` (`shared/e1a-report.ts`, pure) turns the year-end result into an `E1aReport`: `header` (address, method, USt system, Branchenkennzahl, business year), `lines` (one per Kennzahl, 9040 and 9050 always) and `totals`, which FinanzOnline computes itself. `services/e1a.ts` loads the data and adds the records behind each Kennzahl, only where they add up to its amount (`computeEar(db, year, {sources: true})` lists the expenses per category).
- **Signs:** `amountCents` is what goes into the field: income, expenses, 9221, 9227 and 9234 without sign, corrections (section 5) with minus when they reduce the profit. `effect` says how it counts.
- **Checks:** `checkE1a()` follows the BMF „Prüfungen Jahreserklärung“ (page cited per check). `errors` are open questions or things the form refuses; whoever builds a file from this report must refuse while there are any. `warnings` don't block.
- **Deducted twice:** an expense whose lines left the category „Anlagegüter“ after its asset was made counts at once and through the AfA. `deductedTwice` (`shared/expenses.ts`) finds it, also for some of its lines when the assets cost exactly that much more than what is still capitalized; that is a guess, so it only warns. Without an asset with business share there is no AfA, and other differences (incidental costs, credits) are normal and not reported. The save isn't refused: the editor warns before, `EarReport.deductedTwice` in every year in which the expense or the AfA counts, and when no line is capitalized any more, it is an open error of the E 1a, so there is no E 1 file (not under the Basispauschalierung, where the AfA doesn't count).
- **§ 109a:** the answer `noticeIncomeCents` moves revenue from KZ 9040 to 9050; the profit stays the same.
- **API:** `GET /api/tax-years/:year/e1a`, `/e1a.csv`. There is no XML of its own: the E 1a is only accepted inside an E 1 (below). The E1a-K (Kleinunternehmerpauschalierung) isn't supported (`supported: false`).

### Umsatzsteuererklärung (U 1)
Card „Umsatzsteuererklärung (U 1)“ on the same page; it also works for years without year-end values. Rules and open points: [tax-notes.md](tax-notes.md#annual-vat-return-u-1).

- **Figures:** `computeU1(db, year)` (`services/u1.ts`) runs `computeUva` over the calendar year with `annual: true`. Different from adding up the UVAs: tax on the annual base (rounding), Kennzahlen may be negative (only KZ 000 and what the BMF rules refuse still go through KZ 090/067), credit notes for an earlier year's turnover count only with their tax in KZ 090, EU services never in 000/021. The file header lists each rule with its source. `required`/`reason`: a Kleinunternehmer needs no U 1 unless tax is owed, a credit results or the turnover is above the limit (§ 21 Abs 6 UStG); before 2025 it says that the limit was another one instead of deciding.
- **Comparison with the UVAs** (`reconciliation()`, pure part `reconcileU1` in `shared/u1.ts`): the frozen KZ 095 of the filed UVAs against the annual one, difference = Restschuld/Gutschrift. It is what was **reported, not paid**. Periods without filing are listed as gaps with their live value next to it, and the balance is then „vorläufig“. A filing in correction still counts (the tax office has those figures) but also makes it preliminary. Differences per Kennzahl are split exactly into reasons (not filed, changed since, EU option, offset credit notes, earlier year, rounding); one whose reasons cancel out isn't listed.
- **API:** `GET /api/tax-years/:year/u1`, `/u1.csv`, `/u1.xml`, pre-check `/u1/finanzonline` (`routes/u1.ts`).
- **XML:** `services/annual-xml.ts` builds the envelope of the BMF schema for annual returns (`JAHRESERKLAERUNG art="JAHR_ERKL"`, one `ERKLAERUNG` per form, 2025 and 2026) and its common checks; the E 1 uses it too. `u1XmlErrors` turns the BMF rules („Prüfungen Jahreserklärung“) into blocking German errors; an asset sale without a VAT rate blocks too, because its turnover is missing. The Kammerumlage is left out; the page says so for income from a trade.
- **Schema tests:** `services/test-annual-xsd.ts` works like the one for the UVA (download into `node_modules/.cache/nesev/finanzonline/`, skipped with a warning offline, failing on CI).
- **Filing:** the U 1 has no filing of its own; its Kennzahlen are section `u1` of kind `year` (empty when no U 1 is needed).

### Einkommensteuererklärung (E 1)

`src/shared/e1.ts` (`buildE1`, pure), `services/e1.ts` (view, checks and file), `routes/e1.ts`, card `year/e1-card.tsx`.

- **Scope:** one business (§ 22 or § 23), optionally employed in Austria. It fills two values of the E 1 itself: KZ 320 or KZ 330 (= the result of the E 1a, also when 0 or negative) and the number of employers (point 13.1, 0 = none; the Lohnzettel comes from the employer). Nothing else, and no tax is calculated.
- **Questions:** `E1_GATES` (further businesses, rent, foreign, capital and other income, loss carryforward, Absetzbeträge/Sonderausgaben/außergewöhnliche Belastungen/Werbungskosten) plus `employers`, stored in `tax_years` through `PUT /api/tax-years/:year`. Unanswered (`undefined`) is open and blocks, „Ja“ is unsupported and blocks with a reason; the values stay visible for typing. The checklist lists open ones as a hint.
- **File:** one `ERKLAERUNG art="E1"` with the E 1a inside (`EINZELUNTERNEHMER`), order from `E1A_XML_BLOCKS`. `e1XmlErrors` blocks on open questions, any error of the E 1a, and what the schema refuses in the address (street over 37 characters or with other characters, place over 40, characters outside Latin-1, address outside Austria). An incomplete asset sale is an open point of the E 1a, because its proceeds are missing. A business that ended before 31 December gets no file (KZ 9010/9020/9021 are missing, `businessClosedText`); the values stay visible with a hint on both cards. The pre-check repeats the warnings of the EAR and the year-end result (`e1FileWarnings`). The route sends ISO-8859-1 bytes, because the address has umlauts.
- **Check:** `bmfE1aResult` is the BMF formula for KZ 320/330, written independently of the year-end result. A difference, or a Kennzahl without a place in the file, blocks. A new Kennzahl in `E1A_LABELS` therefore needs an entry in `E1A_XML_BLOCKS` and in the formula (a test fails otherwise).
- **API:** `GET /api/tax-years/:year/e1`, `/e1/finanzonline` (errors, warnings), `/e1.xml` (422 while something is open). With the Kleinunternehmerpauschalierung (E1a-K) there is no E 1 (`supported: false`).
- **Filing:** part of kind `year` like the U 1: section `e1` (KZ 320 or 330) and the answer `employers`. The yes/no questions are not frozen; the filing dialog names an open `employers`.

## Fixed assets / AfA
`/assets` – a helper, not tax advice.

- `fixed_assets`, numbered `AV-0001`. Math in `src/shared/assets.ts` (pure, cents), shared by the server and the
  form's live preview.
- Straight-line AfA: annual = cost / useful life (rounded). Halbjahresregel: in service ≤ 30.6. → full AfA in the
  first year, otherwise half plus one extra year with the rest. The last year takes the remainder, so the AfA sums
  to the cost exactly. Cost = net + non-deductible VAT (Kleinunternehmer: gross).
- **Disposal** („Ausscheiden“, `disposalKind`): AfA of the disposal year (in full after more than six months of use
  in that year, counted from 1 January or the later in-service date, otherwise half: § 7 Abs 2 EStG) plus the remaining
  book value: *verkauft* → KZ 9210, *verschrottet/zerstört* → KZ 9130 (Ausfüllhilfe Anm. 40).
  Editable afterwards; undo clears every disposal field. A private withdrawal (Entnahme) isn't supported (hint in the
  dialog).
- **Gebraucht / Freibetrag:** `isUsed` and `allowance` (Investitionsfreibetrag or investitionsbedingter Gewinnfreibetrag), see
  [Jahresabschluss](#jahresabschluss-year-end). The AfA doesn't depend on them.
- **Proceeds of a sale** (`services/asset-sales.ts`; `assetDisposalSchema` checks the combinations): either – or
  - *linked nesev invoice* (`disposalDocumentId`, finalized; EU reverse-charge and third-country invoices are
    refused, a sale of goods abroad isn't modelled): `disposalProceedsCents` = the asset's net part; the sum
    over all assets linked to an invoice can't exceed its net. UVA, dashboard and payments are the invoice's; the EAR
    moves the asset's part from KZ 9040 to 9060, pro rata of the net on every payment and on its credit notes
    (cumulative rounding, so full payment gives exactly the proceeds). A credit note that only corrects other items
    also takes its share: it shifts amounts between the two KZ, never the profit.
  - *without invoice*: net proceeds, VAT rate (20/13/10/0 %; Kleinunternehmer at the disposal date: only 0 %) and
    payment date (empty = open). EAR: KZ 9060 at the payment date (monthly figures, CSV too), open ones under
    „Offene Posten“. UVA: KZ 000 + rate KZ (Kleinunternehmer 000/016; 0 % otherwise „nicht zugeordnet“), at the
    disposal (Soll; at the payment if that came first, § 19 Abs 2 Z 1 lit a UStG) or the payment (Ist), Steuerstatus
    at the disposal date. `UvaSource.kind` = "asset" links to the asset.
  - Dashboard: revenue includes sales without invoice at the disposal date (the write-off is in the expenses).
    Forecast: their VAT via `computeUva`; the open payment itself isn't projected (no due date), and it can't be
    matched with a bank transaction. Kleinunternehmer limit: asset sales are Hilfsgeschäfte and don't count (§ 6 Abs 1
    Z 27 UStG), also not the asset's part of a linked invoice. Accountant export: a row in the generic CSV; the BMD
    file has no mapping for them, so the summary warns (also for linked invoices, which sit on the normal account).
  - A sale without VAT rate and invoice (recorded before nesev asked for them, or the linked imported invoice was
    removed) counts nowhere; asset, register, EAR and UVA say „Zahlungsdatum/USt-Satz fehlt“ with a link.
- **Betrieblicher Anteil** (`fixed_assets.businessShareBp`, „Betrieblich (%)“, default 100 %, prefilled from the
  expense's `anlagen` lines, cost-weighted if they differ): the schedule and book values run on the full cost; the
  Betriebsausgabe is round(AfA × s) (monthly figures with cumulative rounding). The disposal isn't scaled
  (`businessDisposalOf`, EStR 2000 Rz 479/480): from 50 % on, proceeds and remaining book value count in full (exactly
  50 % with a warning, it's the taxpayer's choice); below, neither counts in the EAR and a warning says so. The UVA
  takes the VAT on the full proceeds either way. Detail, AfA plan, register, CSV and the EAR (with a note per asset) show the full,
  business and private AfA. Laptop 1.500 € + 300 € USt at 70 %, 3 years: Vorsteuer 210, AfA 500/year → 350
  Betriebsausgabe, 150 privat.
- Useful-life suggestions (Computer 3, Smartphone 3, Software 4, Büromöbel 10, Maschinen 8, PKW 8 = § 8 Abs 6
  minimum); free input 1–50.
- Register per year (book value 1.1., AfA, write-off, book value 31.12., totals, CSV), detail with schedule and link
  to the source expense; edit / Ausscheiden / delete. A chart shows additions (by Inbetriebnahme) and AfA per
  half-year (`halfYearAfa`: regular AfA split evenly, except a first year in service in H2, which goes all into H2;
  a write-off in the half of the disposal date).
- Expense editor: a line with category `anlagen` shows "Im Anlagenverzeichnis anlegen" (prefilled from the expense's
  `anlagen` lines, minus assets already linked) or links to the linked assets.

## Bank
- **Import:** camt.053/052/054 and CSV.
  - Tested against fixtures: camt, N26, Revolut, Wise.
  - Presets for George, ELBA, BAWAG and Revolut Business exist but are not yet verified against real exports.
  - Everything else goes through a generic column mapper, remembered per account.
  - Duplicates are skipped via a hash, there's a preview before committing, and an import can be undone.
  - Parser fixtures (`src/server/lib/bank-parsers/fixtures/**`) are byte-exact (CRLF, Windows-1252) via
    `.gitattributes`.
- **Matching:** the invoice number in the payment text, exact amount, IBAN learned per client or supplier, name
  similarity.
  - Numbers are compared with each open invoice's real number in any format and spelling (configured patterns and
    imported numbers: RE-16/2026 ↔ „RE 16 2026“, „Rechnung 16/2026“, „RE162026“). An invoice word (Rechnung,
    Rechnungs-Nr., RE, RG, INV) in place of the prefix counts as a full hit; a generic „Nr.“ only after such a word,
    so „Kunden-Nr. 123“ never names an imported invoice „123“. Without a prefix it's a weak signal: year first
    („2026-1“, „2026/12“) always, otherwise only ≥ 6 digits that don't read as month/year („12/2026“). A number
    behind another prefix (MA, AN, …) doesn't count; reminder numbers only with their own prefix.
  - Auto-apply per account: off, safe (default) or aggressive, and only when exactly one candidate qualifies.
    Everything else is a one-click suggestion.
  - Split and partial payments are supported. A covered invoice becomes paid with the booking date; unmatching
    reverts that.
  - Expenses in a foreign currency without a euro amount: suggested by supplier name / IBAN / invoice number plus a
    plausible rate (closest rate known from another expense within half a year ± 12 %, else the range of the currency)
    and the date. Rate and date alone are no suggestion; never auto-applied. Confirming writes the allocated amount into
    the expense as the amount payable (`setEuroAmount` in `services/expense-lines.ts`; on the first line, which the UI
    says if there are several) and the booking date into `paidAt`, unless a date was entered by hand (reports count
    the bookings anyway). A draft without lines gets VAT only where the recipient owes it.
    - `bank_matches.setsAmount` marks such a match. Removing it takes its share of the amount back, unless the amount was
      changed since (`euroFromBank`). A payment date by hand stays, except one equal to the booking date: the two can't
      be told apart.
    - A further booking (instalment, fee) can be added to an amount that came from the bank: found only by searching in the
      manual dialog, never suggested or automatic, never for a typed amount. Lines grow in proportion.
    - Matched before its currency was entered: once its euros are emptied, the allocated sum becomes the euro amount
      (`takeMatchedAmount`, called by `updateExpense`).
    - `Suggestion.hints` say what to check (treatment „Inland“, several lines); a rate outside the currency's range has to
      be confirmed in the UI.
- **Payment status of invoices** (`settleInvoice` in `services/documents.ts`):
  - An invoice is paid once finalized credit notes plus bank allocations cover its gross. Finalizing a credit note
    checks this too: paidAt = the later of its issue date and the last payment. A payment marked by hand is never
    moved or reverted automatically.
  - "Zahlung zurücksetzen" on an invoice with bank allocations returns 409 unless `removeAllocations: true` is sent;
    the UI asks "Zuordnungen ebenfalls entfernen?" and the transactions become open again.
  - Lists show "teilbezahlt" and the open amount. An invoice with nothing left to pay is never overdue or open
    (dashboard, reminders, forecast).
  - Paid via credit note ≠ cash received: Istbesteuerung/EAR count no payment for it, and the dashboard's "Bezahlt"
    uses gross − credit notes.

## Frontend SDK
- `src/web/sdk/`: one typed `hc` client per route module (typed only against that module, which keeps editor type
  checking light), `<resource>Api` functions, consistently named types (`Client`, `DocumentListItem`,
  `ExpenseInput`, …), query options + mutation hooks, a central query-key factory (`keys.ts`) and a cross-resource
  invalidation map (`invalidate.ts`). For example, a bank match refreshes bank, documents, expenses, dashboard,
  forecast, reminders and tax.
- Features call the API only through `@/sdk`; new endpoints get added there. Details in
  [CONVENTIONS.md](../CONVENTIONS.md#calling-the-api-web).

## Search & shortcuts
- **⌘K / Ctrl+K** (or `/`, or „Suchen …“ in the sidebar) opens the command palette (`features/search/`, cmdk with
  `shouldFilter={false}`). Empty query: recently opened entries (localStorage `nesev.search.recent`, max 8), create
  actions, pages. Typing filters pages/actions client-side and queries `GET /api/search?q=&limit=` (debounced 150 ms).
- **Server** (`services/search.ts`): grouped results (default 6 per group) for clients, invoices, offers, credit
  notes, reminders, recurring invoices, expenses, Fixkosten, assets and articles, each with `label`/`sublabel`/`meta`
  and the frontend `path`.
  - Text: escaped LIKE over a folded form (lower-case, umlauts/ß/some accents, plus an "ae/oe/ue" variant, so
    Müller = Mueller = muller). The fold is nested `replace()` calls; SQLite's parser overflows at ~28 levels, so keep
    the pair list short.
  - Numbers in any spelling: `RE-2026-0012`, `RE-2026-12`, `2026-0012`, `re12`, `12` (any year), plus the configured
    formats (`RE-16/2026`, `16/2026`, `RE 16 2026`, `RE-16`, two-digit years); any number typed exactly (also imported
    shapes like `2026-015`) is an exact hit. A prefix (RE/AN/GS/MA/ER/K/A/AV) limits the number match to that type;
    letters count as a prefix only when they are such a prefix or the lead of a configured format, so „Mai 2026“ or
    „kfz 2026“ are words. A number/amount query without a hit as a whole is also tried word by word (all words). Documents also match the live and the snapshot
    client name; reminders their invoice number.
  - Amounts (`1.234,56`, `1234.56`, `500 €`) match gross/net (documents, expenses), the payment (Fixkosten) or the
    cost (assets).
  - Ranking: exact number → number of any year → amount → text, then newest; groups with a number/amount hit first.
- **Shortcuts** (`use-global-shortcuts.ts`, ignored while typing, while a dialog/menu is open and when a page already
  handled the key): `?` overview, `/` search, `g` + letter go to a page, `n` + letter create. The map lives in
  `features/search/commands.ts` and the overview reads it.

## Guided tour
`features/tour/`: a first-run tour with a dimmed overlay and a spotlight on one part of the shell (elements with
`data-tour="…"`) and a card explaining what lives there. A step whose target isn't on screen is skipped; it opens
the sidebar group it points at and never navigates. Starts once per browser (localStorage `nesev.tour`, not on the
template designer); restart via the ? button next to „Einstellungen“, „Rundgang starten“ in the command palette or
the link on the empty dashboard.

## Data, export & backups
- The data dir (see [above](#server-data-dir-and-first-start)) holds `nesev.db` (SQLite, WAL), `pdfs/` (frozen PDFs),
  `receipts/` (by year, plus `inbox/` and `mails/`), `imports/` (staged PDFs of the invoice import; in backups and restore), `assets/` (logo, letterhead), `backups/` and `bin/` (helpers compiled on first
  use, e.g. the Apple Vision OCR helper).
- Every DB transaction is `BEGIN IMMEDIATE` (default in `db/client.ts`) with WAL + `busy_timeout`, so the MCP process
  can write concurrently. Migrations run when the server (or MCP server) opens the DB.
- Daily automatic DB snapshot to `backups/` (newest 14 kept, database only – the UI says so), plus a manual backup ZIP
  (DB snapshot + assets + PDFs + receipts), streamed with fflate.
- **Before migrations** (`db/migration-state.ts`, `runMigrations(db, { backupDir })`): an existing DB with pending
  migrations gets a `VACUUM INTO` snapshot `backups/pre-migration-<stamp>.db` (newest 5 kept, ignored by the daily
  pruning); no snapshot, no migration. Applied migrations unknown to this version (a newer nesev) → refuse to start.
- **Restore** (`services/restore.ts`, no `lib/paths`/DB import; data dir as a parameter): `inspectBackupZip` validates
  a backup ZIP or bare `.db` (own central-directory reader: no absolute/`..`/duplicate paths, sizes and CRC checked
  while streaming, limits, SQLite + `__drizzle_migrations`, not newer than this version). The app stages it in
  `<data>/restore-pending/` (READY marker last, atomic rename), the user confirms, and `applyPendingRestore` runs in
  `index.ts` before the DB opens: current data → `backups/before-restore-<stamp>/`, staged files in, journaled in
  `APPLYING.json` so a crash resumes. Unconfirmed staged restores are discarded at start. `POST /api/export/restart`
  exits with 75 only under the service (`NESEV_SERVICE=1`, the unit restarts it).
- **Finalize needs the seller** (`src/shared/seller.ts`): name or owner, street, PLZ, city; else 422 (documents and
  reminders). Tests that finalize call `seedSeller(db)` (`services/test-seller.ts`).
- Missing frozen PDFs are re-frozen at startup (`services/pdf-refreeze.ts`).
- CSV exports (BOM, `;`, decimal comma) and a ZIP with all PDFs for a period.
- **Accountant export** (`services/export-accounting.ts`, `/api/export/accounting/{summary,bmd.csv,belege.csv}`,
  `/api/export/accounting.zip`, mapping `GET/PUT /api/export/accounting-settings` → `settings.accountingExport`,
  shape and EKR defaults in `src/shared/accounting-export.ts`). Best effort after public BMD interface descriptions
  (BMD 5.5 pr08 guide by simplesoft, dvo „BuErf-Import“ manual 2021); **not tested against BMD**:
  - BMD CSV (`satzart;konto;gkonto;belegnr;belegdatum;buchsymbol;buchcode;prozent;steuercode;betrag;steuer;text;extbelegnr;uidnr;gegenbuchkz;verbuchkz;dokument`):
    konto = Erlös/Aufwand/Anlage, gkonto = Debitor (Sammelkonto or base + client number) / Kreditor (Sammelkonto);
    betrag net, signed (revenue Haben −, credit notes and expenses Soll +), steuer separate with the same sign,
    self-assessed tax opposite. One line per document tax rate and per expense line; partly deductible Vorsteuer is
    split into a line with code 2 and a gross line without tax.
  - Steuercodes: 1 USt, 2 VSt, 77 EU-Leistung, 16 Kleinunternehmer, 79/78 RC EU, 19/18 RC Drittland, 9/8 ig. Erwerb,
    34 EUSt, 81 Drittland-Erlös (nicht steuerbar), empty = ohne USt.
  - belegnr = digits of the number (RE-2026-0042 → 20260042, RE-16/2026 → 162026; credit notes use symbol GU by default, or a leading 9
    when they share the invoice symbol); the full number is `extbelegnr` (OP-Nummer) and names the file in
    `dokument`. Optional bank payments (BK, matched bank transactions). Windows-1252 (default) or UTF-8, CRLF,
    TT.MM.JJJJ, decimal comma; text sanitized (no `;`/quotes), ≤ 60 chars.
  - Generic CSV without accounts (RZL/Excel): a row per document rate / expense line / payment.
  - ZIP streamed one file at a time: LIESMICH.txt, both CSVs, `belege/<Belegnr>.<ext>` (frozen PDFs, missing ones
    rendered; expense receipts by attachment). An expense without attachment but with linked mails gets all of them
    (`<Belegnr>.eml`, `<Belegnr>_2.eml`, …); the CSVs name the first.
  - Expenses by Belegdatum; `anlagen` lines go to the asset account (AfA is the accountant's).
  - Privatanteil: the private part of an expense line goes gross, without tax, to the Privatkonto
    (`privateAccount`, default 9600, Export → Kontenzuordnung); for RC / ig. Erwerb with its share of the owed tax
    under the ohne-VSt code. The private VAT of an `anlagen` line is moved from the asset account to the Privatkonto.
    The generic CSV has a „Privatanteil“ column.

## Update hint
`services/update-check.ts`, `GET/PUT /api/update`: the only request nesev makes on its own, unless
[receipts by mail](#expenses-ausgaben) are set up. When the web app asks (not at startup, so tests and scripts never hit
the network), the server reads `releases/latest` from the GitHub API at most once a day (an hour after an error),
compares its tag with `VERSION` (`src/cli/version.ts`) and flags it as a security release when the notes mention "security"/`GHSA-`. On by default; `updateCheck` in the per-user config file (setup
checkbox, switch under Export & Backup), `NESEV_UPDATE_CHECK=0` turns it off and locks the switch. The sidebar shows a
dismissible card (per version; security updates come back) with `nesev update` or the git commands for a checkout;
in the desktop app (`install: "desktop"`, from `NESEV_SHELL=desktop`) a link to download the new app from the
release page. `nesev update`, `uninstall` and `service install` refuse to run from inside an `.app` bundle.

## Security
Details and the threat model are in [SECURITY.md](../SECURITY.md). In code:
- `lib/origin-guard.ts`: loopback `Host` only (against DNS rebinding), no foreign `Origin` / cross-site writes;
  `NESEV_ALLOWED_HOSTS` adds hostnames.
- `lib/security-headers.ts`: CSP for the SPA, nosniff, frame-ancestors. Files from the data dir are served with
  nosniff and SVG/XML/HTML/EML sandboxed; logo type sniffed from content and SVGs with scripts/external references
  refused.
- CSV/BMD text cells neutralised against formula injection, body limits on uploads, capped inflate for embedded
  e-invoice files.
- `lib/mail-html.ts`, `lib/secret-store.ts`: stored mails in a sandbox without scripts and requests, the IMAP password
  only in the system's password store (see [Expenses](#expenses-ausgaben)).

## Background service (macOS, Linux)
The binary installs it with `nesev service install` (`src/cli/service.ts`, shared with the checkout installer):
launchd agent on macOS, systemd user unit on Linux (`Restart=always`), both with `NESEV_SERVICE=1`. From a checkout,
`bun run service:install [--port 3998] [--skip-build]` (`scripts/service.ts`) builds the SPA and, on macOS, writes
`~/Library/LaunchAgents/at.nesev.plist` (label `at.nesev`: `bun src/server/index.ts` with NODE_ENV=production, PORT,
PATH = bun dir + Homebrew + system, NESEV_DATA_DIR if set at install time; WorkingDirectory = the checkout; RunAtLoad,
KeepAlive) and loads it with `launchctl bootstrap`. Logs: `~/Library/Logs/nesev/nesev.log` / `nesev.err.log`.
`service:status` shows state/PID and pings the port, `service:uninstall` boots it out and removes the plist.
`--dry-run` writes the plist to a temp dir and runs `plutil -lint` only. Stop a dev server on the same port first;
after code updates rerun `service:install` (rebuilds and restarts).

## Desktop app (macOS)
A thin [Tauri v2](https://v2.tauri.app) shell in `desktop/` (details, build and test hooks:
[desktop/README.md](../desktop/README.md)). It bundles the release binary as a sidecar, runs `nesev desktop` and
shows the web UI in WKWebView. macOS only (Apple Silicon and Intel), ad-hoc signed (no Apple Developer ID, not
notarized). The release workflow attaches a DMG per architecture plus the updater files (see
[releasing.md](releasing.md)); locally, `bun run desktop:build` writes the `.app` and `.dmg` to
`desktop/src-tauri/target/release/bundle/`.
- **`nesev desktop [--port N]`** (`src/cli/main.ts`, not in the help) sets `NESEV_SHELL=desktop` and starts like
  `nesev start` on 127.0.0.1:**3997**, so the webview's localStorage (theme, filters; kept per origin incl. port)
  survives restarts. If 3997 is taken it takes a free port and remembers it as `desktopPort` in the per-user config
  file (written only then), tried first next time, then 3997 again (back on 3997 the remembered port is dropped);
  `--port 0` = any free port, nothing remembered. `NESEV_DESKTOP_PORT` makes the shell pass `--port`.
- **Protocol on stdout:** exactly one line, `NESEV_READY {"url","pid","attached","setup"}` once it serves (setup =
  first-start setup), `NESEV_READY {…,"attached":true}` + exit 0 when another live nesev owns the data dir (the app
  loads that URL and never stops that server; it watches it and starts its own sidecar once it is gone), or `NESEV_ERROR {"message"}` + exit 1 (German message). Other output
  is free-form; the shell logs it to `~/Library/Logs/app.nesev.desktop/nesev.log`.
- **Lifetime:** the shell keeps the sidecar's stdin open; EOF (app quit or killed) shuts the server down like
  SIGTERM (llama-server child stopped, `server.json` removed). Bun's `process.stdin` never reports EOF for a FIFO on
  macOS, so the watcher reads fd 0 directly. On quit the shell closes stdin, then sends SIGTERM after 2 s and SIGKILL
  after 5 s, only to its own child.
- **Shell:** cwd = `~/Library/Application Support/app.nesev.desktop` (window state and zoom only), PATH extended by
  `/opt/homebrew/bin:/usr/local/bin` for llama-server. Other origins and `target=_blank` to them open in the default
  browser, same-origin popups (PDF previews) in an app window, downloads go to ~/Downloads with an in-page notice.
  The web UI has no IPC access. WKWebView shows no `window.confirm`/`alert`/`prompt` (confirm returns false), so the
  web app uses its own dialogs (`UnsavedChangesGuard`, AlertDialog) only. WKWebView has no `beforeunload` prompt
  either, so the shell asks itself before reload (⌘R), closing the main window and quit (⌘Q): it dispatches a
  synthetic cancelable `beforeunload` in the page (twice, for TanStack's ignore-next flag) and shows a native
  „Ungespeicherte Änderungen verwerfen?“ sheet if it was prevented; no answer within 1 s → proceed.
- **Updates** (`desktop/src-tauri/src/updater.rs`, tauri-plugin-updater): the shell doesn't ask GitHub itself. A
  minute after start and every 4 h it asks its server's `/api/update` (the daily check, so the user's setting and
  `NESEV_UPDATE_CHECK=0` apply); only when that reports a newer version does it read
  `releases/latest/download/latest.json` and offer it („nesev X ist verfügbar.“, Jetzt aktualisieren / Später). The
  app menu's „Nach Updates suchen …“ checks directly. In the web UI, the update hint shows „Jetzt aktualisieren“
  (`nesev-desktop://update`, intercepted by the shell) only inside the app (`window.__NESEV_DESKTOP__`, set by an
  initialization script; no IPC). Install: unsaved-changes question, download with progress notice, minisign
  signature check against the pubkey in `tauri.conf.json`, server stopped via stdin EOF, bundle replaced in place,
  restart. An update downloaded this way isn't quarantined, so Gatekeeper doesn't ask again; the folder holding the
  app must be writable. The test build has no updater.
- **Data:** resolved like every server (`NESEV_DATA_DIR` > config file > setup); app and CLI/service share one
  folder and the lock. Started from Finder the app has no env vars, so it uses the per-user config file.
- **Test version:** `bun run desktop:build -- --test [--install]` builds „nesev Test.app“ (identifier
  `app.nesev.desktop.test`, TEST icon, port 3996) with its own data and config folder under
  `~/Library/Application Support/nesev Test` fixed in its Info.plist (`LSEnvironment`), seeded with demo data; a test
  build refuses to start without them. `--install` replaces only `/Applications/nesev Test.app`.

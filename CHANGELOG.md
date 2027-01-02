# Changelog

All notable changes to nesev are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor versions may contain breaking changes;
they are called out here, and database migrations always run automatically on start.

## [Unreleased]

## [0.3.1] – 2027-01-02

A fix for entering last year's receipts. No database migration.

### Fixed

- **Expense numbers of last year's receipts:** a receipt from the Belege-Eingang, a mail or a dropped file got its number
  (`ER-…`) on creation, in the current year, so receipts of 2026 entered in January 2027 became `ER-2027-…` and kept that
  after the date was corrected. An expense now gets its number when its first Position is saved, in the year of its
  Belegdatum; until then the list shows „Entwurf“. Drafts without Positionen that already have a number get a new one if
  you move them to another year; completed expenses keep theirs.

## [0.3.0] – 2027-01-02

Receipts by e-mail, receipts in a foreign currency, and a more reliable Belegerkennung. Database migrations 0017 to 0020
run automatically on start (a snapshot is written first).

### Added

- **Rechnungen per E-Mail** (Einstellungen → Belegerkennung): nesev reads one folder of your mailbox (IMAP) every 15
  minutes and puts attached receipts into the Belege-Eingang, also those in forwarded mails. It only reads: nothing in
  the mailbox is marked as read, moved or deleted. The password is kept in your system's password store. Off until you
  set it up; nothing is analysed or booked automatically.
- **Mails prüfen:** mails without a receipt, or with something nesev couldn't take, are listed in the Belege-Eingang
  with the reason.
- **Mail as receipt:** nesev keeps a copy of the mail with each receipt („Mail anzeigen“). If the invoice is in the mail
  text, „Ausgabe aus Mail anlegen“ creates an expense with the mail as its receipt, and the Belegerkennung fills in
  amount and position from the text; you check and save. The accountant export then contains the mail (`.eml`).
- **Verlauf** in the Belege-Eingang: what became of receipts and mails, with a link to the expense.
- **Rechnung fehlt:** nesev notices when a mail only confirms an order or a payment and the invoice has to be fetched from
  the supplier's website. You can upload the invoice right there; until then the expense is marked, and the UVA and the
  Jahresabschluss remind you. „Mail reicht als Beleg“ removes the mark.
- Several receipts from one mail are shown together, as they may be about the same payment (invoice and payment receipt).
- **Rechnungen in Fremdwährung:** an expense keeps the amount on the invoice (e.g. 0,57 USD) and shows „Euro-Betrag
  fehlt“ until the euros are known. Bank suggests the matching transaction by supplier, date and a plausible exchange
  rate; when you confirm, nesev enters the euro amount and the payment date and shows the rate. You can also type the
  euro amount in. Never matched automatically, and no exchange rates are loaded from the internet. UVA, EAR,
  Jahresabschluss and the accountant export name the expenses that still lack their euro amount. If the foreign amount
  was entered as euros before, „Euro-Betrag leeren“ corrects it, also if the transaction is already matched. Further
  instalments or fees can be added by searching for the expense in the manual matching. A new VAT treatment keeps the
  amount debited. nesev points out a VAT treatment to check, an unusual exchange rate, and euros that look unconverted.

### Changed

- Belegerkennung: amounts in a foreign currency can no longer be taken over as euros. For suppliers outside the EU that
  charge no VAT it suggests Reverse Charge, but not for travel, food, fuel and insurance.
- More countries to choose from for suppliers and clients (e.g. Kanada, Panama, Singapur).
- Reverse Charge with 0 % VAT: the expense and the UVA point out that the recipient owes the tax, with a button that
  enters 20 %, and when „ohne USt“ fits instead (e.g. a hotel abroad).
- An open expense shows the payment date set by a bank match at once. Before, saving could write the old values back.
- Belegerkennung: the expense itself no longer counts as an earlier expense of the supplier, and a refund period is no
  longer taken for the due date.
- Belege-Eingang: „Jetzt prüfen“ checks the folder and the mailbox, and the count in the sidebar includes mails to check.
- **After updating, restart Claude Desktop and other MCP clients.** With an MCP server still running the old version,
  an expense created from the Belege-Eingang loses the link to its mail.

### Fixed

- Belegerkennung and invoice import: several amounts with the same tax rate are added up instead of dropped. A receipt
  without VAT is entered including the insurance tax.
- Belegerkennung: fewer wrong suggestions: dates are no longer read as amounts, exchange or guarantee periods not as due
  date, your own company name doesn't decide the category, and hotels and Reverse Charge suppliers are recognised.
- Assistant: it no longer suggests deleting a finalized invoice in the web app (only a Gutschrift corrects it).
- Assistant and MCP: invoices and expenses marked as paid by hand no longer count as open.
- Assistant and MCP: asked about a past year, today's open and overdue invoices are no longer listed among its figures.
- Belege-Eingang: a receipt whose expense you deleted can be uploaded or dropped into the folder again. Until now it was
  refused as „bereits als Ausgabe übernommen“.
- Belege-Eingang: a double click on „Verwerfen“ or „Als Ausgabe anlegen“ no longer hits the next receipt too.

## [0.2.0] – 2026-12-24

Year-end tax returns and a lock for filed periods. **Some figures of past periods change** (see Changed and Fixed): make
a backup before updating, then compare the years and UVAs you already filed.

### Added

- **Abgegebene Zeiträume sperren:** mark a UVA, ZM or year as filed; the reported figures are frozen. Any change that
  would alter them (expenses, invoices, bank, assets, Steuerstatus, assistant) is refused until you reopen the period
  with „Korrigieren“ and a reason. nesev then shows reported vs. current values for the corrected filing.
- **Anlagen verkaufen:** a disposal is „verkauft“ or „verschrottet/zerstört“. For sales, link the nesev invoice or
  enter proceeds, VAT rate and payment date; the proceeds count in the EAR (KZ 9060) and the UVA.
- **Jahresabschluss** (Steuern → Jahresabschluss): questions about the year, then Arbeitsplatzpauschale,
  Investitionsfreibetrag, Gewinnfreibetrag (incl. recapture when an asset is sold within four years) and the taxable
  profit with its E1a Kennzahlen, for 2025 and 2026. Compares actual costs with the Basispauschalierung and the
  Kleinunternehmerpauschalierung. Assets can be marked as used and carry an allowance.
- **U1 (annual VAT return):** all Kennzahlen for the year, compared with the filed UVAs (Restschuld or Gutschrift, and
  why a figure differs), plus the XML file for FinanzOnline. VAT of credit notes for earlier years goes to KZ 090.
- **E1a:** the form in its official order with a copy button per Kennzahl, as CSV and with the records behind each
  figure. FinanzOnline takes it only as part of the E1, so there is no E1a file.
- **E1 (income tax return) for the simple case:** one business, optionally plus an Austrian job. Questions decide whether
  the case is covered; if so, nesev writes the XML file for FinanzOnline with the E1a inside. Family, other income and
  deductions are not covered, and nesev doesn't calculate the tax. Run a Testübermittlung first.
- **Year-end checklist:** missing UVAs and ZMs, receipts, unmatched bank transactions, drafts, payments around New Year.
- **Warning when an asset is deducted twice:** if you change an expense from „Anlagegüter“ to another category while its
  asset still exists, the cost counted at once and through the AfA. The editor, EAR, checklist and assistant now say so, and
  the E1 file is blocked until it is fixed. If only part of a receipt seems affected, it is just a warning.
- Filing or reopening a year shows which other filed returns change with it, before you confirm.
- Kleinunternehmer: hint on the Erwerbsschwelle (11.000 €) for goods from other EU countries.
- Switching from Ist to Soll with open invoices now warns: nesev doesn't move their VAT to the first period after the
  change (§ 17 Abs. 4 UStG).
- Category „Bewirtung (100 %)“ for meals that are fully deductible (e.g. working meals with own employees).

### Changed

- **Bewirtung (50 %):** the non-deductible half is now a correction (KZ 9280); the EAR shows the profit before and
  after corrections. **Past years change too.**
- The remaining book value of sold assets is in KZ 9210 (scrapped: 9130). In the year of disposal only half the AfA
  is taken for up to six months of use (§ 7 Abs. 2 EStG). With mixed use the 50 % line decides whether the sale counts.
- With mixed use, sold and scrapped assets are treated differently than before. **Compare the EAR of years you already
  filed**, especially with sold or scrapped assets, Bewirtung or supplier credits.
- „Instandhaltung & Reparaturen“ goes to KZ 9230 (9150 is for buildings only). New category „Betriebskosten & Energie“;
  „Miete & Pacht“ no longer includes them. New category „Provisionen & Lizenzgebühren“ (KZ 9190). The profit stays the same.
- New category „Kfz-Leasing“ (KZ 9180, no Vorsteuer by default). Move car leasing you booked under KFZ or Miete there.
- Marking a partly paid invoice as paid shows the rest that then counts as received.
- New warnings: foreign VAT booked as Vorsteuer, Vorsteuer correction when the Kleinunternehmer status changes, credit
  notes without a refund, home furniture next to the Arbeitsplatzpauschale.
- **After updating, restart Claude Desktop and other MCP clients.** An MCP server still running the old version doesn't
  know the filing lock.
- Sales entered before this version count only once VAT rate and payment date (or an invoice) are added; the reports
  say so.

### Fixed

- Istbesteuerung: a later credit note no longer changes how earlier part payments were split between VAT rates.
- **KZ 067 in the UVA had the wrong sign**, on screen and in the XML file. Affects periods in which supplier credits
  were higher than the Vorsteuer, or a reverse-charge refund without other reverse charge. Check UVAs you filed.
- **Supplier credits and refunds** (expenses with a negative amount) were ignored in the EAR, and in the UVA under
  Istbesteuerung.
- **ZM:** the period follows the date of the service, not the invoice date. Check ZMs around the turn of a quarter.
  A cancelled and reissued invoice across two periods gets a warning. The hint „ZM noch nicht abgegeben“ also appears for
  imported and recurring invoices and in the assistant.
- Undoing an invoice import says when an asset sale loses its proceeds with it.
- Car costs entered through the assistant, MCP or „Ausgabe erfassen“ in Fixkosten no longer deduct Vorsteuer by default.
- Under Istbesteuerung, Vorsteuer paid before the invoice date counts from the invoice date.
- The Kleinunternehmer limit on the dashboard is measured net.
- Kleinunternehmer who owe VAT anyway (e.g. reverse charge) no longer read „keine UVA erforderlich“.

## [0.1.5] – 2026-11-29

### Added

- **Desktop app as a download:** each release has a DMG for Apple Silicon and Intel Macs. Not notarized: allow it
  once under Systemeinstellungen → Datenschutz & Sicherheit → „Dennoch öffnen“.
- **Updates inside the desktop app:** when a new version is out, the app offers it („Jetzt aktualisieren“ in the
  dialog, the update hint or Einstellungen → Updates, or nesev → Nach Updates suchen …), checks its signature,
  installs it and restarts. Apps from 0.1.4 have to be replaced by hand once.

## [0.1.4] – 2026-11-29

### Added

- **Desktop app for macOS (experimental):** `bun run desktop:build` builds `nesev.app` and a `.dmg` from a checkout:
  a native window around nesev with its own server (port 3997), menus, PDF windows and downloads to the Downloads
  folder. Not notarized: on another Mac it has to be allowed once under Datenschutz & Sicherheit. If the app opens
  while nesev already runs on the same folder, it connects to that one and takes over when it stops. A separate
  „nesev Test“ app with demo data can be built for trying things out. See [desktop/README.md](desktop/README.md).

### Changed

- **Only one nesev per data folder:** a second server on the same folder no longer starts but says where nesev is
  already running (`nesev open` opens it, the app connects to it, the setup refuses that folder). An installed
  background service waits until the folder is free instead of failing.
- The MCP server finds the nesev server running on its data folder when `PORT` and the URLs aren't set.
- The client form asks about unsaved changes with nesev's own dialog instead of the browser's.
- The first-start setup can no longer be completed twice by quick double clicks.

### Security

- The release binaries no longer load a `.env` or `bunfig.toml` from the folder they're started in (a `bunfig.toml`
  could run code before nesev).

## [0.1.3] – 2026-11-29

Database migrations 0013–0015 run automatically on start (a snapshot is written first).

### Added

- **Nummernkreise:** the number format and the next number can be set per document type (Einstellungen → Belege →
  Nummernkreise), e.g. `RE-{N}/{JJJJ}` starting at 16 to continue the numbers from another program. Numbers already
  in use (also imported ones) are skipped. Search, bank matching and the assistant recognise numbers in every format.
- **Import earlier invoices from PDF** (Rechnungen → Importieren): upload the PDFs of another tool, let nesev
  analyse them locally (on request), check the suggestions and import them as finalized invoices with their
  original number and PDF. They count in UVA, ZM, EAR and the dashboard; an import can be undone while nothing
  references the invoice. Numbers in another format than your Nummernkreis don't block your own series: check the
  next number under Nummernkreise after importing.
  - Adjustment lines after the item subtotal (Refundierung, Rabatt, …) are taken over as negative lines.
  - Stornorechnungen are recognised and imported as credit notes with their number (also from the invoice series,
    e.g. RE-8/2026): linked to their invoice, or standalone when the invoice isn't in nesev (e.g. last year's); then
    you state whether that invoice was paid, which decides whether the storno reduces the EAR and the Ist-UVA.
- **Privatanteil** for expenses and fixed assets: e.g. internet 50 % private, laptop 70 % business. Only the business
  share is a Betriebsausgabe (for assets: of the AfA) and only it gets Vorsteuer; the private part is listed
  separately in the EAR and booked to a Privatkonto in the BMD export (configurable, default 9600). New expense lines
  get the share of the supplier's last expense in the same category.

### Changed

- **Stornorechnung:** credit notes are titled „Stornorechnung“ on the PDF (Storno-Nr., „Storno zu Rechnung“,
  Stornobetrag), since a „Gutschrift“ in the UStG means self-billing by the customer. PDFs created earlier keep their
  wording; in the app the section is still called „Gutschriften“.

## [0.1.2] – 2026-10-24

Security release: please update.

### Security

- The binaries are built with Bun 1.4.4 (was 1.3.13). It fixes an out-of-bounds write in the bundled brotli decoder
  (CVE-2026-111497, reachable through `fetch`, e.g. the update check) and removes compromised eMudhra (emSign)
  intermediate CAs from the bundled root certificates. Running from source now needs Bun 1.4.4 or newer.

### Changed

- Dependencies: MCP SDK 2.4.0, pdfme 6.2.8, Vite 8.3.5, TanStack Query/Router, react-hook-form, lucide-react.

## [0.1.1] – 2026-10-19

### Added

- **Update hint:** nesev checks once a day whether a newer release is out and shows it in the sidebar (security
  updates highlighted), with the command to update. On by default; switch it off in the setup, under Einstellungen →
  Export & Backup, or with `NESEV_UPDATE_CHECK=0`. Nothing but the request to GitHub is sent.

### Changed

- The app now addresses you with „du“ everywhere (UI, tour, setup, warnings, assistant). Texts to your clients
  (document and reminder texts, PDFs) stay formal.
- Dependencies: pdfme 6.2.6 (security fix GHSA-2rg9-wxfw-wrr7 and PDF fixes), React 19.3.1, TanStack Query,
  lucide-react; CI actions checkout v7 and cache v6.

## [0.1.0] – 2026-10-19

The first public release. nesev is a local, single-user invoicing and bookkeeping app for Austrian sole traders; the
user interface is German.

### Added

- **Documents:** offers, invoices, credit notes and reminders with gapless numbering (`RE-2026-0001`), immutable
  finalized documents with frozen client/seller snapshots and PDF; corrections through credit notes.
- **Tax modes per document:** domestic (20/13/10/0 %), EU reverse charge, third country, Kleinunternehmer.
- **PDFs:** pdfme template designer with letterhead support, EPC QR code („Zahlen mit Code“) on invoices and reminders.
- **E-invoices:** ebInterface 6.1, XRechnung 3.0 (UBL) and ZUGFeRD / Factur-X (EN 16931, PDF/A-3b).
- **Clients and articles** with an article catalog and autocomplete in line items; configurable units.
- **Reminders (Mahnwesen)** with configurable levels, fees and default interest.
- **Recurring invoices** (drafts or auto-finalized) and **Fixkosten** (recurring outgoing payments) linked to expenses.
- **Cash forecast** over 3–12 months: open invoices with each client's payment delay, recurring invoices, Fixkosten,
  open expenses, VAT payments and income tax prepayments, with the projected account balance.
- **Expenses** with receipts, EAR categories, reverse charge / ig. Erwerb / import, partly deductible input VAT, and a
  fixed asset register with AfA.
- **Belege-Eingang:** watches a folder (e.g. a scanner folder) and collects new receipts.
- **Receipt recognition on request only**, fully local: embedded e-invoice XML, PDF text, Apple Vision OCR
  (Tesseract fallback) and a local llama.cpp model. Suggestions never overwrite saved data. Crop and straighten
  photographed receipts (macOS).
- **Bank:** camt.053/052/054 and CSV import (N26, Revolut, Wise, a generic column mapper), payment matching with
  split and partial payments.
- **Taxes:** UVA (U30 Kennzahlen, Ist/Soll, monthly/quarterly), ZM and Einnahmen-Ausgaben-Rechnung; FinanzOnline
  upload files (UVA U30, ZM U13) checked against the BMF schemas; dated Steuerstatus (Kleinunternehmer, Ist/Soll with
  valid-from dates); Kleinunternehmergrenze tracking on the dashboard.
- **Accountant export:** BMD booking import CSV, generic CSV and a receipts ZIP.
- **Dashboard** with revenue, expenses and result per month.
- **Assistant:** in-app chat on a local model (llama.cpp, Qwen3.5-4B recommended) that looks things up, opens
  records, drafts invoices and matches payments; every state-changing action needs a confirmation. Voice input via
  whisper.cpp.
- **MCP server** (`bun run mcp`) so external AI clients can work with your data over stdio.
- Global search (⌘K), keyboard shortcuts, dark mode, guided tour, CSV/ZIP export, backup ZIP and daily database
  snapshots.
- **Release binaries** for macOS (Apple silicon, Intel) and Linux (x64, arm64): one file with the web app, Apple
  Vision helper included on macOS; a **one-line installer** (`install.sh`, checksum-verified, no admin rights) and the
  `nesev` command (`start`, `service install|uninstall|status`, `update`, `restore`, `mcp`, `uninstall`).
- **Background service** on macOS (launchd) and Linux (systemd user unit), from the binary or a checkout.
- **First-start setup:** the data folder is chosen on the first start (OS app-data folder recommended, warning for
  cloud-synced folders) and stored in a per-user config file; a moved or disconnected data folder brings back the
  setup instead of starting with empty books. One default port (3998) for the server, the dev proxy, the service and
  the MCP server.
- **Restore from a backup:** „Backup einspielen“ in the app (ZIP or `.db`, applied on the next start, previous data
  kept in `backups/before-restore-*`), in the first-start setup (moving to a new computer) and `nesev restore`.
- **Database snapshot before migrations** (`backups/pre-migration-*.db`); a database from a newer version is refused.
- **Seller details required on finalize:** documents and reminders can't be finalized without the seller's name and
  full address; a hint for invoices over 400 € with VAT but without own UID.

### Security

- Listens on `127.0.0.1` only; loopback `Host` check against DNS rebinding and refusal of cross-site writes;
  security headers and a Content Security Policy for the web app; uploaded files typed by content. See
  [SECURITY.md](SECURITY.md).

[Unreleased]: https://github.com/nesevapp/nesev/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/nesevapp/nesev/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nesevapp/nesev/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nesevapp/nesev/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/nesevapp/nesev/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/nesevapp/nesev/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/nesevapp/nesev/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/nesevapp/nesev/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/nesevapp/nesev/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/nesevapp/nesev/releases/tag/v0.1.0

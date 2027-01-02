# Roadmap

What's planned for nesev, roughly in order. Priorities can change; for anything bigger, please open an issue before
you start so we can agree on the approach. What already exists is listed in the [README](README.md#features) and the
[changelog](CHANGELOG.md); open tax questions are in [docs/tax-notes.md](docs/tax-notes.md).

## Next

1. **Data safety:** an offsite backup folder and long-term rotation (weekly/monthly snapshots; Austrian records are
   kept for 7 years, § 132 BAO).
2. **Audit trail:** an append-only log of changes (before/after) to expenses, bank allocations and status changes
   (§ 131 BAO). The lock for filed periods (UVA, ZM, year) exists.
3. **Sending to FinanzOnline:** transmit the UVA and ZM, later U 1 and E 1, through the BMF webservices (session and file
   upload) instead of uploading the file by hand. Only on a click, first as a Testübermittlung; the webservice user's PIN
   goes into the system's password store, and the answer is kept with the filing. To settle: the login asks for the VAT
   number of the software's manufacturer (`herstellerid`), which one applies to an open-source app? Possible later:
   checking UIDs and reading the Databox.
4. **Email sending (SMTP):** PDF attachment, text templates per document type, mark as sent automatically, send log.
   The MCP server gets an email tool once this exists.
5. **Down payment and final invoices** (Anzahlungs- & Schlussrechnung) from accepted offers.
6. **Packaging:** the desktop app for Windows and Linux; notarized macOS builds only if there is demand (needs a paid
   Apple Developer ID); Windows support; a Docker image.

## Year-end work (Jahresabschluss)

Done: checklist, Beilage E 1a, U 1 and E 1 with files for FinanzOnline. Left:

- Compare the forms and rules for 2026 with nesev once the BMF has published the final versions, then the schema for 2027.
- E 1 beyond the simple case: Familienbonus Plus and other Absetzbeträge, Sonderausgaben (KZ 460 for Steuerberatung next to
  a flat rate), Werbungskosten, loss carryforward.
- Beilage E 1a-K for the Kleinunternehmerpauschalierung.

## Needs real-world testing

- **U 1 and E 1 files** are valid against the BMF schemas, but no upload to FinanzOnline has been tried yet. Run a
  Testübermittlung first and tell us what the protocol says.
- **Receipt recognition with real receipts.** It works on test receipts; feedback from real-world use is welcome.
- **Bank presets** (George, ELBA, BAWAG, Revolut Business) are not yet verified against real exports. camt and the
  N26, Revolut and Wise CSV formats are tested.
- **BMD export** has not been tested against a real BMD import (see [docs/tax-notes.md](docs/tax-notes.md)).
- **Receipts by e-mail** in the desktop app and on Linux, and with more mail providers.
- **Receipts in a foreign currency:** tried with one real invoice in USD and made-up bank transactions so far; feedback on
  real statements is welcome. A credit card that debits one sum per month needs the card's own statement as CSV.
- **Windows** is untested.

## Assistant

- Turn answers flagged as wrong („Antwort war falsch“) into eval cases as they come in.
- Known weak spots of the recommended 4B model: it sometimes opens a PDF when asked to download it, or answers a
  navigation request without navigating.

## Ideas, not planned

Outgoing invoices in other currencies, time tracking, using the balance of the last bank import as the forecast's starting balance,
sending e-invoices via USP/Peppol, a PDF made from an invoice in the mail text (today the mail itself is the receipt).

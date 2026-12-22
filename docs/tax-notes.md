# Tax notes and open questions

nesev's tax output (UVA, ZM, EAR, AfA, FinanzOnline upload files, BMD export) is a **helper, not tax advice**. It
follows Austrian rules as the author understands them and may be incomplete or wrong for a given situation. This page
lists the simplifications and the questions that should be checked with a tax advisor (Steuerberater). How the
calculations work is described in [architecture.md](architecture.md#taxes).

If you know the answer to one of these, or find a rule nesev gets wrong, please open an issue and cite the source
(law, BMF documentation, USP, a court decision).

## Revenue and VAT

1. **B2B services to EU clients in the UVA.** Resolved: they are reported only in the ZM. Services whose place of
   supply is abroad (§ 3a Abs 6 UStG) are not taxable in Austria; BMF Ausfüllhilfe U 1a 2025, Punkt 3: „Nicht
   steuerbare Umsätze (z.B. Umsätze, deren Leistungsort im Ausland liegt), sind weder unter der Kennzahl 000 noch
   unter der Kennzahl 021 einzutragen.“ The switch that
   reports them in 000/021 stays for those whose office wants it.
2. **Wording of the tax notes** printed on documents for reverse charge, third country and Kleinunternehmer. The
   defaults are editable in Einstellungen and should be checked.
3. **Goods vs. services.** All documents are treated as services: there is no ig. Lieferung (KZ 017), no Ausfuhr
   (KZ 011), no goods flag in the ZM and no domestic reverse charge (§ 19 Abs 1a UStG). Third-country private persons
   default to `THIRD_COUNTRY` under regular taxation, although for most B2C services the place of supply is Austria
   (§ 3a Abs 7 UStG; catalogue services under § 3a Abs 14 excepted). An asset sale therefore can't be
   linked to an EU reverse-charge or third-country invoice (it would be an ig. Lieferung or Ausfuhr).
4. **Sollbesteuerung by invoice date.** The UVA assigns invoices by their issue date, not by the end of the month of
   supply (§ 19 Abs 2 Z 1 lit a UStG). Late invoices can shift by at most one month.
5. **4,9 % rate (KZ 124/125, from 07/2026)** is not supported (no rate, no Kennzahl). The U30 XML would need it if the
   rate is ever used.

## Steuerstatus (Kleinunternehmer, Ist/Soll)

6. **Ist- vs. Sollbesteuerung and the UVA period** are set per date in Einstellungen → Belege → Umsatzsteuer
   (Steuerstatus with valid-from dates). nesev only checks that a Soll/Ist change starts on the first day of a UVA
   period; the other switch rules of § 17 UStG are not checked.
7. **Reference dates for the dated status:** issue date for revenue, Belegdatum for expenses, credit notes follow
   their invoice. Also to confirm: the treatment of invoices issued under Istbesteuerung and paid after a switch to
   Sollbesteuerung (currently counted at their payment).
8. **Kleinunternehmergrenze** is counted by the time of supply (end of the service period, else its start, else the
   invoice date), regardless of Ist/Soll; credit notes subtract by their issue date. Sales of fixed assets
   (Hilfsgeschäfte) recorded in the asset register don't count (§ 6 Abs 1 Z 27 UStG); other turnover that doesn't
   count (certain exempt sales) can't be told apart.

## Reminders

9. **Default interest rate** in Mahnwesen: the placeholder is 11.2 % p.a. (base rate + 9.2 percentage points). Check
   it against the current OeNB base rate.

## Fixed assets / AfA

10. **AfA details:**
    - Halbjahresregel in the disposal year: resolved. § 7 Abs 2 EStG: more than six months of use in the year → the full
      annual AfA, otherwise half; the remaining book value takes the rest. nesev counts from 1 January (or the later
      in-service date) to the disposal date;
    - remaining book value: resolved (BMF Ausfüllhilfe E 1a 2025, Anm. 40): sold → KZ 9210, scrapped or destroyed →
      KZ 9130; proceeds → KZ 9060 (Anm. 20.2), at payment;
    - Entnahme of an asset (KZ 9060 with the Teilwert, § 6 Z 4 EStG) is not supported;
    - a car sold without VAT because it had no Vorsteuerabzug (§ 12 Abs 2 Z 2 UStG): enter 0 %; the UVA lists it as
      not assigned to a KZ. To confirm;
    - the useful-life defaults (Computer 3, Software 4, Büromöbel 10, Maschinen 8, PKW 8 years);
    - PKW Angemessenheitsgrenze (€ 40.000) (not modelled; a business share can be entered, see 13);
    - Investitionsfreibetrag and degressive AfA (not modelled);
    - GWG ≤ € 1.000 may also be capitalized (allowed; the form only warns).

## Accountant export (BMD)

11. The BMD export is built from public interface descriptions and **has not been tested against BMD**. To check with
    the tax advisor, ideally with one test import:
    - Kontenplan (defaults: EKR 4000/4010/4013/4111/4210/4062, expenses 5000/5700/7xxx, SVS 6580, Anlagen 0620,
      Debitoren 20000, Kreditoren 33000, Bank 2800) and the number of digits of personal accounts;
    - Buchungssymbole (GU vs. AG for credit notes);
    - Steuercodes (77 vs. 21 for EU services, 81 vs. 20 for third-country revenue, EUSt 34; BMD can remap them per
      client) and the 13 % revenue account (4013 vs. 4011);
    - the receipt column name (`dokument`), the sign of `steuer` for self-assessed tax, encoding;
    - Istbesteuerung (BMD codes 903/904 are not used) and whether bank payments should be booked;
    - Privatanteile: the private part (with its share of owed reverse-charge tax) and the private VAT of assets go to
      one Privatkonto (default 9600);
    - belegnr = digits of the number, so a configured format like RE-16/2026 gives 162026 (year last).

## FinanzOnline

12. The UVA (U30) and ZM (U13) upload files are checked against the BMF XML schemas and plausibility rules, but nesev
    transmits nothing: you upload the file in FinanzOnline yourself and check the values there.

## Privatanteil (mixed private and business use)

13. Expenses and assets can carry a business share („Betr. %“ / „Betrieblich (%)“). Only that share is a
    Betriebsausgabe (or AfA-Betriebsausgabe), and Vorsteuer is deducted only for it. To check:
    - rounding is per line and per year;
    - under 10 % business use there is no Vorsteuerabzug at all (§ 12 Abs 2 Z 1 UStG); nesev only shows a hint;
    - **disposal of a mixed-use asset:** resolved for sales (EStR 2000 Rz 479/480, checked in the copy at
      linda.lindeverlag.at, state of 2018; Findok itself couldn't be read by machine): a movable asset is business or
      private property as a whole, the predominant use decides. Predominantly business: the proceeds are „zur Gänze“
      income, without a private part. Not business property: the sale is „zur Gänze kein betrieblicher Vorgang“. nesev:
      above 50 % proceeds and remaining book value in full, below 50 % neither (with a warning). At exactly 50 % the
      taxpayer chooses (Rz 479); nesev takes business property and warns. The yearly AfA stays scaled. Inference, to
      confirm: the remaining book value follows the proceeds, and a scrapped asset is treated the same way. A business
      share that changes over the years isn't modelled (it would be an Entnahme or Einlage);
    - VAT on such a sale: nesev takes the VAT charged on the full proceeds, as on a linked invoice (charged VAT is owed,
      § 11 Abs 12 UStG). Since nesev deducts Vorsteuer only for the business share, one can argue that only that share
      belongs to the enterprise and only it is taxable; to confirm before invoicing VAT on the full price;
    - nesev deducts Vorsteuer only for the business share; full allocation to the business with taxation of the
      private use as Eigenverbrauch is not modelled;
    - PKW: no Vorsteuer and no Angemessenheitsgrenze check; the share applies to the full cost;
    - there are no default shares (e.g. for telephone/internet); the editor only suggests the supplier's last share.

## Invoice import

14. A storno of an invoice outside nesev (e.g. last year's, from the old tool) asks whether that invoice was paid:
    paid → the storno reduces EAR and Ist-UVA at its date (refund or offset); not paid → no EAR/Ist effect, the
    Soll-UVA is corrected in the storno's period (§ 16 UStG). Open: a switch from Soll to Ist between invoice and
    storno (invoice taxed under Soll last year, storno in an Ist period) – the Soll taxation arguably still has to be
    corrected in the storno's period, but nesev follows the basis at the storno's date, so an unpaid storno then has
    no UVA effect at all.
15. Credit notes are titled „Stornorechnung“ on the PDF (a „Gutschrift“ in § 11 Abs. 8 UStG is self-billing). Check
    whether the wording and the reference („Storno zu Rechnung …“) meet § 11 Abs. 1 / § 16 requirements for your
    case.

## Bewirtung

16. **50 %, 100 % or nothing.** nesev adds back half of „Bewirtung (50 %)“ (KZ 9280). Open: meals that serve mainly
    representation aren't deductible at all (§ 20 Abs 1 Z 3 EStG) and must be entered as private; for „Bewirtung
    (100 %)“ (EStR 2000 Rz 4817/4819) nesev uses KZ 9230 as they are no Repräsentationsaufwand – with own employees
    KZ 9120 (Personalaufwand) could fit as well. The profit is the same either way.

## Filed periods

17. **Invoices received late.** An expense dated in a filed period is refused; the way out is „Korrigieren“ and a corrected
    UVA. Open: whether, under Soll, the Vorsteuer belongs to the period in which the invoice was received instead
    (§ 12 Abs 1 Z 1 UStG requires the invoice). nesev only knows the Belegdatum, and no source has been checked, so
    neither the message nor the calculation makes that claim.

## Credit notes on the cash basis

18. A payment keeps the split over the VAT rates it had when it came in. If a later credit note concerns only one rate,
    the difference falls on the later payments, or on the credit note's date when nothing is left to pay (§ 16 UStG:
    corrected in the period of the change). To confirm for an invoice with several rates that is only partly paid: the
    client may have specified what the part payment was for; nesev always splits pro rata.

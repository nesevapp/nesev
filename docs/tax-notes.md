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
   supply (§ 19 Abs 2 Z 1 lit a UStG). Late invoices can shift by at most one month. Two related cases:
   - **ZM: by the service.** BMF U 13a (27.2.2020): services belong to the Meldezeitraum „in dem die Leistung erfolgt ist.
     Eine spätere Rechnungsausstellung hat keine Auswirkung“. nesev takes the end of the service period, else its start,
     else the invoice date. Credit notes count by their own date: later changes are reported „für den Meldezeitraum, in
     dem sie eingetreten sind“, but not before the service. A storno plus a new invoice for the same service is a
     correction, not a later change, and belongs to the period of the service; nesev can't tell the two apart for sure
     and warns in both periods. The EU services listed next to the UVA (or in 000/021 by choice) keep the UVA's date, as
     nothing is owed on them there; so both can differ for one period.
   - **Reverse charge received:** the tax arises at the end of the month of the service, without the shift by a late
     invoice (§ 19 Abs 2 Z 1 UStG; the extra month doesn't apply to § 19 Abs 1 second sentence). nesev only knows the
     Belegdatum: for a service of December billed in January, enter 31 December as the date.
5. **4,9 % rate (KZ 124/125, from 07/2026)** is not supported (no rate, no Kennzahl). The U30 XML would need it if the
   rate is ever used.

## Steuerstatus (Kleinunternehmer, Ist/Soll)

6. **Ist- vs. Sollbesteuerung and the UVA period** are set per date in Einstellungen → Belege → Umsatzsteuer
   (Steuerstatus with valid-from dates). nesev only refuses a Soll/Ist change that doesn't start on the first day of a
   UVA period. By § 17 Abs 4 UStG it is only possible at the start of a year: UVA and U 1 warn otherwise. The
   conditions of § 17 Abs 1–3 (who may or must use which) are not checked.
7. **Reference dates for the dated status:** issue date for revenue, Belegdatum for expenses, credit notes follow
   their invoice.
   - **Gap, Ist → Soll.** § 17 Abs 4 UStG: turnover „bereits früher bewirkt“ whose payment hasn't come in yet is taxed
     in the first Voranmeldungszeitraum after the change. nesev doesn't do this: the invoice still counts at its payment,
     so the first UVA (and the U 1, if it isn't paid within the year) is too low. The UVA and the U 1 name the invoices
     and amounts, which have to be added by hand, and warn again in the period of the payment, where they would then
     count twice. nesev takes the invoice date as the date of supply.
   - **Soll → Ist** needs no transition by the text of § 17 Abs 4 (nothing twice, nothing untaxed): an invoice taxed at
     issue isn't taxed again when paid. Open: work supplied in the last month under Soll but only invoiced under Ist;
     nesev counts it at its payment, although the tax may already have arisen under Soll (§ 19 Abs 2 Z 1 lit a).
   - **Vorsteuer after a change:** an unpaid domestic expense from the time of Istbesteuerung stays deductible at its
     payment. § 12 Abs 1 Z 1 lit a ties the payment condition to someone who „besteuert“ on payments, so after Ist → Soll it
     may be deductible earlier; § 17 Abs 4 only speaks of turnover. To confirm.
8. **Kleinunternehmergrenze** is counted by the time of supply (end of the service period, else its start, else the
   invoice date), regardless of Ist/Soll; credit notes subtract by their issue date. Sales of fixed assets
   (Hilfsgeschäfte) recorded in the asset register don't count (§ 6 Abs 1 Z 27 UStG); other turnover that doesn't
   count (certain exempt sales) can't be told apart. Resolved: it is a net figure. VAT isn't part of the turnover
   (§ 4 Abs 10 UStG), and exempt turnover counts as invoiced, without taking out a notional VAT (§ 6 Abs 1 Z 27: „nicht
   auf die Bemessungsgrundlage bei unterstellter Steuerpflicht abzustellen“). The amounts are those in force since 2025;
   for earlier years the U 1 makes no statement.

    **Vorsteuer correction when the status changes** (§ 12 Abs 10–13 UStG, KZ 063, U 1a note 33): not computed. The
    dialog, the UVA and the U 1 of the change say what is due: a fifth per year for assets in the four years after the
    year of first use (real estate a twentieth, 19 years), nothing up to 60 € per asset and year, goods and services not
    used yet at once. The amount has to be added in KZ 063 by hand.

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
    - degressive AfA (not modelled; the Investitionsfreibetrag is, see 19 ff);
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
    - this split has to be told to the Finanzamt in writing by the end of the calendar year (§ 12 Abs 2 Z 1 lit b UStG:
      „bis zum Ablauf des Veranlagungszeitraumes dem Finanzamt schriftlich mitzuteilen“). The expense editor says so;
      nesev doesn't track it. What follows from a missing notice hasn't been checked;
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

    A credit note for something already paid counts at its refund, but at its own date as long as no refund is matched.
    The UVA names such credit notes, because the refund may still come in a later period. An invoice marked paid by hand
    counts with its whole open rest: a rest the client doesn't pay (Skonto, bad debt) needs a credit note, the dialog
    says so.

## Vorsteuer

**Paid before the invoice.** With Istbesteuerung the deduction needs the invoice and the payment (§ 12 Abs 1 Z 1 lit a
UStG): the UVA takes the later of the two dates, the EAR the payment. Real Anzahlungsrechnungen have their own date and
are entered as their own expense.

**Foreign VAT** isn't deductible in Austria (§ 12 Abs 1 Z 1 lit a UStG); it is part of the cost, or refunded by the
other state. nesev can't see which country's VAT was charged: editor, UVA and year checklist only warn when VAT is deducted
with the treatment „Inland“ for a supplier abroad, or a receipt in a foreign currency, without an ATU number.

**Reverse charge with 0 %** gets a warning (§ 19 Abs 1 UStG). „ohne USt“ is right if the service is exempt in Austria, or if
its place of supply is abroad: real estate including hotels (§ 3a Abs 9), passenger transport (Abs 10), restaurants
(Abs 11) and admission to events (Abs 11a). nesev can't tell, the user decides.

**Foreign currency.** § 20 Abs 6 UStG allows the BMF's average rate, the last ECB rate, or the daily rate if bank notices
prove it. nesev uses what the bank debited. Open points: a fee contained in the card's rate becomes part of the tax base
(a fee booked on its own is better an expense „Bankgebühren“: added to the receipt it raises the base of a reverse charge),
and the self-assessed VAT of a period can't be reported before the
transaction is there, so the UVA warns about expenses without a euro amount.

## Year end (Jahresabschluss)

Supported: 2025 and 2026. The 2026 values come from the law; the 2026 forms weren't published when this was written, so
the Kennzahlen are those of the E1a 2025. The parts of the EStR quoted from the 2024/2025 maintenance updates were read
in the published update texts. 2027 is left out on purpose: the Arbeitsplatzpauschale is abolished for years starting
after 2026 (§ 124b Z 495 EStG, BGBl I 62/2026: § 4 Abs 4 Z 8 then only allows ergonomic furniture up to 300 € a year,
and § 17 no longer names the Pauschale). The page says so.

| Rule | Source |
| --- | --- |
| Arbeitsplatzpauschale 1.200 / 300 €, limit of the other income 13.308 € (2025), 13.539 € (2026) | § 4 Abs 4 Z 8 EStG, § 124b Z 481, BGBl II 191/2025, EStR Rz 1298–1303, Ausfüllhilfe Anm. 41–44 (Anm. 44 still prints 12.816 €) |
| Investitionsfreibetrag 10/15 %, 20/22 % for 1.11.2025–31.12.2026 | § 11, § 124b Z 386/480 EStG, EStR Rz 3801–3829 |
| Gewinnfreibetrag 15/13/7/4,5 % | § 10 EStG, EStR Rz 3701–3745 |
| Basispauschalierung 13,5 % (2025), 15 % (2026), 6 % | § 17 Abs 1–3, § 124b Z 474 EStG, EStR Rz 4101–4134 |
| Kleinunternehmerpauschalierung 45/20 % | § 17 Abs 3a EStG, EStR Rz 4139 ff, DLB-V BGBl II 615/2020 as amended by BGBl II 300/2025 |
| Branchenkennzahl: 287 codes of the ÖNACE 2025, same list for 2025 and 2026 | Ausfüllhilfe E 2 (2025) note 103, enumeration BRKZ in the BMF schema 2026 |
| Steuerberatung next to a flat rate: Sonderausgabe, Beilage L 1d KZ 460 | § 18 Abs 1 Z 6 EStG, EStR Rz 4127/4127b (refer to 4116a), form L 1d 2025 |
| Vorsteuerpauschale 1,8 % | § 14 Abs 1 Z 1 UStG |

19. **Arbeitsplatzpauschale and a job.** The employer's office only matters for the income test, unless it may be used
    for the own business as well. The income counts for the whole calendar year even if the job began late in the year.
    „Einkünfte“ is taken as KZ 245 of the Lohnzettel minus Werbungskosten; whether separately taxed Bezüge (13th/14th
    salary) belong to it isn't stated in the sources read. An Arbeitszimmer (KZ 9275) isn't supported:
    with it the result stays incomplete, because its costs must be moved out of the other Kennzahlen by hand (Anm. 41).
    Furniture for the home is not deductible without an Arbeitszimmer (§ 20 Abs 1 Z 2 lit d EStG): the large Pauschale
    covers it, next to the small one only ergonomic furniture counts, up to 300 € a year (§ 4 Abs 4 Z 8 lit b). nesev
    doesn't know where a desk stands, so the checklist only names records that look like furniture; computers and other
    tools stay deductible.
20. **Investitionsfreibetrag.** With a private share nesev takes the full cost if the business use is above 50 %. The
    EStR say so for the Gewinnfreibetrag (Rz 3716/3717); for the IFB it is an inference (Rz 3811). The separate cost
    limit for November/December 2025 isn't modelled (only a warning at high amounts). No IFB for part payments before
    the acquisition. A car (only with 0 g CO₂) counts with at most 40.000 € (Rz 3817). Assets have no vehicle flag, so
    nesev only says so and warns above that cost. Whether the 40.000 € are meant with VAT when the Vorsteuer is
    deductible isn't settled here.
21. **Gewinnfreibetrag.** Base = the profit after section 5 including asset sales (Rz 3704). The amount taxed again
    (9234) isn't part of the base. For that: the form puts it after 9221/9227, unlike the IFB taxed again (9337), which
    stands in section 5. Against it: § 10 Abs 5 calls it „gewinnerhöhend“, Rz 3735 „gewinnerhöhender Ansatz“ in the year
    of the disposal, and the BMF check of KZ 9221 (Prüfungen Jahreserklärung 2025, p. 38) takes 15 % of the final result
    plus 9221, 9227 and 9229, i.e. with 9234 still in it. That check is only an upper limit, so nesev's lower amount
    passes; the GFB may be up to 15 % (13 % …) of KZ 9234 higher. No explicit rule was found, nesev stays cautious.
    A GFB of an earlier year comes from its filing, or is computed if that year has revenue in nesev and no open
    question; otherwise nesev asks. Securities (§ 10 Abs 3
    Z 2, KZ 9229) aren't supported, so more allowance may be possible than nesev shows. Whether theft or fire is
    „höhere Gewalt“ is left to the user (Rz 3737: not a typical business risk; Rz 3864 ff weren't available).
22. **Basispauschalierung: 6 % or the full rate for software developers.** The 6 % apply to „kaufmännische oder
    technische Beratung“. No official statement on programming was found; nesev asks and doesn't decide. Which Fremdlöhne
    go directly into the service (KZ 9110) is also asked.
23. **Turnover for the flat rates** is that of § 125 Abs 2 BAO: domestic supplies plus those carried out abroad. It
    leaves out only some supplies that don't serve the business directly (§ 6 Abs 1 Z 8/9 and § 10 Abs 2 Z 3 UStG, sale
    of a business, compensation, special forest use). The sale of a single asset isn't in that list, so by the wording it
    probably counts. nesev takes the turnover without asset sales: the flat rate comes out a little lower (cautious), but
    just below the turnover limit the sale has to be added by hand. How foreign turnover counts for the limit of the Kleinunternehmerpauschalierung should be checked.
24. **Vorsteuerpauschale comparison** treats every expense line with category Anlagen as separately deductible,
    although the law only does so above 1.100 €.
25. **Turnover of the previous year** in nesev counts as complete unless the oldest record lies within that year; then
    nesev asks. A gap in the middle isn't noticed.
26. **Steuer- & Rechtsberatung** is one category. Next to a flat rate only the Steuerberatung is a Sonderausgabe, so
    nesev asks for that part. For the Kleinunternehmerpauschalierung the same is assumed (§ 17 Abs 3a Z 3 lit. b: no
    other Betriebsausgaben).

## Annual VAT return (U 1)

Sources: form U 1 2025, Ausfüllhilfe U 1a 2025 (3.10.2025), BMF schema and „Prüfungen Jahreserklärung“ for 2025
(24.4.2026) and 2026 (4.12.2026), § 21 Abs 4/6 UStG, § 134 Abs 1 BAO (30 June, electronic). The steps for the upload
and the Testübermittlung come from the BMF page „Informationen für die Datenstromübermittlung“; no real upload was tried.

27. **Credit notes for turnover of an earlier year.** U 1a note 35 wants only their tax, in KZ 090. The UVA subtracts
    their net amount from KZ 000 instead. Resolved: U 30a (2026) point 3 wants changes of the consideration in KZ 000 and
    the matching Kennzahl „ohne Unterscheidung“ between the current and earlier Voranmeldungszeiträume. An invoice
    counts as an earlier year's only if everything taxed by the end of the year was taxed before it (later payments
    are ignored, they must not change a finished year); with Istbesteuerung and part payments in both years the credit
    note stays in the base. A credit note without an invoice in nesev also does, with a warning.
28. **Supplier credit notes for earlier years** stay in KZ 060. nesev can't tell them from other negative expense lines,
    so a correction under § 16 UStG that belongs in KZ 067 has to be moved by hand, with the sign turned (see 36).
29. **Kleinunternehmer for a part of the year.** The BMF rules for 2025 refuse KZ 016 together with KZ 060, the ones for
    2026 don't. nesev then creates no file for 2025 and asks to clarify the return with the tax office.
30. **Not covered:** Eigenverbrauch (KZ 001), 4,9 % (KZ 124/125, from 7/2026), Kammerumlage, a differing business year,
    tax invoiced by mistake (KZ 056, only a warning).

## Beilage E 1a

Sources: form E 1a 2025 with its Ausfüllhilfe E 2, BMF schema and „Prüfungen Jahreserklärung“ 2025, § 19 EStG.

31. **Regular payments around New Year** (§ 19 Abs 1 Z 1 and Abs 2 EStG) count in the year they belong to if paid
    shortly before or after. The checklist lists candidates between 17 December and 15 January and moves nothing; the
    payment date in nesev has to be decided by hand. The 15 days come from EStR 2000 Rz 4629–4632, which was only seen in
    a search summary, not in the original; the same summary says the VwGH accepts at most 10 days.
32. **§ 109a income (KZ 9050):** whether the amount of the notice includes VAT is open. nesev takes the entered amount as
    it is and only checks that it isn't above the revenue.
33. **Kleinunternehmer for a part of the year:** the form has one box for the USt system (Netto or Brutto) and E 2 says
    nothing about a change during the year. nesev shows a warning.
34. **Form version:** field order and checks are those of 2025. The 2026 form has to be compared once it is out.
35. **File inside an E 1.** Resolved: the E 1 file has the country code „A“ and refuses a street over 37 characters.
46. **Income without a place in nesev (KZ 9090).** Taxable grants, compensation and insurance payouts and business
    interest income are „übrige Erträge“ (E 2 2025 Anm. 23). nesev can't record them, so profit, Gewinnfreibetrag and the
    E 1 file would be too low; the E1a card says so and that the return then has to be typed in by hand.
47. **Kennzahlen nesev doesn't separate.** Interest on business loans belongs in KZ 9220 (Anm. 45), maintenance of an
    own business building in 9150 (Anm. 33.1, buildings only); both end up in 9230 (Anm. 53). „Miete & Pacht“ is KZ 9180,
    which is rent, lease and leasing without heating, electricity, cleaning and Betriebskosten (Anm. 37): those have the
    category „Betriebskosten & Energie“ (9230). Costs booked under the category when it was still called „Miete &
    Betriebskosten“ stay in 9180 until they are moved. „Provisionen & Lizenzgebühren“ is
    KZ 9190 (Anm. 38). „Kfz-Leasing“ is KZ 9180 too, not 9170 (Anm. 36), but a category of its own: like every car cost it has
    no input VAT by default (§ 12 Abs 2 Z 2 lit b UStG names Anschaffung, Miete and Betrieb of cars; Z 2a lets it in for
    0 g CO2/km), and it isn't a cost of the home. Not computed: the Leasingaktivposten and the limit for expensive cars. Open: whether software subscriptions are Lizenzgebühren (9190) or other costs; nesev has them in
    9230. The profit is the same either way.

48. **Erwerbsschwelle of a Kleinunternehmer** (Art. 1 Abs 4–6 UStG, Anhang Binnenmarkt; leaflet U 1a 2025 point 21). Goods
    from other EU countries are an ig. Erwerb only if they exceeded 11.000 € net in the previous year or do so this year,
    from the purchase that crosses it on. Services, new vehicles and excise goods (alcohol, tobacco, energy) don't count;
    the last two are always taxed. Waiving the threshold binds for two years, and using a UID applied for on that ground
    is a waiver. nesev only explains: it knows neither a waiver nor which purchases were goods. The checklist therefore adds
    up everything from EU suppliers without reverse charge, as recorded (with foreign VAT if booked gross), from 8.800 € on.

## UVA: open questions

**Signs of the corrections** (resolved): KZ 067 and 090 are both added to what is payable. Vorsteuer given back is a
plus in 067, tax given back a minus in 090 (BMF „Negative Beträge/Entgeltsminderungen in der UVA“, example 2.2:
067 = +1.000, 090 = −1.000).

36. **KZ 066 above KZ 057.** If the credit note for a reverse-charge service has another business or deductible share than
    the invoice, more Vorsteuer than tax is left. The BMF rules refuse 066 > 057, so nesev creates no file (UVA and U 1)
    and says what to check. Open: whether the difference is a correction under § 16 UStG for KZ 067 (with a minus), or the Kennzahlen
    have to be entered in another way. Nothing is moved automatically unless KZ 057 itself is negative.
37. **Who has to file a UVA.** Resolved with U 30a (2026) point 1: turnover of the previous year above 55.000 € → every
    quarter, above 100.000 € → every month. Up to 55.000 € none has to be filed if the prepayment is paid in full and on time
    or there is none; it still has to be calculated and kept, a surplus is only paid out through a filed UVA, and the tax
    office may ask for them. Whoever has only turnover exempt under § 6 Abs 1 Z 7–28 UStG files none for a period with
    neither a prepayment nor a surplus. nesev doesn't check the limits and lists every period. For a Kleinunternehmer it
    takes a UVA as needed once anything but exempt turnover is in the period, also if the result is 0: stricter than the text.

## Einkommensteuererklärung (E 1)

Sources: form E 1 2025, BMF "Prüfungen Jahreserklärung" (24.04.2026, 04.12.2026), "Prüfungen Einkünfte" (23.12.2025,
04.11.2026), XSD 2025 and 2026.

38. **Adding to an uploaded E 1.** No BMF source was found on whether an uploaded E 1 can be completed or edited in
    FinanzOnline afterwards. The page therefore advises typing in the whole return when anything nesev doesn't fill applies.
39. **Never uploaded for real.** The files are valid against both schemas and pass the BMF rules nesev checks itself; a
    Testübermittlung in FinanzOnline is still to be done.
40. **Absetzbeträge the employer already considered** (Familienbonus Plus, Alleinverdiener-, Alleinerzieher- and erhöhter
    Pensionistenabsetzbetrag) have to be claimed again in the E 1, or they are claimed back (form E 1 2025, p. 9). With
    any of them the answer is „Ja“ and there is no file. „Nein“ is right when there is only what the tax office considers
    by itself: domestic Kirchenbeitrag and Spenden, the Öko-Sonderausgabenpauschale (point 24), the Telearbeitspauschale
    of the Lohnzettel (point 15.1), and a Pendlerpauschale the employer already got right (point 14).
41. **Steuerberatung next to a flat rate** (Beilage L 1d, KZ 460) is only pointed out, not filled in.
42. **Business address outside Austria:** no file, the BMF country codes are not ISO codes and aren't mapped.
43. **Forms for 2026:** the schema and rules for 2026 are used, the wording is that of the 2025 form.
44. **Business closed or sold during the year.** The E 1a then also needs the Übergangsgewinn/-verlust (KZ 9010) and the
    gain or loss of the closure (KZ 9020, Freibetrag KZ 9021; E 2 2025 Anm. 10, 78, 88, 89). nesev computes neither, nor
    the Hälftesteuersatz or a spread over three years, so an end before 31 December gives no file. The other values are
    those of the running business; whether remaining assets and open invoices belong to the closure isn't checked. An end
    entered as 31 December is only a warning, because it may just mean the end of the business year.
45. **Rounding of the Gewinnfreibetrag.** The BMF rules (p. 38, 41) refuse more than the unrounded percentage, so nesev
    rounds KZ 9221 and the limit for KZ 9227 down to the cent. No rule on rounding was found.

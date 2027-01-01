import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { afaForYear, afaShare, bookValueAtYearEnd, businessDisposalOf, DISPOSAL_TAX_RATES_BP, type DisposalKind, disposalBookValueKz, formatAssetNumber, HALF_BUSINESS_SHARE_BP, isBusinessProperty, usedMoreThanSixMonths } from "@shared/assets";
import { formatDate, todayIso } from "@shared/dates";
import { expenseTaxCents } from "@shared/expenses";
import { formatBp, formatCents } from "@shared/money";
import { assetDisposalSchema } from "@shared/schemas/asset";
import { TaxStatusTimeline } from "@shared/tax-status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CODECS, NumericInput } from "@/features/documents/components/numeric-input";
import { cn } from "@/lib/utils";
import { apiErrorMessage, type Asset, type AssetDisposalInput, taxStatusQuery, useDisposeAsset } from "@/sdk";
import { proceedsWithInvoice } from "./disposal-proceeds";
import { InvoicePicker, type PickedInvoice } from "./invoice-picker";

type Source = "invoice" | "manual";
type Rate = (typeof DISPOSAL_TAX_RATES_BP)[number];

/** Sold (with a nesev invoice or entered by hand) or scrapped; also edits an existing disposal. */
export function DisposalDialog({ asset, open, onOpenChange }: { asset: Asset; open: boolean; onOpenChange: (open: boolean) => void }) {
  const dispose = useDisposeAsset((err) => toast.error(apiErrorMessage(err)));
  const { data: taxStatus } = useQuery(taxStatusQuery);
  const [kind, setKind] = useState<DisposalKind>("sold");
  const [date, setDate] = useState(todayIso());
  const [source, setSource] = useState<Source>("manual");
  const [invoice, setInvoice] = useState<PickedInvoice | null>(null);
  const [proceeds, setProceeds] = useState(0);
  /** entered by hand or saved before: choosing an invoice must not replace it */
  const [ownProceeds, setOwnProceeds] = useState(false);
  const [rate, setRate] = useState<Rate | null>(null);
  const [paidAt, setPaidAt] = useState("");
  // Reset only when the dialog opens: a refetched asset must not throw away what is being typed.
  const opened = useRef(0);
  useEffect(() => {
    if (!open) return;
    opened.current++;
    setKind(asset.disposalKind ?? "sold");
    setDate(asset.disposalDate ?? todayIso());
    setSource(asset.disposalDocument ? "invoice" : "manual");
    setInvoice(asset.disposalDocument);
    setProceeds(asset.disposalProceedsCents ?? 0);
    setOwnProceeds(asset.disposalProceedsCents != null);
    setRate((asset.disposalTaxRateBp as Rate | null) ?? null);
    setPaidAt(asset.disposalPaidAt ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= asset.inServiceDate;
  const smallBusiness = validDate && !!taxStatus && new TaxStatusTimeline(taxStatus.periods).smallBusinessAt(date);
  const taxRateBp: Rate = smallBusiness ? 0 : (rate ?? 2000);
  const sold = kind === "sold";
  const linked = sold && source === "invoice";

  const json: AssetDisposalInput = {
    disposalKind: kind,
    disposalDate: date,
    ...(sold ? { disposalProceedsCents: proceeds } : {}),
    ...(linked ? { disposalDocumentId: invoice?.id } : {}),
    ...(sold && !linked ? { disposalTaxRateBp: taxRateBp, disposalPaidAt: paidAt || null } : {}),
  };
  const tooMuch = linked && invoice != null && proceeds > invoice.netCents;
  /** why it can't be saved yet; shown next to the button */
  const problem = !validDate
    ? "Zum Speichern fehlt ein gültiges Datum."
    : linked && !invoice
      ? "Zum Speichern noch die Rechnung auswählen."
      : tooMuch
        ? "Der Erlös ist höher als der Nettobetrag der Rechnung."
        : (assetDisposalSchema.safeParse(json).error?.issues[0]?.message ?? null);

  const year = Number(date.slice(0, 4));
  const preview = validDate ? { ...afaForYear({ ...asset, disposalDate: date }, year), start: bookValueAtYearEnd({ ...asset, disposalDate: null }, year - 1) } : null;
  const shared = asset.businessShareBp < 10000;
  const business = isBusinessProperty(asset.businessShareBp);
  const halfAfa = validDate && !!preview?.afaCents && !usedMoreThanSixMonths(asset.inServiceDate, date);
  const taxCents = expenseTaxCents(proceeds, taxRateBp);

  const changeProceeds = (cents: number) => {
    setProceeds(cents);
    setOwnProceeds(true);
  };
  const submit = () => {
    const openedAt = opened.current;
    dispose.mutate(
      { id: asset.id, json },
      {
        onSuccess: () => {
          toast.success(`Anlage ${formatAssetNumber(asset.number)} als ${sold ? "verkauft" : "ausgeschieden"} erfasst`);
          // a late answer must not close the dialog if it was opened again meanwhile
          if (opened.current === openedAt) onOpenChange(false);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{asset.disposalDate ? "Ausscheiden bearbeiten" : "Anlage ausscheiden"}</DialogTitle>
          <DialogDescription>
            {business
              ? "Der Restbuchwert wird im Jahr des Ausscheidens Betriebsausgabe, ein Erlös wird bei Zahlung Einnahme."
              : "Überwiegend privat genutzt: Restbuchwert und Erlös zählen nicht in der EAR."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <Choice
            label="Art des Ausscheidens"
            value={kind}
            onChange={setKind}
            options={[
              { value: "sold", label: "Verkauft" },
              { value: "scrapped", label: "Verschrottet / zerstört" },
            ]}
          />
          <div className="grid gap-2">
            <Label htmlFor="disposal-date">{sold ? "Verkauft am" : "Ausgeschieden am"}</Label>
            <Input id="disposal-date" type="date" className="tabular" value={date} min={asset.inServiceDate} onChange={(e) => setDate(e.target.value)} />
            {!validDate && <p className="text-xs text-destructive">Datum ab der Inbetriebnahme ({formatDate(asset.inServiceDate)}) angeben.</p>}
          </div>

          {sold && (
            <>
              <Choice
                label="Erlös"
                value={source}
                onChange={setSource}
                options={[
                  { value: "manual", label: "Ohne nesev-Rechnung" },
                  { value: "invoice", label: "Mit nesev-Rechnung" },
                ]}
              />
              {linked && (
                <div className="grid gap-2">
                  <Label htmlFor="disposal-invoice">Rechnung</Label>
                  <InvoicePicker
                    id="disposal-invoice"
                    value={invoice}
                    onChange={(d) => {
                      setInvoice(d);
                      setProceeds(proceedsWithInvoice(proceeds, ownProceeds, d.netCents));
                    }}
                  />
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className={cn("grid content-start gap-2", linked && "col-span-2")}>
                  <Label htmlFor="disposal-proceeds">{linked ? "Davon für diese Anlage, netto (€)" : smallBusiness ? "Erlös (€)" : "Erlös netto (€)"}</Label>
                  <NumericInput id="disposal-proceeds" value={proceeds} onChange={changeProceeds} codec={CODECS.money} min={0} aria-invalid={tooMuch || undefined} />
                  {tooMuch && <p className="text-xs text-destructive">Höchstens der Nettobetrag der Rechnung ({formatCents(invoice.netCents)}).</p>}
                </div>
                {!linked && (
                  <div className="grid content-start gap-2">
                    <Label htmlFor="disposal-rate">USt-Satz</Label>
                    <Select value={String(taxRateBp)} onValueChange={(v) => setRate(Number(v) as Rate)} disabled={smallBusiness}>
                      <SelectTrigger id="disposal-rate" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DISPOSAL_TAX_RATES_BP.map((bp) => (
                          <SelectItem key={bp} value={String(bp)}>
                            {formatBp(bp)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
              {linked ? (
                <p className="text-xs text-muted-foreground">
                  USt und Zahlung kommen aus der Rechnung. {business
                    ? "Dieser Teil wandert in der EAR von den Erlösen (KZ 9040) zu den Anlagenerlösen (KZ 9060)."
                    : "Dieser Teil zählt in der EAR nicht mehr zu den Erlösen (KZ 9040)."}
                </p>
              ) : (
                <div className="grid gap-2">
                  <Label htmlFor="disposal-paid">Bezahlt am (leer = noch offen)</Label>
                  <Input id="disposal-paid" type="date" className="tabular" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
                  <p className="text-xs text-muted-foreground">
                    {smallBusiness ? "Kleinunternehmer: ohne USt. " : `USt ${formatCents(taxCents)}, brutto ${formatCents(proceeds + taxCents)}; kommt in die UVA. `}
                    {business && "Einnahme in der EAR am Zahlungstag."}
                  </p>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Privat übernommen oder verschenkt? Eine Entnahme (Ansatz mit dem Teilwert) unterstützt nesev nicht — bitte nicht als Verkauf erfassen, sondern mit
                einer Steuerberatung klären.
              </p>
            </>
          )}

          {preview && (
            <div className="space-y-1 rounded-md border bg-muted/30 p-3 text-sm">
              <Row label={`Buchwert 1.1.${year}`} value={formatCents(preview.start)} />
              <Row label={`AfA ${year}${halfAfa ? ", halbes Jahr" : ""} (KZ 9130)`} value={formatCents(preview.afaCents)} />
              <Row label={business ? `Restbuchwert (KZ ${disposalBookValueKz(kind)})` : "Restbuchwert (zählt nicht)"} value={formatCents(preview.disposalCents)} />
              {shared && (
                <Row label={`Betriebsausgabe ${year} (AfA zu ${formatBp(asset.businessShareBp)}${business ? " + Restbuchwert" : ""})`} value={formatCents(afaShare(preview, asset.businessShareBp).businessCents)} />
              )}
              {sold && <Row label="Einnahme (KZ 9060)" value={formatCents(businessDisposalOf(proceeds, asset.businessShareBp))} />}
              {asset.businessShareBp <= HALF_BUSINESS_SHARE_BP && (
                <p className="pt-1 text-xs text-warning">
                  {business
                    ? "Genau 50 % betrieblich: Ob Betriebs- oder Privatvermögen, ist deine Wahl (EStR Rz 479). nesev rechnet mit Betriebsvermögen."
                    : `Nur ${formatBp(asset.businessShareBp)} betrieblich: Die Anlage ist Privatvermögen, ihr Verkauf kein betrieblicher Vorgang (EStR Rz 480).${sold ? " Ausgewiesene USt bleibt geschuldet und kommt in die UVA." : ""}`}
                </p>
              )}
            </div>
          )}
        </div>
        {problem && (
          <p id="disposal-problem" className="text-xs text-warning sm:text-right" aria-live="polite">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Abbrechen
          </Button>
          <Button onClick={submit} disabled={!!problem || dispose.isPending} aria-describedby={problem ? "disposal-problem" : undefined}>
            {asset.disposalDate ? "Speichern" : "Ausscheiden"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Radio group: one tab stop, the arrow keys move the choice. */
function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (options.findIndex((o) => o.value === value) + step + options.length) % options.length;
    onChange(options[next]!.value);
    e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKeyDown} className="grid grid-cols-2 rounded-md border p-0.5 text-sm">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded px-2 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/50", value === o.value ? "bg-secondary font-medium" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular">{value}</span>
    </div>
  );
}

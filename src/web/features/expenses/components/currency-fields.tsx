import { useWatch, type UseFormReturn } from "react-hook-form";
import { CURRENCIES, isEuroMissing, looksUnconverted, originalAmountOf, ratePlausible, rateText, withoutAmounts } from "@shared/currency";
import { calcExpenseTotals, hasAustrianUid, payableCents, VAT_TREATMENT_SHORT_LABELS, type VatTreatment } from "@shared/expenses";
import type { ExpenseFormData, ExpenseFormValues } from "@shared/schemas/expense";
import { Button } from "@/components/ui/button";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CODECS, NumericInput } from "@/features/documents/components/numeric-input";
import { cn } from "@/lib/utils";

const EURO = "EUR";

/** Currency of the receipt; for a foreign one its amount, and what is known about the euro amount. */
export function CurrencyFields({
  form,
  treatment,
  className,
}: {
  form: UseFormReturn<ExpenseFormValues, unknown, ExpenseFormData>;
  treatment: VatTreatment;
  className?: string;
}) {
  const { control } = form;
  const [currency, cents, lines, supplierUid] = useWatch({ control, name: ["originalCurrency", "originalCents", "lines", "supplierUid"] });
  const { grossCents } = calcExpenseTotals(lines ?? [], treatment);
  const original = originalAmountOf({ originalCurrency: currency, originalCents: cents });
  const several = (lines ?? []).length > 1;
  const allOnFirst = several && grossCents !== 0 && payableCents(lines[0]!, treatment) === grossCents && lines.slice(1).every((l) => !l.netCents && !l.taxCents);
  const listed = !currency || currency in CURRENCIES;

  return (
    <div className="grid gap-2">
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <FormField
          control={control}
          name="originalCurrency"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Währung der Rechnung</FormLabel>
              <Select
                value={field.value ?? EURO}
                onValueChange={(v) => {
                  field.onChange(v === EURO ? null : v);
                  if (v === EURO) form.setValue("originalCents", null, { shouldDirty: true });
                  form.clearErrors("originalCents");
                }}
              >
                <FormControl>
                  <SelectTrigger className={cn("w-full", className)}>
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  <SelectItem value={EURO}>Euro</SelectItem>
                  {!listed && <SelectItem value={currency}>{currency}</SelectItem>}
                  {Object.entries(CURRENCIES).map(([code, { name }]) => (
                    <SelectItem key={code} value={code}>
                      {name} ({code})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormItem>
          )}
        />
        {currency && (
          <FormField
            control={control}
            name="originalCents"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Rechnungsbetrag in {currency}</FormLabel>
                <FormControl>
                  <NumericInput
                    ref={field.ref}
                    value={field.value ?? 0}
                    onChange={(v) => field.onChange(v || null)}
                    codec={CODECS.money}
                    className={cn("text-right tabular", className)}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
      </div>
      {original && isEuroMissing({ originalCurrency: currency, originalCents: cents, grossCents }) ? (
        <p className="rounded-md border border-warning-border bg-warning-muted px-3 py-2 text-xs text-warning">
          {original.cents < 0
            ? "Euro-Betrag fehlt noch. Trag bei einer Gutschrift den gutgeschriebenen Betrag unten bei den Positionen ein, mit Minus."
            : "Euro-Betrag fehlt noch. Er wird eingetragen, wenn du unter „Bank“ die Abbuchung zuordnest. Ohne Bankimport trägst du ihn unten bei den Positionen ein."}{" "}
          Bis dahin zählt die Ausgabe nicht mit.
          {several && original.cents > 0 && " Der ganze Betrag kommt in die erste Position, teile ihn danach selbst auf."}
        </p>
      ) : original && looksUnconverted({ originalCurrency: currency, originalCents: cents, grossCents }) ? (
        <div className="grid justify-items-start gap-2 rounded-md border border-warning-border bg-warning-muted px-3 py-2 text-xs text-warning">
          <p>
            Bei den Positionen steht derselbe Betrag in Euro, das ist vermutlich noch der {currency}-Betrag. Leere ihn: Der Euro-Betrag wird dann
            eingetragen, wenn du unter „Bank“ die Abbuchung zuordnest.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-foreground"
            onClick={() => form.setValue("lines", withoutAmounts(form.getValues("lines")), { shouldDirty: true })}
          >
            Euro-Betrag leeren
          </Button>
        </div>
      ) : (
        original && <Rate rate={rateText(original, grossCents)} off={ratePlausible(original, grossCents) === false} />
      )}
      {original && allOnFirst && (
        <p className="text-xs text-warning">Der ganze Betrag steht in der ersten Position. Teile ihn selbst auf die anderen auf.</p>
      )}
      {original && treatment === "domestic" && !hasAustrianUid(supplierUid) && (
        <p className="text-xs text-warning">
          Mit „{VAT_TREATMENT_SHORT_LABELS.domestic}“ rechnet nesev Vorsteuer aus dem Betrag heraus. Das passt nur, wenn österreichische USt. auf der
          Rechnung steht. Bei Leistungen aus dem Ausland ist es meist „{VAT_TREATMENT_SHORT_LABELS.reverse_charge}“.
        </p>
      )}
    </div>
  );
}

function Rate({ rate, off }: { rate: string | null; off: boolean }) {
  return (
    <p className={cn("text-xs tabular", off ? "text-warning" : "text-muted-foreground")}>
      {rate && `Kurs: ${rate}. `}
      {off && "Das passt nicht zusammen, bitte prüfe den Euro-Betrag."}
    </p>
  );
}

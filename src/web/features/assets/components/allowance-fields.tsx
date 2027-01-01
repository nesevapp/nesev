import { type UseFormReturn, useWatch } from "react-hook-form";
import { type Allowance, ALLOWANCE_CONDITIONS, ALLOWANCE_LABELS, ALLOWANCES, allowanceProblems, CAR_COST_CAP_CENTS, ifbAmount, ifbRate, retentionEnd } from "@shared/allowances";
import { formatDate } from "@shared/dates";
import { formatBp, formatCents } from "@shared/money";
import type { AssetCreate, AssetFormValues } from "@shared/schemas/asset";
import { Checkbox } from "@/components/ui/checkbox";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** „Gebraucht gekauft“ and the allowance claimed for the asset, with what rules it out and what the user has to check. */
export function AllowanceFields({ form }: { form: UseFormReturn<AssetFormValues, unknown, AssetCreate> }) {
  const [acquisitionDate, costCents, usefulLifeYears, businessShareBp, isUsed, allowance] = useWatch({
    control: form.control,
    name: ["acquisitionDate", "costCents", "usefulLifeYears", "businessShareBp", "isUsed", "allowance"],
  });
  const asset = { acquisitionDate: acquisitionDate ?? "", costCents, usefulLifeYears: Number(usefulLifeYears) || 0, businessShareBp: businessShareBp ?? 10000, isUsed: isUsed ?? false };
  const chosen: Allowance = allowance ?? "none";
  const problems = allowanceProblems(asset, chosen);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(asset.acquisitionDate);
  const rate = validDate && chosen !== "gfb" ? ifbRate(asset.acquisitionDate, chosen === "ifb_eco") : null;
  const possible = ALLOWANCES.filter((x) => x !== "none" && allowanceProblems(asset, x).length === 0);
  return (
    <>
      <FormField
        control={form.control}
        name="isUsed"
        render={({ field }) => (
          <FormItem className="flex items-center gap-2">
            <FormControl>
              <Checkbox checked={field.value ?? false} onCheckedChange={(v) => field.onChange(v === true)} />
            </FormControl>
            <FormLabel className="font-normal">Gebraucht gekauft</FormLabel>
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="allowance"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Freibetrag im Jahr der Anschaffung</FormLabel>
            <Select value={chosen} onValueChange={field.onChange}>
              <FormControl>
                <SelectTrigger className="w-full" aria-invalid={problems.length > 0 || undefined}>
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {ALLOWANCES.map((x) => (
                  <SelectItem key={x} value={x} disabled={x !== chosen && x !== "none" && !possible.includes(x)}>
                    {ALLOWANCE_LABELS[x]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="space-y-1 text-xs text-muted-foreground">
              {chosen === "none" ? (
                possible.length ? (
                  <p>Möglich, wenn die Bedingungen erfüllt sind: ein zusätzlicher Abzug neben der AfA. Unter Steuern → Jahresabschluss siehst du, was er bringt.</p>
                ) : (
                  <p>Für diese Anlage nicht möglich. {allowanceProblems(asset, "ifb").join(" ")}</p>
                )
              ) : problems.length ? (
                <p className="text-danger">{problems.join(" ")}</p>
              ) : (
                <>
                  {rate && (
                    <p>
                      {formatBp(rate.rateBp)} der Anschaffungskosten: <span className="tabular">{formatCents(ifbAmount(costCents, rate.rateBp))}</span> zusätzlich zur AfA.
                    </p>
                  )}
                  {rate && costCents > CAR_COST_CAP_CENTS && (
                    <p className="text-warning">
                      Bei einem Auto zählen höchstens {formatCents(CAR_COST_CAP_CENTS)} der Kosten, also {formatCents(ifbAmount(CAR_COST_CAP_CENTS, rate.rateBp))}. nesev rechnet mit dem vollen Betrag.
                    </p>
                  )}
                  <p>Bedingungen, die nesev nicht prüfen kann:</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {ALLOWANCE_CONDITIONS[chosen].map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                    {validDate && <li>Bis {formatDate(retentionEnd(asset.acquisitionDate))} im Betrieb behalten, sonst erhöht der Freibetrag später wieder den Gewinn.</li>}
                  </ul>
                </>
              )}
            </div>
            <FormMessage />
          </FormItem>
        )}
      />
    </>
  );
}

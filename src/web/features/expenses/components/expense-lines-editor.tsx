import { useFieldArray, useWatch, type UseFormReturn } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";
import {
  DEFAULT_EXPENSE_CATEGORY,
  EXPENSE_TAX_RATES_BP,
  expenseTaxCents,
  FULL_BUSINESS_SHARE_BP,
  getExpenseCategory,
  isCapitalized,
  isSelfAssessed,
  MIN_BUSINESS_SHARE_FOR_VAT_BP,
  netFromGross,
  splitExpenseLine,
  type VatTreatment,
} from "@shared/expenses";
import { formatBp, formatCents } from "@shared/money";
import type { ExpenseFormData, ExpenseFormValues, ExpenseLineInput } from "@shared/schemas/expense";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CODECS, NumericInput } from "@/features/documents/components/numeric-input";
import { cn } from "@/lib/utils";
import { CategorySelect } from "./category-select";

type Form = UseFormReturn<ExpenseFormValues, unknown, ExpenseFormData>;
type Line = ExpenseFormValues["lines"][number];

/**
 * Row grid. A wide editor (≥ 44rem, container query) has one row per line; a narrower one (the right column
 * of the expense editor on most screens) puts category + description on the first row and the amounts on a
 * second row, so nothing overflows. DOM (and Tab) order is the same in both.
 */
const GRID =
  "grid grid-cols-[repeat(6,minmax(0,1fr))_28px] gap-x-1.5 gap-y-1.5 @min-[44rem]/lines:grid-cols-[minmax(0,1fr)_92px_74px_84px_96px_58px_58px_28px]";
/** category/description: the whole first row in the narrow layout */
const TEXT_CELL = "col-span-6 @min-[44rem]/lines:col-span-1";
/** delete button: top right in the narrow layout, last column otherwise */
const ACTIONS_CELL = "col-start-7 row-start-1 @min-[44rem]/lines:col-start-auto @min-[44rem]/lines:row-start-auto";

/**
 * A new line. businessShareBp stays unset (= 100 % betrieblich on save) so the editor can still fill in the
 * supplier's usual share for the category (see ExpenseEditor).
 */
export function newLine(category: string = DEFAULT_EXPENSE_CATEGORY, taxRateBp = 2000): Line {
  const cat = getExpenseCategory(category);
  return {
    category: (cat?.key ?? DEFAULT_EXPENSE_CATEGORY) as ExpenseLineInput["category"],
    description: "",
    netCents: 0,
    taxRateBp,
    taxCents: 0,
    deductibleBp: cat?.defaultDeductibleBp ?? 10000,
  };
}

export const lineShare = (l: { businessShareBp?: number }) => l.businessShareBp ?? FULL_BUSINESS_SHARE_BP;

/** Amount payable to the supplier for a line: net + tax, or net for self-assessed treatments. */
export function linePayable(l: { netCents: number; taxCents: number }, treatment: VatTreatment): number {
  return isSelfAssessed(treatment) ? l.netCents : l.netCents + l.taxCents;
}

/**
 * Expense lines. Net and gross ("Brutto") are both editable: editing net recomputes tax, editing gross
 * back-calculates net and tax. `grossMode` decides which of the two is in the tab order and what a rate
 * change keeps fixed. Tax is auto-computed but can be overwritten to match the receipt.
 */
export function ExpenseLinesEditor({
  form,
  treatment,
  grossMode,
  smallBusiness,
  suggestShare,
}: {
  form: Form;
  treatment: VatTreatment;
  grossMode: boolean;
  /** Kleinunternehmer at the Belegdatum (no Vorsteuer: the whole VAT of the business share is cost) */
  smallBusiness: boolean;
  /** the supplier's usual business share for a category, applied when a line's category changes */
  suggestShare?: (category: string) => number | undefined;
}) {
  const { control, setValue } = form;
  const { fields, append, remove } = useFieldArray({ control, name: "lines" });
  const lines = (useWatch({ control, name: "lines" }) ?? []) as Line[];
  const noVat = treatment === "none";
  const selfAssessed = isSelfAssessed(treatment);

  const set = (i: number, patch: Partial<ExpenseLineInput>) => {
    for (const [k, v] of Object.entries(patch)) {
      setValue(`lines.${i}.${k as keyof ExpenseLineInput}`, v as never, { shouldDirty: true });
    }
  };
  const rateOf = (l: Line) => (noVat ? 0 : l.taxRateBp);

  const setNet = (i: number, netCents: number) =>
    set(i, { netCents, taxCents: expenseTaxCents(netCents, rateOf(lines[i]!)) });

  const setGross = (i: number, gross: number) => {
    const rate = rateOf(lines[i]!);
    set(i, selfAssessed ? { netCents: gross, taxCents: expenseTaxCents(gross, rate) } : netFromGross(gross, rate));
  };

  const setTax = (i: number, taxCents: number) => {
    const l = lines[i]!;
    // Gross entry keeps the receipt's total fixed; net entry keeps net.
    if (grossMode && !selfAssessed) set(i, { taxCents, netCents: l.netCents + l.taxCents - taxCents });
    else set(i, { taxCents });
  };

  const setRate = (i: number, taxRateBp: number) => {
    const l = lines[i]!;
    if (grossMode && !selfAssessed) set(i, { taxRateBp, ...netFromGross(l.netCents + l.taxCents, taxRateBp) });
    else set(i, { taxRateBp, taxCents: expenseTaxCents(l.netCents, taxRateBp) });
  };

  const add = () => {
    const last = lines.at(-1);
    append(newLine(last?.category, last?.taxRateBp ?? (noVat ? 0 : 2000)), {
      focusName: `lines.${fields.length}.description`,
    });
  };

  return (
    <div className="@container/lines">
      <div className={cn(GRID, "gap-y-0.5 border-b pb-2 text-xs font-medium text-muted-foreground")}>
        <span className={TEXT_CELL}>Kategorie / Beschreibung</span>
        <span className="text-right">Netto</span>
        <span>USt.</span>
        <span className="text-right" title={selfAssessed ? "selbst berechnete Steuer (Reverse Charge / ig. Erwerb)" : undefined}>
          {selfAssessed ? "USt. (RC)" : "USt."}
        </span>
        <span className="text-right">{selfAssessed ? "Betrag" : "Brutto"}</span>
        <span className="text-right" title="Anteil der USt., der als Vorsteuer abzugsfähig ist (z. B. PKW 0 %)">
          VSt. %
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="cursor-help text-right underline decoration-dotted underline-offset-2">Betr. %</span>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-72">
            Betrieblicher Anteil bei gemischt genutzten Kosten (z. B. Internet 50 % privat): nur dieser Teil ist
            Betriebsausgabe, und nur auf ihn entfällt Vorsteuer. Der Rest ist Privatanteil. „VSt. %“ legt dagegen fest,
            wie viel der USt. des betrieblichen Teils abziehbar ist.
          </TooltipContent>
        </Tooltip>
        <span className={ACTIONS_CELL} />
      </div>

      {fields.length === 0 && (
        <div className="py-6 text-center text-sm text-muted-foreground">
          Noch keine Positionen — ohne Positionen bleibt die Ausgabe „unvollständig“.
        </div>
      )}

      <ol>
        {fields.map((field, i) => {
          const l = lines[i];
          if (!l) return null;
          const cat = getExpenseCategory(l.category ?? DEFAULT_EXPENSE_CATEGORY);
          const expected = expenseTaxCents(l.netCents, rateOf(l));
          const taxOverridden = !noVat && l.taxCents !== expected;
          const share = lineShare(l);
          return (
            <li key={field.id} className={cn(GRID, "group items-start border-b py-2")}>
              <div
                className={cn(
                  TEXT_CELL,
                  "grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-1.5 @min-[44rem]/lines:grid-cols-1",
                )}
              >
                <CategorySelect
                  value={l.category ?? DEFAULT_EXPENSE_CATEGORY}
                  onChange={(key) => {
                    const next = getExpenseCategory(key);
                    // the supplier's usual share for the category, if known
                    const share = suggestShare?.(key);
                    set(i, {
                      category: key as ExpenseLineInput["category"],
                      ...(next ? { deductibleBp: next.defaultDeductibleBp } : {}),
                      ...(share !== undefined ? { businessShareBp: share } : {}),
                    });
                  }}
                  className="w-full px-2.5"
                  aria-label={`Position ${i + 1}: Kategorie`}
                />
                <Input
                  {...form.register(`lines.${i}.description`)}
                  placeholder="Beschreibung (optional)"
                  aria-label={`Position ${i + 1}: Beschreibung`}
                  className="h-9 text-muted-foreground focus-visible:text-foreground @min-[44rem]/lines:h-8"
                />
                {cat?.hint && <p className="col-span-full text-[11px] leading-tight text-muted-foreground">{cat.hint}</p>}
              </div>
              <NumericInput
                value={l.netCents}
                onChange={(v) => setNet(i, v)}
                codec={CODECS.money}
                tabIndex={grossMode ? -1 : undefined}
                aria-label={`Position ${i + 1}: Netto`}
                className={cn(grossMode && "text-muted-foreground")}
              />
              {noVat ? (
                <div className="flex h-9 items-center px-2.5 text-sm text-muted-foreground">–</div>
              ) : (
                <Select value={String(l.taxRateBp)} onValueChange={(v) => setRate(i, Number(v))}>
                  <SelectTrigger className="w-full px-2" aria-label={`Position ${i + 1}: USt.-Satz`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {rateOptions(l.taxRateBp).map((bp) => (
                      <SelectItem key={bp} value={String(bp)}>
                        {formatBp(bp)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <NumericInput
                value={l.taxCents}
                onChange={(v) => setTax(i, v)}
                codec={CODECS.money}
                disabled={noVat}
                aria-label={`Position ${i + 1}: USt.-Betrag`}
                title={taxOverridden ? `Manuell angepasst (berechnet: ${CODECS.money.display(expected)})` : undefined}
                className={cn(taxOverridden && "border-warning-border bg-warning-muted dark:bg-warning-muted")}
              />
              <NumericInput
                value={linePayable(l, treatment)}
                onChange={(v) => setGross(i, v)}
                codec={CODECS.money}
                tabIndex={grossMode ? undefined : -1}
                aria-label={`Position ${i + 1}: ${selfAssessed ? "Betrag" : "Brutto"}`}
                className={cn(!grossMode && "text-muted-foreground")}
              />
              <NumericInput
                value={l.deductibleBp ?? 10000}
                onChange={(v) => set(i, { deductibleBp: Math.min(10000, v) })}
                codec={CODECS.percent}
                min={0}
                disabled={noVat}
                tabIndex={-1}
                aria-label={`Position ${i + 1}: Vorsteuer abzugsfähig %`}
              />
              <NumericInput
                value={lineShare(l)}
                onChange={(v) => set(i, { businessShareBp: Math.max(0, Math.min(FULL_BUSINESS_SHARE_BP, v)) })}
                codec={CODECS.percent}
                min={0}
                tabIndex={-1}
                title={isCapitalized(l.category) ? "Betrieblicher Anteil des Anlageguts: nur dieser Teil der AfA ist Betriebsausgabe" : "Betrieblicher Anteil in %"}
                aria-label={`Position ${i + 1}: betrieblicher Anteil %`}
                className={cn(share < FULL_BUSINESS_SHARE_BP && "border-info-border")}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                tabIndex={-1}
                className={cn(
                  ACTIONS_CELL,
                  "size-9 text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-destructive",
                )}
                aria-label={`Position ${i + 1} entfernen`}
                onClick={() => remove(i)}
              >
                <Trash2 />
              </Button>
              {share < FULL_BUSINESS_SHARE_BP && (
                <PrivateShareNote line={{ ...l, deductibleBp: l.deductibleBp ?? 10000, businessShareBp: share }} treatment={treatment} smallBusiness={smallBusiness} />
              )}
            </li>
          );
        })}
      </ol>

      <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={add}>
        <Plus />
        Position hinzufügen
      </Button>
    </div>
  );
}

/** § 12 Abs 2 Z 1 lit b UStG: only the business share counts as bought for the business if the Finanzamt is told in time. */
const NOTICE_HINT = "Die anteilige Zuordnung bis Jahresende dem Finanzamt schriftlich melden (§ 12 Abs. 2 Z 1 lit. b UStG).";

/** Below a line with a Privatanteil: what stays private and what is Betriebsausgabe. */
function PrivateShareNote({
  line,
  treatment,
  smallBusiness,
}: {
  line: { category?: string; netCents: number; taxCents: number; deductibleBp: number; businessShareBp: number };
  treatment: VatTreatment;
  smallBusiness: boolean;
}) {
  const split = splitExpenseLine(line, treatment, smallBusiness);
  const noVatShare = treatment !== "none" && !smallBusiness && line.taxCents !== 0 && line.businessShareBp < MIN_BUSINESS_SHARE_FOR_VAT_BP && split.deductibleCents !== 0;
  const notice = split.deductibleCents !== 0 && !noVatShare && line.businessShareBp > 0;
  if (isCapitalized(line.category)) {
    // capitalized in full; the share applies to the AfA (carried into the asset), the VAT of the private part is private
    return (
      <p className="col-span-full text-xs text-muted-foreground tabular">
        {formatBp(line.businessShareBp)} betrieblich: Anschaffungskosten {formatCents(split.capitalizedCents)} (AfA zu{" "}
        {formatBp(line.businessShareBp)} Betriebsausgabe)
        {treatment !== "none" && !smallBusiness && (
          <>
            {" "}
            · Vorsteuer {formatCents(split.deductibleCents)} · USt. privat {formatCents(split.privateCents)}
          </>
        )}
        {notice && <span className="block">{NOTICE_HINT}</span>}
      </p>
    );
  }
  return (
    <p className="col-span-full text-xs text-muted-foreground tabular">
      {formatBp(FULL_BUSINESS_SHARE_BP - line.businessShareBp)} privat: {formatCents(split.privateCents)} · Betriebsausgabe{" "}
      {formatCents(split.costCents)}
      {treatment !== "none" && !smallBusiness && <> · Vorsteuer {formatCents(split.deductibleCents)}</>}
      {notice && <span className="block">{NOTICE_HINT}</span>}
      {noVatShare && (
        <span className="block text-warning">
          Unter 10 % betrieblicher Nutzung ist kein Vorsteuerabzug möglich (§ 12 Abs 2 UStG) – ggf. „VSt. %“ auf 0 setzen.
        </span>
      )}
    </p>
  );
}

function rateOptions(current: number): number[] {
  const rates: number[] = [...EXPENSE_TAX_RATES_BP];
  if (!rates.includes(current)) rates.push(current);
  return rates;
}

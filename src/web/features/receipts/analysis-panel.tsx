import { useEffect, useRef } from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronRight, Loader2, ScanText, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { countryName } from "@shared/countries";
import { formatOriginal, type OriginalAmount, withoutAmounts } from "@shared/currency";
import { formatDate } from "@shared/dates";
import {
  calcExpenseTotals,
  categoryLabel,
  DEFAULT_EXPENSE_CATEGORY,
  getExpenseCategory,
  VAT_TREATMENT_SHORT_LABELS,
  type VatTreatment,
} from "@shared/expenses";
import { formatBp, formatCents } from "@shared/money";
import {
  AMOUNT_BASIS_LABELS,
  type AmountBasis,
  confidenceLevel,
  FIELD_SOURCE_LABELS,
  type FieldSuggestion,
  modelLabel,
  type ReceiptFields,
  suggestedLines,
  TEXT_SOURCE_LABELS,
} from "@shared/receipts";
import type { ExpenseFormData, ExpenseFormValues } from "@shared/schemas/expense";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  apiErrorMessage,
  type ReceiptAnalysis,
  receiptAnalysisQuery,
  useAnalyzeReceipts,
  useCancelAnalysis,
} from "@/sdk";
import { CodeText } from "./code-text";

type Form = UseFormReturn<ExpenseFormValues, unknown, ExpenseFormData>;
type FormLine = ExpenseFormValues["lines"][number];

/** Form fields a suggestion can be applied to ("lines" = the tax breakdown as expense lines). */
export type ApplyKey =
  | "supplierName"
  | "supplierUid"
  | "supplierCountry"
  | "supplierInvoiceNumber"
  | "issueDate"
  | "dueDate"
  | "vatTreatment"
  | "category"
  | "description"
  | "amountBasis"
  | "originalAmount"
  | "lines";

export interface ApplyTarget {
  form: Form;
  /** sets the treatment and adapts line rates (the editor's handler) */
  applyTreatment: (t: VatTreatment) => void;
  /** the expense is a draft: its defaulted date / country / treatment count as empty */
  draft: boolean;
  /** the editor's "Brutto-Eingabe" switch */
  grossMode: boolean;
  setGrossMode: (gross: boolean) => void;
  onApplied: (keys: ApplyKey[], analysisId: number) => void;
}

/** Highlight for fields filled from suggestions but not saved yet. */
export const APPLIED_CLASS = "bg-info-muted dark:bg-info-muted ring-2 ring-info-border";

const LABELS: Record<ApplyKey, string> = {
  supplierName: "Lieferant",
  supplierUid: "UID",
  supplierCountry: "Land",
  supplierInvoiceNumber: "Rechnungsnr.",
  issueDate: "Datum",
  dueDate: "Fällig am",
  vatTreatment: "USt.",
  category: "Kategorie",
  description: "Beschreibung",
  amountBasis: "Eingabe",
  originalAmount: "Betrag",
  lines: "Positionen",
};

const ORDER: ApplyKey[] = [
  "supplierName",
  "supplierUid",
  "supplierCountry",
  "supplierInvoiceNumber",
  "issueDate",
  "dueDate",
  "vatTreatment",
  "category",
  "description",
  "amountBasis",
  "originalAmount",
  "lines",
];

/** treatment first: suggested lines depend on it */
const APPLY_ORDER: ApplyKey[] = ["vatTreatment", ...ORDER.filter((k) => k !== "vatTreatment")];

const untouchedLines = (lines: readonly FormLine[]) =>
  lines.every((l) => l.netCents === 0 && l.taxCents === 0 && !l.description);

function linesSummary(lines: readonly { netCents: number; taxRateBp: number; taxCents: number }[]): string {
  return lines.map((l) => `${formatBp(l.taxRateBp)}: ${formatCents(l.netCents)} + ${formatCents(l.taxCents)}`).join(" · ");
}

function suggestionFor(key: ApplyKey, fields: ReceiptFields, treatment: VatTreatment): FieldSuggestion<unknown> | undefined {
  // without VAT the line holds the total; rows that don't add up to it say nothing about it
  if (key === "lines" && treatment === "none" && fields.taxLines && fields.grossCents) {
    const rows = fields.taxLines.value.reduce((s, r) => s + r.grossCents, 0);
    if (suggestedLines(fields, treatment)[0]?.netCents !== rows) return fields.grossCents;
  }
  if (key === "lines") return fields.taxLines ?? (fields.grossCents && { ...fields.grossCents, confidence: Math.min(fields.grossCents.confidence, 0.5) });
  return fields[key];
}

function display(key: ApplyKey, value: unknown, fields: ReceiptFields, treatment: VatTreatment): string {
  switch (key) {
    case "issueDate":
    case "dueDate":
      return formatDate(value as string);
    case "supplierCountry":
      return `${countryName(value as string)} (${value as string})`;
    case "vatTreatment":
      return VAT_TREATMENT_SHORT_LABELS[value as VatTreatment];
    case "category":
      return categoryLabel(value as string);
    case "amountBasis":
      return AMOUNT_BASIS_LABELS[value as AmountBasis];
    case "originalAmount":
      return formatOriginal(value as OriginalAmount);
    case "lines":
      return linesSummary(suggestedLines(fields, treatment));
    default:
      return String(value);
  }
}

function ConfidenceDot({ s }: { s: FieldSuggestion<unknown> }) {
  const level = confidenceLevel(s.confidence);
  return (
    <span
      className={cn(
        "mt-1.5 inline-block size-2 shrink-0 rounded-full",
        level === "high" ? "bg-success-solid" : level === "medium" ? "bg-warning-solid" : "bg-danger-solid",
      )}
      title={`Sicherheit ${Math.round(s.confidence * 100)} % · ${FIELD_SOURCE_LABELS[s.source]}${s.note ? ` · ${s.note}` : ""}`}
    />
  );
}

/**
 * "Erkennung" panel next to the receipt preview: queue/run state, suggested fields with confidence, apply
 * all (empty fields only) or single fields, and the raw text. Nothing is saved here — applied values are
 * plain form changes until the user saves the expense. `autoFill`: does "Alle übernehmen" once by itself.
 */
export function AnalysisPanel({
  expenseId,
  hasReceipt,
  autoFill = false,
  target,
  className,
}: {
  expenseId: number;
  hasReceipt: boolean;
  autoFill?: boolean;
  target: ApplyTarget;
  className?: string;
}) {
  const { data: analysis, isPending } = useQuery(receiptAnalysisQuery(expenseId));
  const analyze = useAnalyzeReceipts();
  const cancel = useCancelAnalysis();
  /** only once: running the analysis again must not fill in what the user has emptied */
  const filled = useRef(false);
  const takeAutoFill = () => {
    const now = autoFill && !filled.current;
    filled.current = true;
    return now;
  };

  const start = () =>
    analyze.mutate([expenseId], {
      onSuccess: (r) => {
        if (r.skipped.length) toast.info(`Nicht analysiert: ${r.skipped[0]!.reason}`);
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });

  if (!hasReceipt) return null;
  const active = analysis && (analysis.status === "queued" || analysis.status === "running");
  const usable = analysis && !analysis.stale && !active && analysis.result;

  return (
    <section className={cn("flex min-h-0 flex-col rounded-lg border bg-background text-sm", className)}>
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <ScanText className="size-4 text-muted-foreground" />
        <h2 className="font-medium">Erkennung</h2>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {isPending ? "" : <StatusText analysis={analysis ?? null} />}
        </span>
        {active ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(analysis.id, { onError: (err) => toast.error(apiErrorMessage(err)) })}
          >
            <X />
            Abbrechen
          </Button>
        ) : (
          <Button
            type="button"
            variant={usable ? "ghost" : "outline"}
            size="sm"
            className="h-7"
            disabled={analyze.isPending || isPending}
            onClick={start}
          >
            {analyze.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}
            {analysis && !analysis.stale && analysis.status !== "cancelled" ? "Erneut analysieren" : "Beleg analysieren"}
          </Button>
        )}
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {analysis?.status === "failed" && !analysis.stale && analysis.error && (
          <p className="border-b bg-warning-muted px-3 py-2 text-xs text-warning">
            <CodeText text={analysis.error} />
            {analysis.result && " – Vorschläge unten stammen nur aus der Regel-Erkennung."}
          </p>
        )}
        {usable && <Suggestions analysis={analysis} target={target} takeAutoFill={takeAutoFill} />}
      </div>
    </section>
  );
}

function StatusText({ analysis }: { analysis: ReceiptAnalysis | null }) {
  if (!analysis) return <>Noch nicht analysiert</>;
  if (analysis.stale) return <>Beleg wurde ersetzt oder zugeschnitten – neu analysieren</>;
  switch (analysis.status) {
    case "queued":
      return (
        <span className="inline-flex items-center gap-1">
          <Loader2 className="size-3 animate-spin" /> In Warteschlange…
        </span>
      );
    case "running":
      return (
        <span className="inline-flex items-center gap-1">
          <Loader2 className="size-3 animate-spin" /> Analysiere…
        </span>
      );
    case "cancelled":
      return <>Abgebrochen</>;
    case "failed":
      return <>Fehlgeschlagen</>;
    default: {
      const parts = [
        analysis.textSource ? TEXT_SOURCE_LABELS[analysis.textSource] : null,
        analysis.model ? modelLabel(analysis.model) : analysis.textSource === "xml" ? null : "ohne KI",
        analysis.result?.timings?.total != null ? `${(analysis.result.timings.total / 1000).toLocaleString("de-AT", { maximumFractionDigits: 1 })} s` : null,
      ].filter(Boolean);
      return <>{parts.join(" · ")}</>;
    }
  }
}

function Suggestions({
  analysis,
  target,
  takeAutoFill,
}: {
  analysis: ReceiptAnalysis;
  target: ApplyTarget;
  /** true for the first caller if the fields are to be filled without a click */
  takeAutoFill: () => boolean;
}) {
  const { form } = target;
  const result = analysis.result!;
  const fields = result.fields;
  // re-render on every relevant form change so conflicts stay current
  const watched = useWatch({
    control: form.control,
    name: ["supplierName", "supplierUid", "supplierCountry", "supplierInvoiceNumber", "issueDate", "dueDate", "vatTreatment", "description", "lines", "originalCurrency", "originalCents"],
  });
  const treatment = (watched[6] ?? "domestic") as VatTreatment;
  const lines = (watched[8] ?? []) as FormLine[];

  const current = (key: ApplyKey): unknown => {
    if (key === "lines") return lines;
    if (key === "category") return lines.map((l) => l.category);
    if (key === "amountBasis") return target.grossMode ? "gross" : "net";
    if (key === "originalAmount") return { currency: form.getValues("originalCurrency") ?? "EUR", cents: form.getValues("originalCents") ?? 0 } satisfies OriginalAmount;
    return form.getValues(key);
  };

  const isEmpty = (key: ApplyKey): boolean => {
    // a switch, not data: following the receipt never overwrites anything
    if (key === "amountBasis") return true;
    if (key === "lines") return untouchedLines(lines);
    if (key === "category") return untouchedLines(lines) || lines.every((l) => l.category === DEFAULT_EXPENSE_CATEGORY);
    if (key === "originalAmount") return !form.getValues("originalCurrency");
    const v = form.getValues(key);
    if (key === "issueDate" || key === "supplierCountry" || key === "vatTreatment") {
      return !v || (target.draft && !form.getFieldState(key).isDirty);
    }
    return v == null || (typeof v === "string" && !v.trim());
  };

  const isSame = (key: ApplyKey, value: unknown): boolean => {
    if (key === "lines") {
      const want = suggestedLines(fields, treatment);
      return (
        want.length === lines.length &&
        want.every((w, i) => w.netCents === lines[i]!.netCents && w.taxCents === lines[i]!.taxCents && w.taxRateBp === lines[i]!.taxRateBp)
      );
    }
    if (key === "category") return lines.length > 0 && lines.every((l) => l.category === value);
    if (key === "amountBasis") return target.grossMode === (value === "gross");
    if (key === "originalAmount") {
      const o = value as OriginalAmount;
      return form.getValues("originalCurrency") === o.currency && form.getValues("originalCents") === o.cents;
    }
    const cur = form.getValues(key);
    if (typeof cur === "string" && typeof value === "string") {
      return cur.replace(/\s+/g, "").toUpperCase() === value.replace(/\s+/g, "").toUpperCase();
    }
    return cur === value;
  };

  const apply = (key: ApplyKey) => {
    const s = suggestionFor(key, fields, form.getValues("vatTreatment"));
    if (!s) return;
    const opts = { shouldDirty: true, shouldValidate: true };
    switch (key) {
      case "vatTreatment":
        target.applyTreatment(s.value as VatTreatment);
        break;
      case "category": {
        const cat = getExpenseCategory(s.value as string);
        form.getValues("lines").forEach((_, i) => {
          form.setValue(`lines.${i}.category`, s.value as FormLine["category"], opts);
          if (cat) form.setValue(`lines.${i}.deductibleBp`, cat.defaultDeductibleBp, opts);
        });
        break;
      }
      case "amountBasis":
        target.setGrossMode(s.value === "gross");
        break;
      case "originalAmount": {
        const o = s.value as OriginalAmount;
        form.setValue("originalCurrency", o.currency, opts);
        form.setValue("originalCents", o.cents, opts);
        // category, description and rate are known, only the euros aren't
        const entered = form.getValues("lines");
        if (untouchedLines(entered)) form.setValue("lines", suggestedLines(fields, form.getValues("vatTreatment")), opts);
        // the foreign amount was entered as euros
        else if (calcExpenseTotals(entered as ExpenseFormData["lines"], form.getValues("vatTreatment")).grossCents === o.cents)
          form.setValue("lines", withoutAmounts(entered), opts);
        break;
      }
      case "lines": {
        const next = suggestedLines(fields, form.getValues("vatTreatment"));
        if (next.length) form.setValue("lines", next, opts);
        break;
      }
      default:
        form.setValue(key, s.value as string, opts);
    }
  };

  const applicable = (key: ApplyKey) => {
    const s = suggestionFor(key, fields, treatment);
    return !!s && (key !== "lines" || suggestedLines(fields, treatment).length > 0);
  };

  const applyOne = (key: ApplyKey) => {
    apply(key);
    target.onApplied([key], analysis.id);
  };

  // red suggestions (a failed check, a wild guess) are never applied in bulk, only one by one
  const unsure = (k: ApplyKey, t = treatment) => confidenceLevel(suggestionFor(k, fields, t)!.confidence) === "low";

  const applyAll = (auto = false) => {
    const open = APPLY_ORDER.filter((k) => applicable(k) && isEmpty(k) && !isSame(k, suggestionFor(k, fields, treatment)!.value));
    // the lines follow the treatment, which is applied first
    const next = open.includes("vatTreatment") && !unsure("vatTreatment") ? fields.vatTreatment!.value : treatment;
    const keys = open.filter((k) => !unsure(k, next));
    const skipped = open.filter((k) => unsure(k, next)).map((k) => LABELS[k]);
    const skippedText = skipped.length ? `Unsicher, bitte einzeln prüfen: ${skipped.join(", ")}.` : "";
    for (const k of keys) apply(k);
    if (keys.length) {
      target.onApplied(keys, analysis.id);
      toast.success(keys.length === 1 ? "1 Feld übernommen" : `${keys.length} Felder übernommen`, {
        description: `Wird erst beim Speichern übernommen.${skippedText ? ` ${skippedText}` : ""}`,
      });
    }
    if (auto && !applicable("lines") && !applicable("originalAmount")) toast.info("Kein Betrag erkannt", { description: "Bitte die Position selbst eintragen." });
    if (keys.length) return;
    if (skipped.length) toast.info("Nichts übernommen", { description: skippedText });
    else if (!auto) toast.info("Keine leeren Felder zum Ausfüllen");
  };

  useEffect(() => {
    if (!analysis.appliedAt && takeAutoFill()) applyAll(true);
    // once, when the suggestions first appear
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = ORDER.filter(applicable);
  const formTotal = calcExpenseTotals(lines, treatment).grossCents;

  return (
    <div className="grid gap-3 p-3">
      {result.matchedSupplier && (
        <p className="text-xs text-muted-foreground">
          Bekannter Lieferant: <span className="text-foreground">{result.matchedSupplier.name}</span> (
          {result.matchedSupplier.count === 1 ? "1 Ausgabe" : `${result.matchedSupplier.count} Ausgaben`}, per{" "}
          {result.matchedSupplier.by === "uid" ? "UID" : "Name"})
        </p>
      )}

      {rows.length === 0 ? (
        <p className="text-muted-foreground">Keine Felder erkannt.</p>
      ) : (
        <div className="divide-y">
          {rows.map((key) => {
            const s = suggestionFor(key, fields, treatment)!;
            const same = isSame(key, s.value);
            const empty = isEmpty(key);
            const cur = current(key);
            return (
              <div key={key} className="grid grid-cols-[88px_minmax(0,1fr)_auto] items-start gap-2 py-1.5">
                <span className="pt-0.5 text-xs text-muted-foreground">{LABELS[key]}</span>
                <div className="flex min-w-0 gap-1.5">
                  <ConfidenceDot s={s} />
                  <div className="min-w-0">
                    <div className="break-words">{display(key, s.value, fields, treatment)}</div>
                    {!same && !empty && (
                      <div className="truncate text-xs text-muted-foreground" title="aktueller Wert">
                        aktuell:{" "}
                        {key === "lines"
                          ? linesSummary(cur as FormLine[])
                          : key === "category"
                            ? [...new Set(cur as string[])].map(categoryLabel).join(", ")
                            : display(key, cur, fields, treatment)}
                      </div>
                    )}
                    {s.note && <div className="text-xs text-warning">{s.note}</div>}
                  </div>
                </div>
                {same ? (
                  <Check className="mt-1 mr-2 size-4 text-success" aria-label="stimmt überein" />
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => applyOne(key)}
                    title={empty ? "Feld übernehmen" : "Aktuellen Wert ersetzen"}
                  >
                    <ChevronRight />
                    {empty ? "Übernehmen" : "Ersetzen"}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <InfoRows fields={fields} formTotal={formTotal} />

      {result.warnings.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-xs text-warning">
          {result.warnings.map((w) => (
            <li key={w}>
              <CodeText text={w} />
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center gap-2">
        <Button type="button" size="sm" onClick={() => applyAll()} disabled={rows.length === 0}>
          <Sparkles />
          Alle übernehmen
        </Button>
        <span className="text-xs text-muted-foreground">füllt nur leere Felder</span>
      </div>

      {analysis.text && (
        <details className="group text-xs">
          <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
            Erkannter Text{result.pageCount ? ` (${result.pageCount} ${result.pageCount === 1 ? "Seite" : "Seiten"})` : ""}
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
            {analysis.text}
          </pre>
        </details>
      )}
    </div>
  );
}

/** Values without a form field: receipt total (compared with the entered lines), IBAN, foreign currency. */
function InfoRows({ fields, formTotal }: { fields: ReceiptFields; formTotal: number }) {
  const gross = fields.grossCents;
  const items: { label: string; s: FieldSuggestion<unknown>; text: React.ReactNode }[] = [];
  if (gross) {
    const matches = formTotal === gross.value;
    items.push({
      label: "Belegsumme",
      s: gross,
      text: (
        <>
          {formatCents(gross.value)}
          {formTotal !== 0 && (
            <span className={cn("ml-2 text-xs", matches ? "text-success" : "text-warning")}>
              {matches ? "= Summe der Positionen" : `Positionen: ${formatCents(formTotal)}`}
            </span>
          )}
        </>
      ),
    });
  }
  if (fields.iban) items.push({ label: "IBAN", s: fields.iban, text: <span className="font-mono text-xs">{fields.iban.value}</span> });
  if (fields.currency && fields.currency.value !== "EUR" && !fields.originalAmount) items.push({ label: "Währung", s: fields.currency, text: fields.currency.value });
  if (!items.length) return null;
  return (
    <div className="grid gap-1 rounded-md bg-muted/40 px-2 py-1.5">
      {items.map((i) => (
        <div key={i.label} className="grid grid-cols-[88px_minmax(0,1fr)] gap-2">
          <span className="text-xs text-muted-foreground">{i.label}</span>
          <div className="flex min-w-0 gap-1.5">
            <ConfidenceDot s={i.s} />
            <div className="min-w-0 break-words">{i.text}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

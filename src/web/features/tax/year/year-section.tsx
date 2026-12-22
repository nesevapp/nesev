import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { formatCents } from "@shared/money";
import type { YearEndQuestion } from "@shared/year-end";
import { apiErrorMessage, type TaxYearPatch, taxYearQuery, useUpdateTaxYear } from "@/sdk";
import { cn } from "@/lib/utils";
import { Warnings, YearNav } from "../components";
import { FilingPanel } from "../filing-panel";
import { AllowancesCard } from "./allowances-card";
import { AnswersCard } from "./answers-card";
import { ComparisonCard } from "./comparison-card";
import { SavingContext } from "./fields";
import { ResultCard } from "./result-card";

type Field = YearEndQuestion["field"];
const ALLOWANCE_FIELDS: Field[] = ["forceMajeureAssetIds", "recaptureIfbCents", "recaptureGfbCents"];
const COMPARISON_FIELDS: Field[] = ["basisRate", "directSubcontractorCents", "previousTurnoverCents", "taxAdviceCents"];
/** id of the card that asks for an answer */
const cardOf = (field: Field) => (ALLOWANCE_FIELDS.includes(field) ? "allowances" : COMPARISON_FIELDS.includes(field) ? "comparison" : "answers");

/**
 * Jahresabschluss: questions, allowances, comparison, result. Each part is its own component and gets the same
 * response (`answers`, `report`), so a further part (U1, E1a form, E1) only needs a line here.
 */
export function YearSection({ year, setYear }: { year: number; setYear: (y: number) => void }) {
  const { data, isPlaceholderData, error } = useQuery(taxYearQuery(year));
  const update = useUpdateTaxYear(year);
  const save = (patch: TaxYearPatch) => update.mutate(patch, { onError: (err) => toast.error(apiErrorMessage(err)) });
  if (!data) return error ? <p className="text-sm text-danger">{apiErrorMessage(error)}</p> : null;
  const { report, answers } = data;
  const open = report.supported ? report.questions.filter((q) => q.scope === "e1a") : [];
  const blockers = report.supported ? report.blockers : [];
  const warnings = [...data.ear.warnings, ...(report.supported ? report.warnings : [])];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-xs text-muted-foreground">
          Aus der EAR und deinen Angaben wird der steuerliche Gewinn für die Beilage E 1a. Einnahmen und Ausgaben selbst findest du in der{" "}
          <Link to="/tax" search={{ tab: "ear", year }} className="underline underline-offset-2">
            EAR {year}
          </Link>
          .
        </p>
        <YearNav year={year} setYear={setYear} />
      </div>
      {/* the year switch above stays usable while the next year loads; this still shows the previous one: not editable */}
      <div inert={isPlaceholderData} className={cn("space-y-10 transition-opacity", isPlaceholderData && "opacity-70")}>
        <div className="space-y-4">
          {report.supported ? (
            <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 rounded-lg border p-4">
              <div>
                <div className="text-xs text-muted-foreground">
                  Steuerlicher {report.result.taxProfitCents < 0 ? "Verlust" : "Gewinn"} {year}
                  {!report.complete && " (vorläufig)"}
                </div>
                <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular" aria-live="polite">
                  {formatCents(report.result.taxProfitCents)}
                </div>
                <div className="mt-1 text-xs text-muted-foreground tabular">
                  {report.result.label} · laut EAR {formatCents(data.ear.profitCents)}
                </div>
              </div>
              {open.length > 0 && (
                <a href={`#${cardOf(open[0].field)}`} className="text-sm text-warning underline underline-offset-2">
                  {open.length === 1 ? "Eine Frage ist" : `${open.length} Fragen sind`} noch offen
                </a>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-warning-border bg-warning-muted px-4 py-3 text-sm text-warning">{report.reason}</p>
          )}

          {blockers.map((b) => (
            <p key={b} role="alert" className="rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
              Noch nicht abgabefertig. {b}
            </p>
          ))}

          {!isPlaceholderData && (
            <FilingPanel
              kind="year"
              period={String(year)}
              warnings={[...blockers, ...open.map((q) => `Offen: ${q.text}`), ...warnings]}
              figures={data.figures}
            />
          )}
          <Warnings items={warnings} assets={data.ear.incompleteSales} />
        </div>

        {report.supported && (
          // a new year starts with fresh inputs
          <SavingContext key={year} value={update.isPending}>
            <AnswersCard answers={answers} report={report} save={save} />
            <AllowancesCard answers={answers} report={report} save={save} />
            <ComparisonCard answers={answers} report={report} save={save} inputVat={data.inputVat} />
            <ResultCard report={report} />
          </SavingContext>
        )}
      </div>
    </div>
  );
}

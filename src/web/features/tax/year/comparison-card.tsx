import { use } from "react";
import { formatDate } from "@shared/dates";
import { formatBp, formatCents } from "@shared/money";
import { taxParams } from "@shared/tax-params";
import type { InputVatComparison, MethodOutcome } from "@shared/year-end";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { th } from "../components";
import type { AnswerProps } from "./answers-card";
import { Choice, IntegerInput, MoneyInput, Question, SavingContext, YearCard } from "./fields";

const total = (rows: { amountCents: number }[]) => rows.reduce((t, r) => t + r.amountCents, 0);

/** Actual costs next to the flat rates, with the questions only they need. */
export function ComparisonCard({ answers: a, report: r, save, inputVat }: AnswerProps & { inputVat: InputVatComparison | null }) {
  const p = taxParams(r.year)!;
  const saving = use(SavingContext);
  const previous = r.previousTurnover;
  const open = new Set<string>(r.questions.map((q) => q.field));
  const possible = r.comparison.filter((c) => c.eligible);
  const best = possible.length > 1 ? possible.reduce((m, c) => (c.taxProfitCents < m.taxProfitCents ? c : m)) : null;
  const choose = (c: MethodOutcome) =>
    save(c.method === "basis" ? { profitMethod: "basis", basisRate: c.key === "basis_reduced" ? "reduced" : "standard" } : { profitMethod: "actual" });
  return (
    <YearCard
      id="comparison"
      title="Vergleich der Gewinnermittlung"
      hint="Je niedriger der steuerliche Gewinn, desto weniger Steuer und SVS-Beiträge. Ohne Auswahl gelten die tatsächlichen Ausgaben."
    >
      <div className="grid gap-4">
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className={th}>Methode</TableHead>
                <TableHead className={cn(th, "text-right")}>Ausgaben</TableHead>
                <TableHead className={cn(th, "text-right")}>Gewinn vor Freibetrag</TableHead>
                <TableHead className={cn(th, "text-right")}>Steuerlicher Gewinn</TableHead>
                <TableHead className={cn(th, "w-28")} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {r.comparison.map((c) => {
                const active = c.key === r.result.key;
                return (
                  <TableRow key={c.key} className={cn("hover:bg-transparent", c.eligible === false && "text-muted-foreground")}>
                    <TableCell className="py-2.5 align-top whitespace-normal">
                      <span className="flex flex-wrap items-center gap-2 font-medium">
                        {c.label}
                        {c.eligible === false && <Badge variant="outline">nicht möglich</Badge>}
                        {c.eligible === null && <Badge className="border-warning-border bg-warning-muted text-warning">zu prüfen</Badge>}
                        {best?.key === c.key && <Badge className="border-success-border bg-success-muted text-success">niedrigster Gewinn</Badge>}
                      </span>
                      <span className="mt-0.5 block max-w-prose text-xs text-muted-foreground">{c.reasons.join(" ")}</span>
                    </TableCell>
                    <TableCell className="py-2.5 text-right align-top tabular">{formatCents(total(c.expenses))}</TableCell>
                    <TableCell className="py-2.5 text-right align-top tabular">{formatCents(c.correctedProfitCents)}</TableCell>
                    <TableCell className="py-2.5 text-right align-top font-medium tabular">{formatCents(c.taxProfitCents)}</TableCell>
                    <TableCell className="py-2.5 text-right align-top">
                      {active ? (
                        <span className="text-xs font-medium">{r.methodIsDefault ? "gilt" : "gewählt"}</span>
                      ) : c.method === "kleinunternehmer" ? (
                        <span className="text-xs text-muted-foreground" title="Dafür braucht es das Formular E 1a-K, das nesev nicht erstellt.">
                          nur Vergleich
                        </span>
                      ) : (
                        <Button variant="outline" size="sm" disabled={c.eligible === false || saving} onClick={() => choose(c)}>
                          Wählen
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
          <p>
            Bei einer Pauschalierung ersetzt ein Prozentsatz des Umsatzes fast alle Ausgaben. Zusätzlich zählen nur SVS, Arbeitsplatzpauschale und wenige andere
            Kosten. AfA, Investitionsfreibetrag und investitionsbedingter Gewinnfreibetrag fallen weg.
          </p>
          <p>
            Wer die Basispauschalierung freiwillig wieder verlässt, kann sie {p.basis.lockYears} Jahre lang nicht nutzen; bei der Kleinunternehmerpauschalierung sind es{" "}
            {p.small.lockYears} Jahre.
          </p>
        </div>

        <div className="divide-y rounded-lg border px-4">
          <Question
            label="Welcher Satz gilt für dich bei der Basispauschalierung?"
            help={
              <>
                {formatBp(p.basis.reduced.rateBp)} gelten bei kaufmännischer oder technischer Beratung sowie bei schriftstellerischer, vortragender, wissenschaftlicher,
                unterrichtender oder erzieherischer Tätigkeit, sonst {formatBp(p.basis.standard.rateBp)}. Wer Software selbst entwickelt, geht in der Regel über reine
                Beratung hinaus; wer nur berät, nicht. Die Grenze ist nicht eindeutig geregelt, kläre sie im Zweifel vorab.
              </>
            }
            open={open.has("basisRate")}
          >
            {(id) => (
              <Choice
                labelledBy={id}
                value={a.basisRate}
                options={[
                  { value: "standard", label: formatBp(p.basis.standard.rateBp) },
                  { value: "reduced", label: formatBp(p.basis.reduced.rateBp) },
                ]}
                onChange={(v) => save({ basisRate: v })}
              />
            )}
          </Question>
          {(open.has("directSubcontractorCents") || a.directSubcontractorCents !== undefined) && (
            <Question
              label="Fremdleistungen, die direkt in deine Leistungen eingehen"
              help="Zum Beispiel ein anderer Entwickler, der für dich an einem Kundenprojekt arbeitet. Dieser Teil zählt zusätzlich zur Basispauschale. Leistungen für deinen eigenen Betrieb, etwa dein Logo oder deine Website, zählen nicht."
              open={open.has("directSubcontractorCents")}
            >
              {(id) => <MoneyInput field="directSubcontractorCents" labelledBy={id} value={a.directSubcontractorCents} onChange={(v) => save({ directSubcontractorCents: v })} />}
            </Question>
          )}
          <Question label="Von Kunden ersetzte Reisekosten" help="Nur Beträge, die dir ein Kunde in gleicher Höhe ersetzt hat. Sie zählen zusätzlich, dafür sinkt der Umsatz für die Pauschale.">
            {(id) => <MoneyInput field="reimbursedTravelCents" labelledBy={id} value={a.reimbursedTravelCents} onChange={(v) => save({ reimbursedTravelCents: v })} />}
          </Question>
          <Question
            label={`Umsatz ${r.year - 1} (netto)`}
            help={
              previous
                ? `Laut nesev ${formatCents(previous.cents)}. ${previous.partialFrom && a.previousTurnoverCents === undefined ? `Die Daten beginnen aber erst am ${formatDate(previous.partialFrom)}: Bitte bestätigen oder den ganzen Umsatz eintragen.` : "Nur eintragen, wenn die Einnahmen dieses Jahres nicht vollständig in nesev sind."}`
                : "Nur eintragen, wenn die Einnahmen dieses Jahres nicht vollständig in nesev sind."
            }
            open={open.has("previousTurnoverCents")}
          >
            {(id) => (
              <div className="flex flex-col items-start gap-2">
                <MoneyInput field="previousTurnoverCents" labelledBy={id} value={a.previousTurnoverCents} onChange={(v) => save({ previousTurnoverCents: v })} />
                {previous?.partialFrom && a.previousTurnoverCents === undefined && (
                  <Button variant="outline" size="sm" disabled={saving} onClick={() => save({ previousTurnoverCents: previous.cents })}>
                    {formatCents(previous.cents)} bestätigen
                  </Button>
                )}
              </div>
            )}
          </Question>
          {r.taxAdvice && (
            <Question
              label="Steuerberatung in den gebuchten Beratungskosten"
              help={`Unter „Steuer- & Rechtsberatung“ sind ${formatCents(r.taxAdvice.bookedCents)} gebucht. Bei tatsächlichen Ausgaben ist das eine Betriebsausgabe. Bei einer Pauschalierung zählt Steuerberatung stattdessen als Sonderausgabe (Beilage L 1d, KZ 460) und senkt das Einkommen dort, nicht den Gewinn hier. Rechtsberatung ist mit der Pauschale abgegolten.`}
              open={open.has("taxAdviceCents")}
            >
              {(id) => <MoneyInput field="taxAdviceCents" labelledBy={id} value={a.taxAdviceCents} onChange={(v) => save({ taxAdviceCents: v })} />}
            </Question>
          )}
          <Question label="Letztes Jahr mit Basispauschalierung" help="Nur, falls du sie früher genutzt und freiwillig verlassen hast.">
            {(id) => <IntegerInput field="leftBasisYear" labelledBy={id} value={a.leftBasisYear} min={2000} max={r.year - 1} onChange={(v) => save({ leftBasisYear: v })} />}
          </Question>
          <Question label="Letztes Jahr mit Kleinunternehmerpauschalierung" help="Nur, falls du sie früher genutzt und freiwillig verlassen hast.">
            {(id) => <IntegerInput field="leftSmallYear" labelledBy={id} value={a.leftSmallYear} min={2000} max={r.year - 1} onChange={(v) => save({ leftSmallYear: v })} />}
          </Question>
        </div>

        {inputVat && (
          <div className="rounded-lg border px-4 py-3 text-sm">
            <h3 className="font-medium">Zur Information: Vorsteuerpauschale</h3>
            <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted-foreground">
              Unabhängig von der Gewinnermittlung lässt sich auch die Vorsteuer pauschal abziehen: {formatBp(inputVat.rateBp)} des Umsatzes, höchstens{" "}
              {formatCents(inputVat.capCents)}, dazu die Vorsteuer aus Anlagen, Waren und direkten Fremdleistungen. Die Voraussetzungen sind dieselben wie bei der
              Basispauschalierung. Sie bindet zwei Jahre, und die Vorsteuer aus Reverse Charge ist damit abgegolten. nesev rechnet die UVA immer mit der
              tatsächlichen Vorsteuer.
            </p>
            <dl className="mt-3 grid max-w-md grid-cols-[1fr_auto] gap-x-6 gap-y-1">
              <dt>Tatsächliche Vorsteuer {r.year}</dt>
              <dd className="text-right tabular">{formatCents(inputVat.actualCents)}</dd>
              <dt>Mit Vorsteuerpauschale</dt>
              <dd className="text-right tabular">{formatCents(inputVat.flatCents + inputVat.separateCents)}</dd>
            </dl>
          </div>
        )}
      </div>
    </YearCard>
  );
}

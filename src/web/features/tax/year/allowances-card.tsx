import { Link } from "@tanstack/react-router";
import { ALLOWANCE_LABELS } from "@shared/allowances";
import { formatDate } from "@shared/dates";
import { formatBp, formatCents } from "@shared/money";
import { taxParams } from "@shared/tax-params";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { th } from "../components";
import type { AnswerProps } from "./answers-card";
import { Choice, MoneyInput, Question, YearCard } from "./fields";

/** Gewinnfreibetrag, Investitionsfreibetrag, and allowances taxed again after an early disposal. */
export function AllowancesCard({ answers: a, report: r, save }: AnswerProps) {
  const p = taxParams(r.year)!;
  const { result } = r;
  const basic = result.allowances.find((x) => x.kz === "9221");
  // without profit left for it an allowance is worth nothing
  const suggestions = r.suggestions.filter((s) => s.ifbCents || s.gfbCents);
  const open = new Set<string>(r.questions.map((q) => q.field));
  const toggle = (list: number[] | undefined, id: number, on: boolean) => {
    const next = (list ?? []).filter((x) => x !== id);
    if (on) next.push(id);
    return next.length ? next : null;
  };
  return (
    <YearCard
      id="allowances"
      title="Freibeträge"
      hint="Der Grundfreibetrag kommt automatisch. Die beiden Freibeträge für Investitionen wählst du bei der Anlage; pro Anlage ist nur einer möglich."
    >
      <div className="grid gap-4">
        <div className="divide-y rounded-lg border px-4">
          <Question
            label={`Grundfreibetrag: ${formatCents(basic?.amountCents ?? 0)}`}
            help={
              result.correctedProfitCents <= 0
                ? "Bei einem Verlust gibt es keinen Gewinnfreibetrag."
                : `${formatBp(p.profitTiers[0].rateBp)} des Gewinns, höchstens ${formatCents((p.profitTiers[0].widthCents * p.profitTiers[0].rateBp) / 10_000)}. Dafür brauchst du nichts zu investieren. Ein Verzicht ist nur in seltenen Fällen sinnvoll.`
            }
          >
            {(id) => (
              <Choice
                labelledBy={id}
                value={a.waiveBasicAllowance ? "waive" : "use"}
                options={[
                  { value: "use", label: "Nutzen" },
                  { value: "waive", label: "Verzichten" },
                ]}
                onChange={(v) => v && save({ waiveBasicAllowance: v === "waive" ? true : null })}
              />
            )}
          </Question>
        </div>

        {(result.assetAllowances.length > 0 || suggestions.length > 0) && (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={th}>Anlage aus {r.year}</TableHead>
                  <TableHead className={th}>Freibetrag</TableHead>
                  <TableHead className={cn(th, "text-right")}>Kosten</TableHead>
                  <TableHead className={cn(th, "text-right")}>Freibetrag {r.year}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.assetAllowances.map((x) => (
                  <TableRow key={x.assetId} className="hover:bg-transparent">
                    <TableCell className="py-2 whitespace-normal">
                      <AssetLink {...x} />
                    </TableCell>
                    <TableCell className="py-2 whitespace-normal">
                      {ALLOWANCE_LABELS[x.allowance]}
                      {x.rateBp !== null && ` ${formatBp(x.rateBp)}`}
                      <span className="block text-xs text-muted-foreground">KZ {x.kz} · bis {formatDate(x.retentionEnd)} behalten</span>
                    </TableCell>
                    <TableCell className="py-2 text-right tabular">{formatCents(x.costCents)}</TableCell>
                    <TableCell className="py-2 text-right font-medium tabular">{formatCents(x.amountCents)}</TableCell>
                  </TableRow>
                ))}
                {suggestions.map((s) => (
                  <TableRow key={s.assetId} className="hover:bg-transparent">
                    <TableCell className="py-2 whitespace-normal">
                      <AssetLink {...s} />
                    </TableCell>
                    <TableCell className="py-2 whitespace-normal text-muted-foreground">
                      noch keiner gewählt
                      <span className="block text-xs">
                        möglich:{" "}
                        {[
                          !!s.ifbCents && `Investitionsfreibetrag ${formatCents(s.ifbCents)}`,
                          !!s.gfbCents && `Gewinnfreibetrag ${formatCents(s.gfbCents)}`,
                        ]
                          .filter(Boolean)
                          .join(" oder ")}
                      </span>
                    </TableCell>
                    <TableCell className="py-2 text-right tabular">{formatCents(s.costCents)}</TableCell>
                    <TableCell className="py-2 text-right tabular">–</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
              Zum Wählen die Anlage öffnen und bearbeiten. Die möglichen Beträge gelten bei tatsächlichen Ausgaben und nur, wenn die Anlage die dort genannten
              Bedingungen erfüllt. Wertpapiere für den Gewinnfreibetrag (KZ 9229) unterstützt nesev nicht.
            </p>
          </div>
        )}

        {(r.recaptures.length > 0 || a.recaptureIfbCents !== undefined || a.recaptureGfbCents !== undefined) && (
          <div className="divide-y rounded-lg border px-4">
            {r.recaptures.map((x) => (
              <Question
                key={x.assetId}
                label={`${x.number} ${x.name}: am ${formatDate(x.disposalDate)} ausgeschieden`}
                help={
                  x.exempt
                    ? "Höhere Gewalt oder behördlicher Eingriff: Der Freibetrag bleibt erhalten."
                    : `Die Frist von vier Jahren läuft bis ${formatDate(x.retentionEnd)}. Der ${x.kind === "ifb" ? "Investitionsfreibetrag" : "Gewinnfreibetrag"}${x.amountCents === null ? "" : ` (${formatCents(x.amountCents)})`} erhöht deshalb den Gewinn. Ausnahme: höhere Gewalt oder ein behördlicher Eingriff. Höhere Gewalt ist ein außergewöhnliches Ereignis von außen; ob ein Diebstahl oder Brand dazugehört, hängt vom Einzelfall ab.`
                }
                open={open.has("forceMajeureAssetIds") && !x.exempt && !a.ordinaryDisposalAssetIds?.includes(x.assetId)}
              >
                {(id) => (
                  <Choice
                    labelledBy={id}
                    value={x.exempt ? "force" : a.ordinaryDisposalAssetIds?.includes(x.assetId) ? "ordinary" : undefined}
                    options={[
                      { value: "ordinary", label: "Normal" },
                      { value: "force", label: "Höhere Gewalt" },
                    ]}
                    onChange={(v) =>
                      save({
                        forceMajeureAssetIds: toggle(a.forceMajeureAssetIds, x.assetId, v === "force"),
                        ordinaryDisposalAssetIds: toggle(a.ordinaryDisposalAssetIds, x.assetId, v === "ordinary"),
                      })
                    }
                  />
                )}
              </Question>
            ))}
            {(["ifb", "gfb"] as const)
              // a stored amount stays visible (and can be cleared) when nothing is taxed again anymore
              .filter((kind) => r.recaptures.some((x) => x.kind === kind) || a[kind === "ifb" ? "recaptureIfbCents" : "recaptureGfbCents"] !== undefined)
              .map((kind) => {
                const field = kind === "ifb" ? "recaptureIfbCents" : "recaptureGfbCents";
                const stale = a[field] !== undefined && !r.recaptures.some((x) => x.kind === kind && !x.exempt);
                return (
                  <Question
                    key={kind}
                    label={`Damals geltend gemachter ${kind === "ifb" ? "Investitionsfreibetrag" : "Gewinnfreibetrag"}, insgesamt`}
                    help={
                      stale ? (
                        <span className="text-warning">Ohne Wirkung: {r.year} wird keiner nachversteuert. Zum Löschen das Feld leeren.</span>
                      ) : (
                        "Die Summe aus den Erklärungen der Anschaffungsjahre, für alle oben genannten Anlagen zusammen, die nicht durch höhere Gewalt ausgeschieden sind. Nur nötig, wenn nesev einen Betrag nicht kennt oder damals ein anderer in der Erklärung stand: Dein Eintrag ersetzt die berechnete Summe zur Gänze."
                      )
                    }
                    open={open.has(field)}
                  >
                    {(id) => <MoneyInput field={field} labelledBy={id} value={a[field]} onChange={(v) => save({ [field]: v })} />}
                  </Question>
                );
              })}
          </div>
        )}
      </div>
    </YearCard>
  );
}

function AssetLink({ assetId, number, name }: { assetId: number; number: string; name: string }) {
  return (
    <Link to="/assets/$id" params={{ id: assetId }} className="font-medium hover:underline">
      <span className="tabular">{number}</span> {name}
    </Link>
  );
}


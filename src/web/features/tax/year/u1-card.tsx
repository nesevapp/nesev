import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Download, Info } from "lucide-react";
import { formatDate } from "@shared/dates";
import { formatCents } from "@shared/money";
import { U1_PERIOD_STATE_LABELS } from "@shared/u1";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { apiErrorMessage, u1FinanzOnlineQuery, u1Query, u1Urls, type U1View } from "@/sdk";
import { CopyButton, SectionHeader, th, Warnings } from "../components";
import { FinanzOnlinePopover } from "../finanzonline-button";
import { InfoRows, KzTable } from "../uva-section";
import { YearCard } from "./fields";

/** Umsatzsteuererklärung (U 1): Kennzahlen, comparison with the filed UVAs, file for FinanzOnline. */
export function U1Card({ year, trade }: { year: number; trade: boolean }) {
  const { data, error } = useQuery(u1Query(year));
  const [showAnyway, setShowAnyway] = useState(false);
  if (!data) return error ? <p className="text-sm text-danger">{apiErrorMessage(error)}</p> : null;
  const visible = data.required || showAnyway;

  return (
    <YearCard
      id="u1"
      title="Umsatzsteuererklärung (U 1)"
      hint={`Umsatzsteuer für das ganze Jahr ${year}. Elektronisch abzugeben bis ${formatDate(data.dueDate)}.`}
      action={
        visible && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" asChild>
              <a href={u1Urls.csv(year)} download>
                <Download /> CSV
              </a>
            </Button>
            <U1FileButton year={year} />
          </div>
        )
      }
    >
      <div className="space-y-6">
        {data.reason && (
          <div className="flex gap-3 rounded-lg border bg-muted/30 p-4 text-sm">
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="space-y-2">
              <p>{data.reason}</p>
              {!data.required && !showAnyway && (
                <button type="button" className="text-xs underline underline-offset-2" onClick={() => setShowAnyway(true)}>
                  Kennzahlen trotzdem anzeigen
                </button>
              )}
            </div>
          </div>
        )}
        {visible && (
          <>
            <Balance data={data} />
            <Warnings items={data.warnings} assets={data.incompleteSales} />
            <KzTable data={data} title="Kennzahlen U 1" hint="Die Steuer je Steuersatz und KZ 095 berechnet FinanzOnline selbst." />
            <Comparison data={data} />
            {data.info.some((i) => i.sources.length > 0) && (
              <section>
                <SectionHeader title="Nicht in der U 1" hint="Umsätze mit Leistungsort im Ausland gehören weder in KZ 000 noch in KZ 021." />
                <InfoRows info={data.info} />
              </section>
            )}
            {trade && (
              <p className="max-w-prose text-xs text-muted-foreground">
                Als Mitglied der Wirtschaftskammer die Angaben zur Kammerumlage in FinanzOnline ergänzen: nesev füllt sie nicht aus.
              </p>
            )}
          </>
        )}
      </div>
    </YearCard>
  );
}

function Balance({ data: { reconciliation: c, vatCents, inputVatCents } }: { data: U1View }) {
  const cells = [
    {
      label: c.annualCents < 0 ? "Gutschrift laut U 1 (KZ 095)" : "Zahllast laut U 1 (KZ 095)",
      cents: c.annualCents,
      note: `USt ${formatCents(vatCents)} − Vorsteuer ${formatCents(inputVatCents)}`,
    },
    { label: "In UVAs gemeldet", cents: c.reportedCents, note: "Laut den in nesev als abgegeben markierten UVAs, nicht laut Zahlungen" },
    {
      label: `${c.balanceCents < 0 ? "Gutschrift" : c.balanceCents > 0 ? "Restschuld" : "Nichts offen"}${c.complete ? "" : " (vorläufig)"}`,
      cents: Math.abs(c.balanceCents),
      note: c.missing.length ? `Noch ohne ${c.missing.length === 1 ? c.missing[0] : `${c.missing.length} nicht abgegebene Zeiträume`}` : "U 1 abzüglich gemeldeter UVAs",
      warn: !c.complete,
    },
  ];
  return (
    <div className="grid gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3">
      {cells.map((x, i) => (
        <div key={i} className="bg-background p-4">
          <div className="text-xs text-muted-foreground">{x.label}</div>
          <div className="mt-1.5 flex items-center gap-1">
            <span className="text-xl font-semibold tracking-tight tabular">{formatCents(x.cents)}</span>
            {i === 0 && <CopyButton cents={x.cents} label="KZ 095" />}
          </div>
          <div className={cn("mt-1 text-xs text-muted-foreground", x.warn && "text-warning")}>{x.note}</div>
        </div>
      ))}
    </div>
  );
}

function Comparison({ data: { reconciliation: c } }: { data: U1View }) {
  return (
    <section>
      <SectionHeader
        title="Vergleich mit den UVAs"
        hint={
          <span className="block max-w-prose">
            Was du gemeldet hast, nicht was du bezahlt hast. Die tatsächliche Restschuld hängt davon ab, was auf deinem Abgabenkonto gebucht ist
            (in FinanzOnline abfragbar).
          </span>
        }
      />
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={th}>Zeitraum</TableHead>
              <TableHead className={th}>Stand</TableHead>
              <TableHead className={cn(th, "text-right")}>KZ 095 gemeldet</TableHead>
              <TableHead className={cn(th, "text-right")}>KZ 095 aktuell</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {c.periods.map((p) => (
              <TableRow key={p.key} className="hover:bg-transparent">
                <TableCell className="py-1.5">
                  <Link to="/tax" search={{ tab: "uva", period: p.key }} className="underline-offset-2 hover:underline">
                    {p.label}
                  </Link>
                </TableCell>
                <TableCell className={cn("py-1.5 text-muted-foreground", (p.state === "open" || p.state === "correcting") && "text-warning")}>
                  {U1_PERIOD_STATE_LABELS[p.state]}
                  {p.state === "filed" && p.filedOn && ` am ${formatDate(p.filedOn)}`}
                </TableCell>
                <TableCell className="py-1.5 text-right tabular">{p.reportedCents == null ? "–" : formatCents(p.reportedCents)}</TableCell>
                <TableCell className={cn("py-1.5 text-right tabular", p.reportedCents === p.liveCents && "text-muted-foreground")}>{formatCents(p.liveCents)}</TableCell>
              </TableRow>
            ))}
            <TableRow className="font-medium hover:bg-transparent">
              <TableCell className="py-2" colSpan={2}>
                Summe
              </TableCell>
              <TableCell className="py-2 text-right tabular">{formatCents(c.reportedCents)}</TableCell>
              <TableCell className="py-2 text-right tabular">{formatCents(c.liveCents)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
      {c.differences.length > 0 && c.reportedCount > 0 && <Differences items={c.differences} />}
    </section>
  );
}

function Differences({ items }: { items: U1View["reconciliation"]["differences"] }) {
  return (
    <details className="mt-3 rounded-lg border">
      <summary className="cursor-pointer px-4 py-3 text-sm">
        {items.length === 1 ? "Eine Kennzahl weicht" : `${items.length} Kennzahlen weichen`} von der Summe der gemeldeten UVAs ab
      </summary>
      <div className="overflow-x-auto border-t">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={cn(th, "w-16")}>KZ</TableHead>
              <TableHead className={th}>Grund</TableHead>
              <TableHead className={cn(th, "text-right")}>UVAs</TableHead>
              <TableHead className={cn(th, "text-right")}>U 1</TableHead>
              <TableHead className={cn(th, "text-right")}>Differenz</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((d) => (
              <TableRow key={d.kz} className="hover:bg-transparent">
                <TableCell className="py-1.5 align-top tabular" title={d.label}>
                  {d.kz}
                </TableCell>
                <TableCell className="py-1.5 align-top whitespace-normal">
                  {d.reasons.map((r) => (
                    <div key={r.text}>
                      {r.text}
                      {d.reasons.length > 1 && <span className="text-muted-foreground tabular"> ({formatCents(r.amountCents)})</span>}
                    </div>
                  ))}
                </TableCell>
                <TableCell className="py-1.5 text-right align-top tabular">{formatCents(d.reportedCents)}</TableCell>
                <TableCell className="py-1.5 text-right align-top tabular">{formatCents(d.annualCents)}</TableCell>
                <TableCell className="py-1.5 text-right align-top tabular">{formatCents(d.differenceCents)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </details>
  );
}

function U1FileButton({ year }: { year: number }) {
  const [open, setOpen] = useState(false);
  const check = useQuery({ ...u1FinanzOnlineQuery(year), enabled: open });
  return (
    <FinanzOnlinePopover label="U 1" href={u1Urls.xml(year)} check={check} open={open} setOpen={setOpen}>
      {/* test transmission and protocol: bmf.gv.at → Informationen für Softwarehersteller → Informationen für die Datenstromübermittlung */}
      {(fastnr) => (
        <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
          <li>
            Datei herunterladen und in FinanzOnline unter <span className="text-foreground">Eingaben → Übermittlungen → Datei-Upload</span> bei den
            Jahreserklärungen hochladen (Steuernummer {fastnr}).
          </li>
          <li>
            Am besten zuerst als <span className="text-foreground">Testübermittlung</span>: Sie wird geprüft, gilt aber nicht als eingebracht. Das
            Ergebnis steht im Protokoll in deinen Nachrichten.
          </li>
          <li>Ohne Fehler: dieselbe Datei als echte Übermittlung senden.</li>
          <li>Eingebracht ist die Erklärung erst, wenn das Protokoll in den Nachrichten es bestätigt. Die Werte dort mit dieser Seite vergleichen.</li>
        </ol>
      )}
    </FinanzOnlinePopover>
  );
}

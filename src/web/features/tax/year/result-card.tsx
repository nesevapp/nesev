import type { YearEndReport, YearEndRow } from "@shared/year-end";
import { formatCents } from "@shared/money";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { CopyButton } from "../components";
import { YearCard } from "./fields";

/** The figures of the E 1a in the order of the form. */
export function ResultCard({ report: { result: x, ...r } }: { report: YearEndReport }) {
  return (
    <YearCard
      id="result"
      title="Ergebnis"
      hint={`${x.label}${x.form === "E1a" ? ", Kennzahlen der Beilage E 1a (Stand Formular 2025)" : ""}. ${r.complete ? "Alle nötigen Fragen sind beantwortet." : r.blockers.length ? "Nicht vollständig: siehe Hinweis oben." : "Vorläufig, solange Fragen offen sind."}`}
    >
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableBody>
            <Heading>Betriebseinnahmen</Heading>
            <Rows rows={x.income} />
            <Heading>Betriebsausgaben</Heading>
            <Rows rows={x.expenses} />
            <Total label={x.profitCents < 0 ? "Verlust" : "Gewinn"} cents={x.profitCents} />
            {x.corrections.length > 0 && (
              <>
                <Heading>Korrekturen</Heading>
                <Rows rows={x.corrections} />
                <Total label={`${x.correctedProfitCents < 0 ? "Verlust" : "Gewinn"} nach Korrekturen`} cents={x.correctedProfitCents} />
              </>
            )}
            {(x.allowances.length > 0 || r.basicAllowanceWaived) && (
              <>
                <Heading>Gewinnfreibetrag</Heading>
                <Rows rows={x.allowances} />
                {r.basicAllowanceWaived && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell />
                    <TableCell className="py-1.5 whitespace-normal" colSpan={2}>
                      Auf den Grundfreibetrag wird verzichtet (im Formular ankreuzen)
                    </TableCell>
                  </TableRow>
                )}
              </>
            )}
            <Total strong label={`Steuerlicher ${x.taxProfitCents < 0 ? "Verlust" : "Gewinn"}`} cents={x.taxProfitCents} />
          </TableBody>
        </Table>
      </div>
    </YearCard>
  );
}

function Heading({ children }: { children: string }) {
  return (
    <TableRow className="bg-muted/30 hover:bg-muted/30">
      <TableCell colSpan={3} className="py-1.5 text-xs font-medium text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

function Rows({ rows }: { rows: YearEndRow[] }) {
  return rows.map((r) => (
    <TableRow key={r.kz ?? r.label} className="hover:bg-transparent">
      <TableCell className="w-16 py-1.5 align-baseline tabular">{r.kz}</TableCell>
      <TableCell className="py-1.5 align-baseline whitespace-normal">
        {r.label}
        {r.note && <span className="block text-xs text-muted-foreground">{r.note}</span>}
      </TableCell>
      <TableCell className="py-1.5 text-right align-baseline tabular">
        <span className="inline-flex items-center gap-0.5">
          {formatCents(r.amountCents)}
          {r.kz ? <CopyButton cents={r.amountCents} label={`KZ ${r.kz}`} /> : <span className="w-7" />}
        </span>
      </TableCell>
    </TableRow>
  ));
}

function Total({ label, cents, strong }: { label: string; cents: number; strong?: boolean }) {
  return (
    <TableRow className={cn("font-medium hover:bg-transparent", strong && "border-t-2 text-base font-semibold")}>
      <TableCell />
      <TableCell className="py-2">{label}</TableCell>
      <TableCell className="py-2 pr-11 text-right tabular">{formatCents(cents)}</TableCell>
    </TableRow>
  );
}

import type { YearEndReport, YearEndRow } from "@shared/year-end";
import { formatCents } from "@shared/money";
import { Table, TableBody } from "@/components/ui/table";
import { YearCard } from "./fields";
import { BasicAllowanceWaived, FormHeading, FormRow, FormTotal } from "./form-table";

/**
 * Result of the Kleinunternehmerpauschalierung: it needs the form E 1a-K, which nesev doesn't fill, so there are no
 * Kennzahlen here. For the other methods the page shows the Beilage E 1a (e1a-card.tsx) instead.
 */
export function ResultCard({ report: { result: x, ...r } }: { report: YearEndReport }) {
  return (
    <YearCard id="result" title="Ergebnis" hint={`${x.label}. ${r.complete ? "Alle nötigen Fragen sind beantwortet." : "Vorläufig, solange Fragen offen sind."}`}>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableBody>
            <FormHeading>Betriebseinnahmen</FormHeading>
            <Rows rows={x.income} />
            <FormHeading>Betriebsausgaben</FormHeading>
            <Rows rows={x.expenses} />
            <FormTotal label={x.profitCents < 0 ? "Verlust" : "Gewinn"} cents={x.profitCents} />
            {x.corrections.length > 0 && (
              <>
                <FormHeading>Korrekturen</FormHeading>
                <Rows rows={x.corrections} />
                <FormTotal label={`${x.correctedProfitCents < 0 ? "Verlust" : "Gewinn"} nach Korrekturen`} cents={x.correctedProfitCents} />
              </>
            )}
            {(x.allowances.length > 0 || r.basicAllowanceWaived) && (
              <>
                <FormHeading>Gewinnfreibetrag</FormHeading>
                <Rows rows={x.allowances} />
                {r.basicAllowanceWaived && <BasicAllowanceWaived />}
              </>
            )}
            <FormTotal strong label={`Steuerlicher ${x.taxProfitCents < 0 ? "Verlust" : "Gewinn"}`} cents={x.taxProfitCents} />
          </TableBody>
        </Table>
      </div>
    </YearCard>
  );
}

function Rows({ rows }: { rows: YearEndRow[] }) {
  return rows.map((r) => (
    <FormRow key={r.label} label={r.label} note={r.note}>
      {formatCents(r.amountCents)}
      {/* room of the copy button in the other forms */}
      <span className="w-7" />
    </FormRow>
  ));
}

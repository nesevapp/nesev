import { formatCents } from "@shared/money";
import { type AfaYear, afaShare } from "@shared/assets";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

const th = "h-8 text-xs font-medium text-muted-foreground";

/**
 * AfA schedule: one row per year (book value 1.1., AfA, disposal write-off, book value 31.12.). With a business
 * share below 100 % also the business part (Betriebsausgabe) and the Privatanteil of AfA + write-off.
 */
export function ScheduleTable({
  rows,
  highlightYear,
  compact,
  businessShareBp = 10000,
}: {
  rows: AfaYear[];
  highlightYear?: number;
  compact?: boolean;
  businessShareBp?: number;
}) {
  const hasDisposal = rows.some((r) => r.disposalCents);
  const split = businessShareBp < 10000;
  // the compact preview (asset dialog) is narrow: with a share it shows AfA and its business part only (the dialog
  // states the private part above the table)
  const showStart = !(compact && split);
  const showPrivate = split && !compact;
  const cell = compact ? "py-1" : "py-1.5";
  if (rows.length === 0) return <p className="py-4 text-center text-sm text-muted-foreground">Keine AfA (Anschaffungskosten fehlen).</p>;
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className={th}>Jahr</TableHead>
          {showStart && <TableHead className={cn(th, "text-right")}>Buchwert 1.1.</TableHead>}
          <TableHead className={cn(th, "text-right")}>AfA</TableHead>
          {hasDisposal && <TableHead className={cn(th, "text-right")}>Restbuchwert-Abgang</TableHead>}
          {split && <TableHead className={cn(th, "text-right")}>betrieblich</TableHead>}
          {showPrivate && <TableHead className={cn(th, "text-right")}>privat</TableHead>}
          <TableHead className={cn(th, "text-right")}>Buchwert 31.12.</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => {
          const share = afaShare(r, businessShareBp);
          return (
            <TableRow key={r.year} className={cn("hover:bg-transparent", r.year === highlightYear && "bg-muted/40 font-medium")}>
              <TableCell className={cn(cell, "tabular")}>{r.year}</TableCell>
              {showStart && <TableCell className={cn(cell, "text-right tabular")}>{formatCents(r.startCents)}</TableCell>}
              <TableCell className={cn(cell, "text-right tabular")}>{formatCents(r.afaCents)}</TableCell>
              {hasDisposal && <TableCell className={cn(cell, "text-right tabular")}>{r.disposalCents ? formatCents(r.disposalCents) : "–"}</TableCell>}
              {split && <TableCell className={cn(cell, "text-right tabular")}>{formatCents(share.businessCents)}</TableCell>}
              {showPrivate && <TableCell className={cn(cell, "text-right tabular text-muted-foreground")}>{formatCents(share.privateCents)}</TableCell>}
              <TableCell className={cn(cell, "text-right tabular")}>{formatCents(r.endCents)}</TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

import type { ReactNode } from "react";
import { formatCents } from "@shared/money";
import { TableCell, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

// Rows of a form as a table: Kennzahl, description, amount (E 1a, E 1, and the result of the flat rate).

export function FormHeading({ children }: { children: string }) {
  return (
    <TableRow className="bg-muted/30 hover:bg-muted/30">
      <TableCell colSpan={3} className="py-1.5 text-xs font-medium text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

export function FormRow({ kz, label, note, children }: { kz?: string; label: ReactNode; note?: string; children: ReactNode }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="w-16 py-1.5 align-baseline tabular">{kz}</TableCell>
      <TableCell className="py-1.5 align-baseline whitespace-normal">
        {label}
        {note && <span className="block text-xs text-muted-foreground">{note}</span>}
      </TableCell>
      <TableCell className="py-1.5 text-right align-baseline tabular">
        <span className="inline-flex items-center gap-0.5">{children}</span>
      </TableCell>
    </TableRow>
  );
}

export function FormTotal({ label, cents, strong }: { label: string; cents: number; strong?: boolean }) {
  return (
    <TableRow className={cn("font-medium hover:bg-transparent", strong && "border-t-2 text-base font-semibold")}>
      <TableCell />
      <TableCell className="py-2">{label}</TableCell>
      <TableCell className="py-2 pr-9.5 text-right tabular">{formatCents(cents)}</TableCell>
    </TableRow>
  );
}

/** The box in the form instead of an amount. */
export function BasicAllowanceWaived() {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell />
      <TableCell colSpan={2} className="py-1.5 whitespace-normal">
        „Auf den Grundfreibetrag wird verzichtet“ ankreuzen
      </TableCell>
    </TableRow>
  );
}

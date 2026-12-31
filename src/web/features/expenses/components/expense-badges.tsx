import { todayIso } from "@shared/dates";
import { cn } from "@/lib/utils";

const BADGE = "inline-flex h-5 items-center rounded-full border px-2 text-xs font-medium whitespace-nowrap";

export function IncompleteBadge({ className }: { className?: string }) {
  return (
    <span className={cn(BADGE, "border-dashed border-warning-border bg-warning-muted text-warning", className)}>
      Unvollständig
    </span>
  );
}

export function EuroMissingBadge({ className }: { className?: string }) {
  return (
    <span className={cn(BADGE, "border-dashed border-warning-border bg-warning-muted text-warning", className)} title="Rechnung in Fremdwährung: zählt erst mit, wenn der Euro-Betrag feststeht">
      Euro-Betrag fehlt
    </span>
  );
}

/** Status badges for the editor title: unvollständig / Euro-Betrag fehlt, bezahlt / offen / überfällig. */
export function ExpenseBadges({
  expense,
}: {
  expense: { incomplete: boolean; euroMissing: boolean; paidAt: string | null; dueDate: string | null };
}) {
  const overdue = !expense.paidAt && !!expense.dueDate && expense.dueDate < todayIso();
  return (
    <span className="flex items-center gap-1.5">
      {expense.incomplete ? <IncompleteBadge /> : expense.euroMissing && <EuroMissingBadge />}
      {expense.paidAt ? (
        <span className={cn(BADGE, "border-success-border bg-success-muted text-success")}>Bezahlt</span>
      ) : overdue ? (
        <span className={cn(BADGE, "border-danger-border bg-danger-muted text-danger")}>Überfällig</span>
      ) : (
        <span className={cn(BADGE, "border-border text-muted-foreground")}>Offen</span>
      )}
    </span>
  );
}

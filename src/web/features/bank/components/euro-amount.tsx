import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { rateText, rateWarning } from "@shared/currency";
import { formatCents } from "@shared/money";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { MatchSuggestion } from "@/sdk";

// Matching a booking to a receipt in a foreign currency writes its euro amount.

export interface EuroAllocation {
  s: MatchSuggestion;
  amountCents: number;
}

/** The expense's euro amount after the allocation. */
const euroAfter = ({ s, amountCents }: EuroAllocation) => (s.bankCents ?? 0) + amountCents;

/** "Euro-Betrag übernommen: € 0,52 (1 € = 1,0962 USD)", null when the allocation doesn't set one */
export function euroSetText(a: EuroAllocation): string | null {
  if (!a.s.original) return null;
  const rate = rateText(a.s.original, euroAfter(a));
  return `Euro-Betrag ${a.s.bankCents === null ? "übernommen" : "erhöht auf"}: ${formatCents(euroAfter(a))}${rate ? ` (${rate})` : ""}`;
}

/** Warnings about exchange rates that can't be: to confirm before assigning. */
export const rateWarnings = (allocations: readonly EuroAllocation[]): string[] =>
  allocations.flatMap((a) => (a.s.original && rateWarning(a.s.original, euroAfter(a))) || []);

/** Shows what to check in the expense (VAT treatment, several lines) after the match. */
export function useMatchHints() {
  const navigate = useNavigate();
  return (allocations: readonly EuroAllocation[]) => {
    for (const { s } of allocations) {
      if (s.hints.length)
        toast.warning(`${s.number || s.name}: bitte prüfen`, {
          description: s.hints.join(" "),
          duration: 15_000,
          action: { label: "Ausgabe öffnen", onClick: () => void navigate({ to: "/expenses/$id", params: { id: s.id } }) },
        });
    }
  };
}

/** Asks before a booking with an impossible exchange rate becomes the euro amount. */
export function RateConfirm({ warnings, onConfirm, onClose }: { warnings: readonly string[]; onConfirm: () => void; onClose: () => void }) {
  return (
    <AlertDialog open={warnings.length > 0} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Trotzdem zuordnen?</AlertDialogTitle>
          <AlertDialogDescription>
            {warnings.join(" ")} Vielleicht gehört die Buchung zu einer anderen Ausgabe. Ist es eine Teilzahlung oder eine Gebühr, ordne die übrigen
            Abbuchungen danach auch zu: such die Ausgabe dazu unter „Manuell zuordnen“.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Abbrechen</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Zuordnen</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

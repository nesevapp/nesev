import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { formatDate, todayIso } from "@shared/dates";
import { formatCents } from "@shared/money";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiErrorMessage, documentPaymentsQuery, useChangeDocumentStatus } from "@/sdk";

/** "Als bezahlt markieren" with the payment date. Says so when the bank payments cover only a part: the rest then counts as received. */
export function MarkPaidDialog({ invoice, onClose }: { invoice: { id: number; number: string | null; grossCents: number }; onClose: () => void }) {
  const [paidAt, setPaidAt] = useState(todayIso());
  const { data: payments } = useQuery(documentPaymentsQuery(invoice.id));
  const changeStatus = useChangeDocumentStatus();
  const openCents = payments?.openCents ?? invoice.grossCents;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!paidAt) return;
    changeStatus.mutate(
      { id: invoice.id, json: { action: "paid", paidAt } },
      {
        onSuccess: () => {
          toast.success(`${invoice.number ?? "Rechnung"} als bezahlt markiert`);
          onClose();
        },
        onError: (err) => toast.error(apiErrorMessage(err)),
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Als bezahlt markieren</DialogTitle>
            <DialogDescription className="tabular">
              {invoice.number} · {formatCents(invoice.grossCents)}
              {openCents !== invoice.grossCents && ` · offen ${formatCents(openCents)}`}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2 py-4">
            <Label htmlFor="paid-at">Zahlungsdatum</Label>
            <Input id="paid-at" type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} className="tabular" autoFocus />
            {payments?.partial && (
              <div className="mt-2 space-y-1.5 rounded-md border border-warning-border bg-warning-muted px-3 py-2 text-sm text-warning">
                <p>
                  Über die Bank sind {formatCents(payments.paidCents)} eingegangen. Der Rest von {formatCents(openCents)} zählt dann als{" "}
                  {paidAt ? `am ${formatDate(paidAt)} ` : ""}erhalten, also als Einnahme mit Umsatzsteuer.
                </p>
                <p>
                  Zahlt der Kunde den Rest nicht (Skonto, Abzug, Ausfall), erstelle stattdessen eine Gutschrift über {formatCents(openCents)}. Dann
                  stimmen Umsatz und Umsatzsteuer.
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={!paidAt || changeStatus.isPending}>
              Bezahlt
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

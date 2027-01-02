import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { CheckCheck, Loader2 } from "lucide-react";
import { toast } from "sonner";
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
import { Button } from "@/components/ui/button";
import { pickReceiptFiles } from "@/features/expenses/components/file-drop";
import { senderLabel, subjectLabel } from "@/features/mails/mail-labels";
import { ShowMailButton } from "@/features/mails/show-mail-button";
import { singleClick } from "@/lib/single-click";
import { apiErrorMessage, type MailReview, useAnalyzeReceipts, useMailReviewsDone, useMailReviewsRetry, useMailReviewToExpense, useUploadReceipt } from "@/sdk";
import { formatTimestamp, receiptFileError } from "./inbox-files";

/** the most ids one request takes (mailReviewIdsSchema) */
const MAX_IDS = 500;

/** "Mails prüfen": mails nesev could not (completely) take receipts from. */
export function MailReviews({ reviews, canFetch }: { reviews: MailReview[]; canFetch: boolean }) {
  const navigate = useNavigate();
  const done = useMailReviewsDone();
  const retry = useMailReviewsRetry();
  const toExpense = useMailReviewToExpense();
  const upload = useUploadReceipt();
  const analyze = useAnalyzeReceipts();
  /** what "Alle erledigt" is about: the entries listed when it was clicked, not ones that arrive meanwhile */
  const [asked, setAsked] = useState<number[]>([]);
  const [confirm, setConfirm] = useState(false);
  /** entry whose mail already gave a receipt: asked first, or the payment might be booked twice */
  const [again, setAgain] = useState<{ id: number; invoice?: File } | null>(null);
  const busy = done.isPending || retry.isPending || toExpense.isPending || upload.isPending || analyze.isPending;
  const onError = (err: unknown) => toast.error(apiErrorMessage(err));

  const onAllDone = async () => {
    try {
      let count = 0;
      for (let i = 0; i < asked.length; i += MAX_IDS) count += (await done.mutateAsync(asked.slice(i, i + MAX_IDS))).done;
      toast.success(count === 1 ? "1 Mail erledigt" : `${count} Mails erledigt`);
    } catch (err) {
      onError(err);
    }
  };

  const onRetry = (id: number) =>
    retry.mutate([id], { onSuccess: ({ retried }) => void (retried && toast.info("Die Mail wird erneut abgerufen.")), onError });

  /**
   * The click also starts the Belegerkennung; the editor takes over what it finds, unsaved. With `invoice` that file is
   * the receipt, and the mail stays with the expense.
   */
  const onExpense = async (id: number, invoice?: File) => {
    try {
      const expense = await toExpense.mutateAsync(id);
      // the expense exists: without the file it is marked "Rechnung fehlt", and the file can be added there
      if (invoice) await upload.mutateAsync({ id: expense.id, file: invoice }).catch((err) => toast.error(`Rechnung nicht gespeichert: ${apiErrorMessage(err)}`));
      await analyze.mutateAsync([expense.id]).catch((err) => toast.error(`Analyse nicht gestartet: ${apiErrorMessage(err)}`));
      void navigate({ to: "/expenses/$id", params: { id: expense.id }, state: { fillFromAnalysis: true } });
    } catch (err) {
      onError(err);
    }
  };

  const start = (r: MailReview, invoice?: File) => (r.receiptTaken ? setAgain({ id: r.id, invoice }) : void onExpense(r.id, invoice));

  /** Checked before anything is created: a refused file would use up the entry. */
  const onInvoice = (r: MailReview, file: File) => {
    const error = receiptFileError(file);
    if (error) toast.error(error);
    else start(r, file);
  };

  return (
    <section className="mb-6" aria-labelledby="mail-reviews">
      <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id="mail-reviews" className="text-sm font-medium">
          Mails prüfen <span className="font-normal text-muted-foreground tabular">({reviews.length})</span>
        </h2>
        <p className="order-last w-full text-sm text-muted-foreground sm:order-none sm:w-auto sm:flex-1">Hier fehlt vielleicht ein Beleg, bitte sieh nach.</p>
        {reviews.length > 1 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto text-muted-foreground"
            disabled={busy}
            onClick={() => {
              setAsked(reviews.map((r) => r.id));
              setConfirm(true);
            }}
          >
            {done.isPending ? <Loader2 className="animate-spin" /> : <CheckCheck />}
            Alle erledigt
          </Button>
        )}
      </div>
      {/* scrolls on its own: a long list must not push the receipts out of reach */}
      <ul className="max-h-96 divide-y overflow-y-auto rounded-lg border">
        {reviews.map((r) => {
          const date = r.sentAt ?? r.receivedAt;
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 text-sm">
              <div className="min-w-64 flex-1">
                <div className="truncate font-medium" title={r.subject}>
                  {subjectLabel(r.subject)}
                </div>
                <div className="truncate text-xs text-muted-foreground" title={r.sender}>
                  {senderLabel(r.sender)}
                  {date && ` · ${formatTimestamp(date)}`}
                </div>
                <div className="mt-0.5 text-xs break-words text-warning">{r.reason}</div>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {r.mailId !== null && (
                  <>
                    <ShowMailButton
                      mails={[{ id: r.mailId, sender: r.sender, subject: r.subject, sentAt: r.sentAt, invoiceMissing: r.invoiceMissing }]}
                      variant="ghost"
                      size="xs"
                    />
                    {r.invoiceMissing && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={busy}
                        title="Legt eine Ausgabe mit dieser Datei als Beleg an. Die Mail bleibt dabei."
                        onClick={() => pickReceiptFiles(false, ([file]) => file && onInvoice(r, file))}
                      >
                        {upload.isPending && toExpense.variables === r.id && <Loader2 className="animate-spin" />}
                        Rechnung hochladen
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      title="Legt eine Ausgabe an, die Mail ist ihr Beleg. Betrag und Position liest die Belegerkennung aus dem Text."
                      {...singleClick(() => start(r))}
                    >
                      {(toExpense.isPending || analyze.isPending) && toExpense.variables === r.id && <Loader2 className="animate-spin" />}
                      Ausgabe aus Mail anlegen
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy || !canFetch}
                  title={canFetch ? undefined : "Der Mail-Abruf ist pausiert"}
                  {...singleClick(() => onRetry(r.id))}
                >
                  Erneut abrufen
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  title="In den Verlauf verschieben. Die gespeicherte Kopie wird gelöscht, außer ein Beleg braucht sie."
                  {...singleClick(() => done.mutate([r.id], { onError }))}
                >
                  Erledigt
                </Button>
              </div>
            </li>
          );
        })}
      </ul>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Alle {asked.length} Mails erledigt?</AlertDialogTitle>
            <AlertDialogDescription>
              Sie kommen in den Verlauf, und ihre gespeicherten Kopien werden gelöscht, außer ein Beleg braucht sie. In deinem
              Postfach ändert sich nichts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction {...singleClick(() => void onAllDone())}>Alle erledigt</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={again !== null} onOpenChange={(open) => !open && setAgain(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Noch eine Ausgabe aus dieser Mail?</AlertDialogTitle>
            <AlertDialogDescription>
              Aus dieser Mail wurde schon ein Beleg übernommen. Geht es um dieselbe Zahlung, würdest du sie doppelt buchen.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction {...singleClick(() => again && void onExpense(again.id, again.invoice))}>Trotzdem anlegen</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

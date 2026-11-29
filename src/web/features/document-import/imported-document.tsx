import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { FileUp, Undo2 } from "lucide-react";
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
import { apiErrorMessage, documentImportInfoQuery, useUndoDocumentImport } from "@/sdk";

/**
 * Note on an imported invoice's view: where it came from, that its PDF is the original (never re-rendered, no
 * e-invoice), and „Import rückgängig machen“ while nothing references it.
 */
export function ImportedDocumentNote({
  documentId,
  number,
  externalInvoicePaid = null,
  title = "",
}: {
  documentId: number;
  number: string | null;
  /** standalone storno of an invoice outside nesev: was it paid? */
  externalInvoicePaid?: boolean | null;
  title?: string;
}) {
  const navigate = useNavigate();
  const { data: info } = useQuery(documentImportInfoQuery(documentId));
  const undo = useUndoDocumentImport();
  const [confirm, setConfirm] = useState(false);
  const blocked = (info?.blockers.length ?? 0) > 0;

  const onUndo = () =>
    undo.mutate(documentId, {
      onSuccess: ({ importId }) => {
        toast.success(`Import von ${number ?? "der Rechnung"} rückgängig gemacht`, { description: "Die PDF liegt wieder zum Import bereit." });
        if (importId) void navigate({ to: "/invoices/import/$id", params: { id: importId } });
        else void navigate({ to: "/invoices/import" });
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });

  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
      <FileUp className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        Aus einem früheren Programm importiert{info?.fileName ? <> („{info.fileName}“)</> : null}. Das PDF ist das Original und wird
        nie neu erzeugt; E-Rechnungen gibt es dafür nur aus dem ursprünglichen Programm.
        {externalInvoicePaid != null && (
          <span className="mt-1 block text-foreground">
            Ursprüngliche Rechnung {/Rechnung\s+(\S+)/.exec(title)?.[1] ?? "(nicht in nesev)"}: {externalInvoicePaid ? "bezahlt" : "nicht bezahlt"}
            <span className="text-muted-foreground">
              {" "}
              – {externalInvoicePaid ? "das Storno mindert EAR und Ist-UVA" : "keine Wirkung auf EAR und Ist-UVA, nur die Soll-UVA wird berichtigt"}. Ändern:
              Import rückgängig machen und neu importieren.
            </span>
          </span>
        )}
      </span>
      <Button
        variant="ghost"
        size="sm"
        disabled={!info || blocked || undo.isPending}
        title={blocked ? `Nicht möglich, die Rechnung wird verwendet: ${info!.blockers.join(", ")}` : undefined}
        onClick={() => setConfirm(true)}
      >
        <Undo2 />
        Import rückgängig machen
      </Button>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Import rückgängig machen?</AlertDialogTitle>
            <AlertDialogDescription>
              Die Rechnung {number} wird gelöscht und zählt nicht mehr in UVA, EAR und Dashboard. Die PDF liegt danach wieder unter
              „Rechnungen importieren“ und kann korrigiert erneut importiert werden. Ein beim Import neu angelegter Kunde bleibt
              bestehen.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction onClick={onUndo}>Rückgängig machen</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

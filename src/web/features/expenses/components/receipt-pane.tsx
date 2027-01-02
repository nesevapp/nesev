import { useState } from "react";
import { Crop, ExternalLink, FileUp, Loader2, Mail, Replace, Trash2 } from "lucide-react";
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
import { formatTimestamp } from "@/features/expenses/inbox/inbox-files";
import { originLabel, senderLabel, subjectLabel } from "@/features/mails/mail-labels";
import { ShowMailButton } from "@/features/mails/show-mail-button";
import { cn } from "@/lib/utils";
import type { MailRef } from "@/sdk";
import { DropOverlay, pickReceiptFiles, useWindowFileDrag } from "./file-drop";

export interface ReceiptSource {
  url: string;
  name: string;
  /** "pdf" or an image */
  kind: "pdf" | "image";
}

export function receiptKind(nameOrPath: string, mime?: string): "pdf" | "image" {
  if (mime) return mime === "application/pdf" ? "pdf" : "image";
  return nameOrPath.toLowerCase().endsWith(".pdf") ? "pdf" : "image";
}

/** Crop actions for a saved photo receipt. */
export interface ReceiptCropActions {
  onCrop: () => void;
  /** URL of the uncropped photo when the receipt is cropped, else null */
  originalUrl: string | null;
  onRestore: () => void;
}

/**
 * Receipt preview (PDF in an iframe, images inline) that doubles as a drop zone.
 * Without a receipt it renders a large drop zone; dropping or picking a file calls onFile. `mails`: the mails the
 * expense came with; without a file they are the receipt.
 */
export function ReceiptPane({
  receipt,
  mails = [],
  invoiceMissing = false,
  deductsVat = false,
  onMailOk,
  onFile,
  onRemove,
  crop,
  busy,
  className,
}: {
  receipt: ReceiptSource | null;
  mails?: MailRef[];
  /** the mail merely confirms the payment */
  invoiceMissing?: boolean;
  /** the input VAT comes from the supplier's invoice: Inland with VAT, no Kleinunternehmer */
  deductsVat?: boolean;
  /** "Mail reicht als Beleg" */
  onMailOk?: () => void;
  onFile: (file: File) => void;
  onRemove?: () => void;
  crop?: ReceiptCropActions;
  busy?: boolean;
  className?: string;
}) {
  const dragging = useWindowFileDrag();
  // "Original anzeigen" on a cropped receipt; resets when the receipt changes
  const [originalFor, setOriginalFor] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const pick = () => pickReceiptFiles(false, (files) => files[0] && onFile(files[0]));
  const onFiles = (files: File[]) => files[0] && onFile(files[0]);

  if (!receipt) {
    return (
      // a mail is the receipt: the drop zone only takes the room it needs, the rest is for the Belegerkennung
      <div className={cn("relative flex flex-col gap-3", className, mails.length > 0 && "flex-none")}>
        {mails[0] && (
          <div className="flex shrink-0 flex-wrap items-center gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-sm">
            <Mail className="size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-40 flex-1">
              <div className="font-medium">Beleg: E-Mail</div>
              <div className="truncate" title={mails[0].subject}>
                {subjectLabel(mails[0].subject)}
              </div>
              <div className="truncate text-xs text-muted-foreground" title={mails[0].sender}>
                {senderLabel(mails[0].sender)}
                {mails[0].sentAt && ` · ${formatTimestamp(mails[0].sentAt)}`}
              </div>
            </div>
            <ShowMailButton mails={mails} />
          </div>
        )}
        {invoiceMissing && (
          <div className="grid shrink-0 justify-items-start gap-2 rounded-lg border border-warning-border bg-warning-muted px-4 py-3 text-xs text-warning">
            <p>
              <span className="font-medium">Rechnung fehlt.</span> Die Mail ist nur eine Bestätigung. Hol dir die Rechnung beim Lieferanten, meist im
              Kundenkonto, und lade sie hier hoch.{" "}
              {deductsVat ? "Ohne Rechnung darfst du keine Vorsteuer abziehen." : "Du brauchst sie als Beleg für die Ausgabe."}
            </p>
            <Button type="button" variant="outline" size="xs" className="text-foreground" onClick={onMailOk} disabled={busy}>
              Mail reicht als Beleg
            </Button>
          </div>
        )}
        <button
          type="button"
          onClick={pick}
          disabled={busy}
          className={cn(
            "flex w-full flex-col items-center justify-center rounded-lg border-2 border-dashed border-muted-foreground/25 bg-muted/30 text-center text-sm text-muted-foreground transition-colors hover:border-muted-foreground/50 hover:bg-muted/50 focus-visible:border-ring focus-visible:outline-none",
            mails.length ? "gap-1 p-4" : "min-h-80 flex-1 gap-3 p-8",
          )}
        >
          {busy ? <Loader2 className={cn("animate-spin", mails.length ? "size-5" : "size-8")} /> : <FileUp className={cn("opacity-60", mails.length ? "size-5" : "size-8")} />}
          <span className="font-medium text-foreground">{invoiceMissing ? "Rechnung hochladen" : mails.length ? "Datei als Beleg hinzufügen (optional)" : "Beleg hierher ziehen"}</span>
          <span>{mails.length ? "Hierher ziehen oder klicken" : "oder klicken zum Auswählen"} · PDF, JPG, PNG, WebP · max. 20 MB</span>
        </button>
        <DropOverlay active={dragging} onFiles={onFiles} label="Beleg ablegen" />
      </div>
    );
  }

  const cropActions = receipt.kind === "image" ? crop : undefined;
  const showOriginal = !!cropActions?.originalUrl && originalFor === receipt.url;
  const shownUrl = showOriginal ? cropActions!.originalUrl! : receipt.url;

  return (
    <div className={cn("relative flex flex-col overflow-hidden rounded-lg border bg-muted/30", className)}>
      <div className="flex items-center gap-2 border-b bg-background px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-sm" title={receipt.name}>
          {receipt.name || "Beleg"}
        </span>
        {busy && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        {cropActions && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            title="Zuschneiden und gerade rücken"
            onClick={cropActions.onCrop}
            disabled={busy}
          >
            <Crop />
          </Button>
        )}
        <Button asChild variant="ghost" size="icon" className="size-7" title="In neuem Tab öffnen">
          <a href={shownUrl} target="_blank" rel="noreferrer">
            <ExternalLink />
          </a>
        </Button>
        <Button type="button" variant="ghost" size="icon" className="size-7" title="Beleg ersetzen" onClick={pick} disabled={busy}>
          <Replace />
        </Button>
        {onRemove && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground hover:text-destructive"
            title="Beleg entfernen"
            aria-label="Beleg entfernen"
            onClick={() => setConfirmRemove(true)}
            disabled={busy}
          >
            <Trash2 />
          </Button>
        )}
      </div>
      {cropActions?.originalUrl && (
        <div className="flex items-center gap-1.5 border-b bg-background px-3 py-1 text-xs text-muted-foreground">
          <span>{showOriginal ? "Originalfoto" : "Zugeschnitten"}</span>
          <span>·</span>
          <button
            type="button"
            className="underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => setOriginalFor(showOriginal ? null : receipt.url)}
          >
            {showOriginal ? "Zuschnitt anzeigen" : "Original anzeigen"}
          </button>
          <span>·</span>
          <button
            type="button"
            className="underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
            onClick={cropActions.onRestore}
            disabled={busy}
          >
            Original wiederherstellen
          </button>
        </div>
      )}
      {mails.length > 0 && (
        <div className="flex items-center gap-2 border-b bg-background px-3 py-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={mails[0]!.sender}>
            Kam {originLabel({ sourcePath: "", mails })}
          </span>
          <ShowMailButton mails={mails} variant="ghost" size="xs" />
        </div>
      )}
      <div className="min-h-0 flex-1">
        {receipt.kind === "pdf" ? (
          <iframe src={receipt.url} title="Beleg" className="size-full min-h-[70vh] bg-white lg:min-h-0" />
        ) : (
          <div className="size-full overflow-auto p-3">
            <img src={shownUrl} alt="Beleg" className="mx-auto max-w-full rounded shadow-sm" />
          </div>
        )}
      </div>
      <DropOverlay active={dragging} onFiles={onFiles} label="Beleg ersetzen" />
      {onRemove && (
        <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Beleg entfernen?</AlertDialogTitle>
              <AlertDialogDescription>
                Die Belegdatei{receipt.name ? ` „${receipt.name}“` : ""} wird von der Ausgabe entfernt und gelöscht. Die
                übrigen Angaben der Ausgabe bleiben erhalten.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Abbrechen</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onRemove}>
                Entfernen
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

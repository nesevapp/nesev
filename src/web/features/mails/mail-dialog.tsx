import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Download, Loader2, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { formatBytes, formatTimestamp } from "@/features/expenses/inbox/inbox-files";
import { apiErrorMessage, mailEmlUrl, mailHtmlUrl, mailQuery, type MailView } from "@/sdk";
import { subjectLabel } from "./mail-labels";

/** A stored mail in a dialog. Its content comes from strangers: text only as text, HTML only in a sandboxed iframe. */
export function MailDialog({
  mailId,
  open,
  onOpenChange,
}: {
  mailId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: mail, error, isFetching, refetch } = useQuery({ ...mailQuery(mailId), enabled: open });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-3xl">
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="line-clamp-2 leading-snug break-words">{mail ? subjectLabel(mail.subject) : "Mail"}</DialogTitle>
          <DialogDescription>Gespeicherte Kopie der Mail{mail && ` · ${formatBytes(mail.sizeBytes)}`}</DialogDescription>
        </DialogHeader>
        {mail ? (
          <MailContent key={mail.id} mail={mail} />
        ) : error && !isFetching ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">Die Mail konnte nicht geladen werden: {apiErrorMessage(error)}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
              Erneut versuchen
            </Button>
          </div>
        ) : (
          <div className="flex h-40 items-center justify-center text-muted-foreground" role="status" aria-label="Mail wird geladen">
            <Loader2 className="size-5 animate-spin" />
          </div>
        )}
        <div className="flex justify-end">
          <Button asChild variant="outline" size="sm">
            <a href={mailEmlUrl(mailId)} download>
              <Download />
              Original (.eml) herunterladen
            </a>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function MailContent({ mail }: { mail: MailView }) {
  const [asText, setAsText] = useState(false);
  const html = mail.hasHtml && !asText;
  return (
    <>
      <dl className="grid max-h-28 shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 overflow-y-auto text-sm">
        <Field label="Von" value={mail.sender || "unbekannt"} />
        <Field label="An" value={mail.to || "unbekannt"} />
        <Field label="Datum" value={mail.sentAt ? formatTimestamp(mail.sentAt) : "unbekannt"} />
      </dl>
      {mail.attachments.length > 0 && (
        <ul className="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto text-xs" aria-label="Anhänge">
          {mail.attachments.map((a, i) => (
            <li key={i} className="flex max-w-full items-center gap-1.5 rounded-md border bg-muted/30 px-2 py-1">
              <Paperclip className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate" title={a.name}>
                {a.name || "Ohne Namen"}
              </span>
              <span className="shrink-0 text-muted-foreground tabular">{formatBytes(a.sizeBytes)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex min-h-0 flex-col gap-2">
        {mail.hasHtml && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>{html && "Bilder aus dem Internet und Links sind abgeschaltet."}</span>
            {mail.text && (
              <span className="flex items-center gap-2">
                <Switch id="mail-as-text" checked={asText} onCheckedChange={setAsText} />
                <Label htmlFor="mail-as-text" className="text-xs font-normal">
                  Nur Text
                </Label>
              </span>
            )}
          </div>
        )}
        {html ? (
          <iframe
            sandbox=""
            src={mailHtmlUrl(mail.id)}
            referrerPolicy="no-referrer"
            title="Inhalt der Mail"
            className="h-[60dvh] min-h-32 w-full shrink rounded-lg border bg-white"
          />
        ) : (
          <div className="max-h-[60dvh] min-h-32 shrink overflow-auto rounded-lg border bg-muted/20 p-4 text-sm break-words whitespace-pre-wrap">
            {mail.text || <span className="text-muted-foreground">Diese Mail hat keinen Text.</span>}
          </div>
        )}
      </div>
    </>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
}

import { type ReactNode, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2, Clock, Loader2, Pause } from "lucide-react";
import { toast } from "sonner";
import { formatDate } from "@shared/dates";
import { type MailInboxConfig, mailInboxProblem } from "@shared/mail-inbox";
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
import { apiErrorMessage, type MailInboxStatus, mailInboxStatusQuery, useFetchMails, useRemoveMailInbox, useSetMailInboxEnabled } from "@/sdk";
import { countText, fetchMessage } from "./mail-inbox-form";

/** The account once it is set up: how the last fetch went, and what can be done about it. */
export function MailInboxAccountStatus({ status, config, onEdit }: { status: MailInboxStatus; config: MailInboxConfig; onEdit: () => void }) {
  const qc = useQueryClient();
  const fetchMails = useFetchMails();
  const setEnabled = useSetMailInboxEnabled();
  const remove = useRemoveMailInbox();
  const [confirming, setConfirming] = useState(false);
  const changing = setEnabled.isPending || remove.isPending;
  const fetching = status.running || fetchMails.isPending;

  // mutateAsync: these also report when the block shows something else by then
  const runFetch = async () => {
    try {
      const { result, status: after } = await fetchMails.mutateAsync();
      const message = fetchMessage(result, after, status.lastSuccessAt);
      if (message) toast[message.kind](message.text, { description: message.description });
    } catch (err) {
      // a long fetch can outlive the request
      const now = await qc.fetchQuery({ ...mailInboxStatusQuery, staleTime: 0 }).catch(() => null);
      if (now?.running) toast.info("Der Mail-Abruf läuft noch, neue Belege erscheinen im Eingang.");
      else toast.error(apiErrorMessage(err));
    }
  };
  const toggle = async () => {
    try {
      const { config: after } = await setEnabled.mutateAsync(!config.enabled);
      toast.success(after?.enabled ? "Mail-Abruf fortgesetzt" : "Mail-Abruf pausiert");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    }
  };
  const runRemove = async () => {
    try {
      await remove.mutateAsync();
      toast.success("Zugang entfernt");
    } catch (err) {
      toast.error(apiErrorMessage(err));
    }
  };

  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid gap-3 rounded-lg border bg-muted/20 px-3 py-3 text-sm">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <Row label="Postfach">
            {config.username} <span className="text-muted-foreground">· {config.host}</span>
          </Row>
          <Row label="Ordner">{config.folder}</Row>
          <Row label="Mails ab">
            <span className="tabular">{formatDate(config.sinceDate)}</span>
            {status.counts.skipped > 0 && (
              <span className="text-muted-foreground"> · {countText(status.counts.skipped, "ältere Mail", "ältere Mails")} übersprungen</span>
            )}
          </Row>
        </dl>
        <div className="grid gap-1 border-t pt-3" aria-live="polite">
          <FetchState status={status} config={config} fetching={fetching} />
          {(status.counts.review > 0 || status.counts.retry > 0) && (
            <p className="pl-6 text-muted-foreground">
              {status.counts.review > 0 && (
                <Link to="/expenses/inbox" className="text-foreground underline underline-offset-2">
                  {countText(status.counts.review, "Mail", "Mails")} zu prüfen
                </Link>
              )}
              {status.counts.review > 0 && status.counts.retry > 0 && " · "}
              {status.counts.retry > 0 &&
                `${countText(status.counts.retry, "Mail wird", "Mails werden")} ${config.enabled ? "beim nächsten Abruf" : "nach dem Fortsetzen"} noch einmal gelesen`}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {config.enabled && (
          <Button type="button" size="sm" variant="outline" disabled={fetching || changing} onClick={() => void runFetch()}>
            {fetchMails.isPending && <Loader2 className="animate-spin" />}
            {status.error ? "Erneut versuchen" : "Jetzt abrufen"}
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" disabled={changing} onClick={() => void toggle()}>
          {setEnabled.isPending && <Loader2 className="animate-spin" />}
          {config.enabled ? "Pausieren" : "Fortsetzen"}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={changing} onClick={onEdit}>
          Bearbeiten
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={changing} onClick={() => setConfirming(true)}>
          {remove.isPending && <Loader2 className="animate-spin" />}
          Zugang entfernen
        </Button>
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Zugang zum Postfach entfernen?</AlertDialogTitle>
            <AlertDialogDescription>
              nesev ruft keine Mails mehr ab und löscht das Passwort aus dem Passwortspeicher deines Systems. Übernommene Belege
              und ihre Mails bleiben,{" "}
              {status.counts.review > 0
                ? `offene Einträge in „Mails prüfen“ (${status.counts.review}) werden entfernt.`
                : "offene Einträge in „Mails prüfen“ werden entfernt."}{" "}
              In deinem Postfach ändert sich nichts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void runRemove()}>
              Zugang entfernen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  );
}

function FetchState({ status, config, fetching }: { status: MailInboxStatus; config: MailInboxConfig; fetching: boolean }) {
  const last = status.lastSuccessAt ? `Zuletzt vollständig abgerufen: ${formatTimestamp(status.lastSuccessAt)}` : null;
  const problem = status.error?.message ?? mailInboxProblem(status);
  if (!config.enabled) {
    return <StateLine icon={<Pause className="text-muted-foreground" />} text="Pausiert" detail={last} />;
  }
  if (fetching) return <StateLine icon={<Loader2 className="animate-spin text-muted-foreground" />} text="Mails werden abgerufen…" detail={last} />;
  if (problem) return <StateLine icon={<AlertTriangle className="text-destructive" />} text={<span className="text-destructive">{problem}</span>} detail={last} />;
  if (last) return <StateLine icon={<CheckCircle2 className="text-success" />} text={last} />;
  return <StateLine icon={<Clock className="text-muted-foreground" />} text="Noch nicht abgerufen" />;
}

function StateLine({ icon, text, detail }: { icon: ReactNode; text: ReactNode; detail?: string | null }) {
  return (
    <div className="flex items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
      {icon}
      <div className="min-w-0 wrap-anywhere">
        {text}
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      </div>
    </div>
  );
}

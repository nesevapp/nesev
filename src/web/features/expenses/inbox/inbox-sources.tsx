import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle } from "lucide-react";
import { mailInboxProblem } from "@shared/mail-inbox";
import { inboxStatusQuery, type InboxStatus, mailInboxStatusQuery, type MailInboxStatus } from "@/sdk";
import { formatTimestamp } from "./inbox-files";

/** Where receipts come from (folder, mails): state, problems and what isn't set up yet. */
export function InboxSources() {
  const { data: folder, isPending: folderPending } = useQuery(inboxStatusQuery);
  const { data: mail, isPending: mailPending } = useQuery(mailInboxStatusQuery);
  if (folderPending || mailPending) return null;
  const problem = mail && mailInboxProblem(mail);

  return (
    <div className="mb-4 space-y-2">
      <div className="space-y-1 text-sm text-muted-foreground">
        {folder && !folder.path && mail && !mail.config ? (
          <p>
            Kein Eingangsordner und kein Mail-Abruf eingestellt. <SettingsLink>Jetzt einrichten</SettingsLink>, dann werden Belege aus
            einem Ordner und Rechnungen aus deinem Postfach automatisch übernommen.
          </p>
        ) : (
          <>
            {folder && <FolderLine status={folder} />}
            {mail && <MailLine status={mail} />}
          </>
        )}
      </div>
      {folder?.error && <Problem>{folder.error}</Problem>}
      {problem && (
        <Problem>
          Mail-Abruf: {problem} <SettingsLink>Zu den Einstellungen</SettingsLink>
        </Problem>
      )}
      {!!folder?.skipped.length && (
        <div className="rounded-lg border border-warning-border bg-warning-muted px-3 py-2 text-sm text-warning">
          Nicht übernommen: {folder.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}
        </div>
      )}
    </div>
  );
}

function FolderLine({ status }: { status: InboxStatus }) {
  if (!status.path) {
    return (
      <p>
        Kein Eingangsordner eingestellt. <SettingsLink>Ordner festlegen</SettingsLink>, dann werden Belege daraus automatisch
        übernommen.
      </p>
    );
  }
  return (
    <p>
      Ordner <span className="font-mono text-xs break-all text-foreground">{status.path}</span>
      {status.lastScanAt && <> · zuletzt geprüft {formatTimestamp(status.lastScanAt)}</>} · übernommene Dateien liegen danach in
      „Importiert“.
    </p>
  );
}

function MailLine({ status }: { status: MailInboxStatus }) {
  const { config } = status;
  if (!config) {
    return (
      <p>
        Rechnungen kommen per E-Mail? <SettingsLink>Mail-Abruf einrichten</SettingsLink>, dann landen sie von selbst hier.
      </p>
    );
  }
  return (
    <p>
      Mails aus <span className="break-words text-foreground">„{config.folder}“</span> ·{" "}
      {!config.enabled
        ? "Abruf pausiert"
        : status.running
          ? "werden gerade abgerufen …"
          : status.lastSuccessAt
            ? `zuletzt abgerufen ${formatTimestamp(status.lastSuccessAt)}`
            : "noch nicht abgerufen"}
    </p>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

function SettingsLink({ children }: { children: ReactNode }) {
  return (
    <Link to="/settings" search={{ tab: "belegerkennung" }} className="underline underline-offset-2">
      {children}
    </Link>
  );
}

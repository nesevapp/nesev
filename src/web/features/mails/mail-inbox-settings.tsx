import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FormSection } from "@/components/form-fields";
import { Button } from "@/components/ui/button";
import { apiErrorMessage, mailInboxStatusQuery } from "@/sdk";
import { MailInboxAccountForm } from "./mail-inbox-account-form";
import { MailInboxAccountStatus } from "./mail-inbox-account-status";

/** Settings block "Rechnungen per E-Mail": the IMAP folder nesev reads receipts from (own save, checked on the server). */
export function MailInboxSettings() {
  const { data: status, error } = useQuery(mailInboxStatusQuery);
  const [editing, setEditing] = useState(false);
  const block = useRef<HTMLDivElement>(null);

  const close = () => {
    setEditing(false);
    // the form is much taller than what replaces it, which would end up above the visible part
    requestAnimationFrame(() => block.current?.scrollIntoView({ block: "nearest" }));
  };

  return (
    <div ref={block} className="max-w-4xl scroll-my-8">
      <FormSection
        title="Rechnungen per E-Mail"
        description={
          <>
            Belege aus den Anhängen eines Mailordners (IMAP) landen im{" "}
            <Link to="/expenses/inbox" className="underline underline-offset-2">
              Eingang
            </Link>{" "}
            unter Ausgaben. Solange nesev läuft, wird der Ordner alle 15 Minuten abgerufen. nesev liest nur: Im Postfach wird
            nichts als gelesen markiert, verschoben oder gelöscht. Nichts wird automatisch analysiert.
          </>
        }
      >
        {!status ? (
          <p className="text-sm text-muted-foreground">{error ? apiErrorMessage(error) : "Lädt…"}</p>
        ) : editing ? (
          <MailInboxAccountForm status={status} onClose={close} />
        ) : status.config ? (
          <MailInboxAccountStatus status={status} config={status.config} onEdit={() => setEditing(true)} />
        ) : (
          // the form opens on demand: this tab is mounted with all settings, and browsers fill in password fields
          <div className="grid justify-items-start gap-3">
            <p className="text-sm text-muted-foreground">
              Du brauchst den IMAP-Server deines Anbieters, deinen Benutzernamen und meist ein App-Passwort.
            </p>
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
              Postfach einrichten
            </Button>
          </div>
        )}
      </FormSection>
    </div>
  );
}

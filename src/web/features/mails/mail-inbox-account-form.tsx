import { useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { todayIso } from "@shared/dates";
import { MAIL_IMAP_PORT } from "@shared/mail-inbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiErrorMessage, type MailInboxStatus, useSaveMailInbox, useTestMailInbox } from "@/sdk";
import { MailFolderPicker } from "./mail-inbox-folder-picker";
import { accountInput, draftState, keepFolder, type MailFolder, type MailInboxDraft, newDraft } from "./mail-inbox-form";

/** Account, folder and start date: first setup and "Bearbeiten". Mounted only while open, so a typed password goes with it. */
export function MailInboxAccountForm({ status, onClose }: { status: MailInboxStatus; onClose: () => void }) {
  const saved = status.config;
  const test = useTestMailInbox();
  const save = useSaveMailInbox();
  const [draft, setDraft] = useState<MailInboxDraft>(() => newDraft(saved, todayIso()));
  const [folders, setFolders] = useState<MailFolder[] | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const busy = test.isPending || save.isPending;
  const { passwordRequired, canTest, needsTest, canSave, hint } = draftState(draft, { saved, hasPassword: status.hasPassword, folders });

  /** The folder list belongs to the account it was read with. */
  const setAccount = (patch: Partial<Pick<MailInboxDraft, "host" | "username" | "password">>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setFolders(null);
    setTestError(null);
    setSaveError(null);
  };
  const setTarget = (patch: Partial<Pick<MailInboxDraft, "folder" | "sinceDate">>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setSaveError(null);
  };

  const runTest = async () => {
    if (!canTest || busy) return;
    setTestError(null);
    setSaveError(null);
    setFolders(null);
    try {
      const { folders: found } = await test.mutateAsync(accountInput(draft));
      setFolders(found);
      setDraft((d) => ({ ...d, folder: keepFolder(d.folder, found) }));
    } catch (err) {
      setTestError(apiErrorMessage(err));
    } finally {
      test.reset(); // the mutation keeps its variables, i.e. the password
    }
  };

  const runSave = async () => {
    if (!canSave || busy) return;
    setSaveError(null);
    const enabled = saved?.enabled ?? true;
    try {
      await save.mutateAsync({ ...accountInput(draft), folder: draft.folder, sinceDate: draft.sinceDate, enabled });
      setDraft((d) => ({ ...d, password: "" }));
      toast.success(!saved ? "Mail-Abruf aktiviert" : enabled ? "Postfach gespeichert" : "Postfach gespeichert, der Abruf bleibt pausiert");
      onClose();
    } catch (err) {
      setSaveError(apiErrorMessage(err));
    } finally {
      save.reset();
    }
  };

  // first setup: folder and start date only after the test; editing: always there, so nothing jumps while typing
  const showTarget = !!saved || folders !== null;
  const cancel = (
    <Button type="button" size="sm" variant="ghost" className="h-9" disabled={save.isPending} onClick={onClose}>
      Abbrechen
    </Button>
  );

  return (
    <div className="grid min-w-0 gap-6">
      <form
        className="grid gap-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void runTest();
        }}
      >
        <h3 className="text-sm font-medium">1. Postfach</h3>
        <div className="grid gap-1.5">
          <Label htmlFor="mail-inbox-host">IMAP-Server</Label>
          <Input
            id="mail-inbox-host"
            value={draft.host}
            onChange={(e) => setAccount({ host: e.target.value })}
            readOnly={busy}
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="imap.example.com"
            aria-describedby="mail-inbox-host-hint"
          />
          <p id="mail-inbox-host-hint" className="text-xs text-muted-foreground">
            Verbindung immer verschlüsselt über Port {MAIL_IMAP_PORT} (TLS).
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="mail-inbox-username">Benutzername</Label>
          <Input
            id="mail-inbox-username"
            value={draft.username}
            onChange={(e) => setAccount({ username: e.target.value })}
            readOnly={busy}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="meist die E-Mail-Adresse"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="mail-inbox-password">Passwort</Label>
          <Input
            id="mail-inbox-password"
            type="password"
            value={draft.password}
            onChange={(e) => setAccount({ password: e.target.value })}
            readOnly={busy}
            // browsers ignore "off" here and would fill in a password saved for this address
            autoComplete="new-password"
            placeholder={passwordRequired ? undefined : "unverändert lassen"}
            aria-required={passwordRequired}
            aria-describedby="mail-inbox-password-hint"
          />
          <p id="mail-inbox-password-hint" className="text-xs text-muted-foreground">
            {saved && passwordRequired && (
              <span className="text-foreground">
                {status.hasPassword === false ? "Es ist kein Passwort gespeichert, bitte eingeben. " : "Für einen anderen Server oder Benutzer bitte neu eingeben. "}
              </span>
            )}
            Viele Anbieter verlangen ein eigenes App-Passwort. Es wird im Passwortspeicher deines Systems abgelegt (am Mac:
            Schlüsselbund), nicht in der Datenbank oder in Backups von nesev.
          </p>
        </div>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" variant={showTarget ? "outline" : "default"} className="h-9" disabled={!canTest || busy}>
              {test.isPending && <Loader2 className="animate-spin" />}
              Verbindung testen
            </Button>
            {!showTarget && cancel}
          </div>
          {/* always there, or screen readers miss the first message */}
          <div aria-live="polite">
            {testError ? (
              <p className="mt-3 text-sm text-destructive">{testError}</p>
            ) : folders ? (
              <p className="mt-3 flex items-center gap-2 text-sm">
                <CheckCircle2 className="size-4 shrink-0 text-success" />
                Verbindung klappt, {folders.length} Ordner gefunden.
              </p>
            ) : null}
          </div>
        </div>
      </form>

      {showTarget && (
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void runSave();
          }}
        >
          <h3 className="text-sm font-medium">2. Ordner und Startdatum</h3>
          <div className="grid gap-1.5">
            <Label id="mail-inbox-folder-label" htmlFor="mail-inbox-folder">
              Ordner
            </Label>
            <MailFolderPicker
              id="mail-inbox-folder"
              labelId="mail-inbox-folder-label"
              value={draft.folder}
              folders={folders ?? []}
              onChange={(folder) => setTarget({ folder })}
              disabled={!folders || busy}
              aria-describedby="mail-inbox-folder-hint"
            />
            <p id="mail-inbox-folder-hint" className="text-xs text-muted-foreground">
              {folders
                ? "nesev liest nur diesen Ordner, ohne Unterordner. Am besten sammelst du Rechnungen dort mit einer Filterregel deines Anbieters."
                : needsTest
                  ? "Die Zugangsdaten sind geändert: bitte zuerst die Verbindung testen."
                  : "Zum Wechseln zuerst die Verbindung testen, dann erscheint die Ordnerliste."}
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="mail-inbox-since">Startdatum</Label>
            <Input
              id="mail-inbox-since"
              type="date"
              value={draft.sinceDate}
              onChange={(e) => setTarget({ sinceDate: e.target.value })}
              readOnly={busy}
              required
              className="tabular w-44"
              aria-describedby="mail-inbox-since-hint"
            />
            <p id="mail-inbox-since-hint" className="text-xs text-muted-foreground">
              Mails, die vor diesem Tag angekommen sind, werden nicht beachtet.
            </p>
          </div>
          <div>
            <div aria-live="polite">
              {hint && <p className="mb-4 rounded-lg border bg-muted/20 px-3 py-2 text-sm text-muted-foreground">{hint}</p>}
              {saveError && <p className="mb-4 text-sm text-destructive">{saveError}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" className="h-9" disabled={!canSave || busy}>
                {save.isPending && <Loader2 className="animate-spin" />}
                {saved ? "Speichern" : "Aktivieren"}
              </Button>
              {cancel}
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

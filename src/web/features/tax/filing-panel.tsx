import { type FormEvent, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCheck2, History, Lock, PencilLine } from "lucide-react";
import { toast } from "sonner";
import { formatDate, toIsoDate } from "@shared/dates";
import { formatCents } from "@shared/money";
import { type FilingFigures, filingName, filingSections, isEmptyZm, YEAR_SECTION_LABELS } from "@shared/tax-filings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  type AffectedFiling,
  apiErrorMessage,
  isConflict,
  type TaxFiling,
  type TaxFilingKind,
  type TaxFilingStatus,
  taxFilingEffectsQuery,
  taxFilingStatusQuery,
  useCreateTaxFiling,
  useReopenTaxFiling,
} from "@/sdk";
import { th } from "./components";

const dayOf = (timestamp: string) => formatDate(toIsoDate(new Date(timestamp)));

/**
 * Day the period was filed on; null = not filed, or reopened for a correction. Undefined = not known: still loading, or
 * the request failed (FilingPanel shows the error), so don't present the period as unfiled.
 */
export function useFiled(kind: TaxFilingKind, period: string | undefined): string | null | undefined {
  const { data } = useQuery({ ...taxFilingStatusQuery(kind, period ?? ""), enabled: !!period });
  if (!period) return null;
  return data && (data.state === "filed" ? data.filing!.filedOn : null);
}

/**
 * Filing state of a UVA / ZM period or a year: „Als abgegeben markieren“, the lock with „Korrigieren“, and reported vs.
 * current figures when they differ. `figures`: what the page shows; only exactly that gets frozen. A ZM without rows
 * can be marked as „nicht nötig“, which locks the period against late EU invoices.
 */
export function FilingPanel({
  kind,
  period,
  warnings = [],
  euIn021 = false,
  figures,
}: {
  kind: TaxFilingKind;
  period: string;
  warnings?: string[];
  euIn021?: boolean;
  figures: FilingFigures;
}) {
  const { data, error } = useQuery(taxFilingStatusQuery(kind, period));
  const [dialog, setDialog] = useState<"file" | "reopen" | null>(null);
  const name = filingName(kind, period);
  if (!data)
    return error ? (
      <p role="alert" className="rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
        {name}: Ob schon abgegeben wurde, ist gerade nicht bekannt. {apiErrorMessage(error)}
      </p>
    ) : null;
  const { state, filing, blocker } = data;
  const ended = data.period.to < data.today;
  if (state === "open" && !ended) return null;
  // „nicht nötig“ only when nothing was ever reported: taking back a reported amount needs a corrected ZM (with 0)
  const nothingFiled = data.history.every((f) => isEmptyZm(kind, f.figures));
  const nothingNow = nothingFiled && isEmptyZm(kind, figures);

  const fileButton = (label: string) => (
    <Button variant="outline" size="sm" onClick={() => setDialog("file")} disabled={!!blocker} title={blocker ?? undefined}>
      <FileCheck2 /> {label}
    </Button>
  );
  const uvaOption = filing?.kind === "uva" ? filing.figures.euServicesIn021 : euIn021;

  return (
    <section className="space-y-3" aria-label={`Abgabe ${name}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        {state === "open" && (
          <>
            <span className="text-muted-foreground">{blocker ??
                (nothingNow
                  ? "Keine ZM nötig? Dann den Zeitraum bestätigen und gegen nachträgliche EU-Rechnungen sperren."
                  : "Schon in FinanzOnline eingereicht? Dann den Zeitraum gegen Änderungen sperren.")}</span>
            {!blocker && <span className="ml-auto">{fileButton(nothingNow ? "Keine ZM nötig" : "Als abgegeben markieren")}</span>}
          </>
        )}
        {state === "filed" && (
          <>
            <Badge className="border-success-border bg-success-muted text-success">
              <Lock /> {nothingFiled ? "Keine ZM nötig, bestätigt am" : "Abgegeben am"} {formatDate(filing!.filedOn)}
            </Badge>
            <span className="text-xs text-muted-foreground">Änderungen, die diese Zahlen{kind === "year" && " oder die Angaben im Formular"} verändern würden, werden abgelehnt.</span>
          </>
        )}
        {state === "correcting" && (
          <Badge className="border-warning-border bg-warning-muted text-warning">
            <PencilLine /> In Korrektur seit {dayOf(filing!.reopenedAt!)}
          </Badge>
        )}
        {filing && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <FilingHistory kind={kind} history={data.history} />
            {state === "filed" ? (
              <Button variant="outline" size="sm" onClick={() => setDialog("reopen")}>
                <PencilLine /> Korrigieren
              </Button>
            ) : (
              fileButton(nothingNow ? "Keine ZM nötig" : "Neu abgegeben")
            )}
          </div>
        )}
      </div>

      {uvaOption !== euIn021 && (
        <p className="text-xs text-muted-foreground">
          Gemeldet wurde {uvaOption ? "mit" : "ohne"} EU-Leistungen in KZ 000/021; diese Seite zeigt gerade die andere Einstellung.
        </p>
      )}

      {state === "filed" && data.changedCount > 0 && (
        <div className="space-y-3 rounded-lg border border-warning-border bg-warning-muted px-4 py-3 text-sm text-warning">
          <p>
            Die Zahlen weichen von der abgegebenen Meldung ab, z. B. weil ein Update die Berechnung geändert hat. Bitte prüfen: Stimmt die
            neue Zahl, „Korrigieren“ wählen und die Meldung berichtigt neu abgeben.
          </p>
          <Comparison data={data} />
        </div>
      )}
      {state === "correcting" && (
        <div className="space-y-3 rounded-lg border px-4 py-3 text-sm">
          <p className="text-muted-foreground">
            Grund: <span className="text-foreground">{filing!.reopenReason}</span>. Belege und Zahlungen dieses Zeitraums sind wieder änderbar.
            Danach die berichtigte Meldung in FinanzOnline einreichen und hier neu als abgegeben markieren.
            {blocker && <span className="mt-1 block text-warning">{blocker}</span>}
          </p>
          {data.changedCount > 0 ? <Comparison data={data} /> : <p>Noch kein Unterschied zur abgegebenen Meldung.</p>}
        </div>
      )}

      {dialog === "file" && (
        <FileDialog data={data} name={name} warnings={warnings} euIn021={euIn021} figures={figures} nothing={nothingNow} onClose={() => setDialog(null)} />
      )}
      {dialog === "reopen" && <ReopenDialog filing={filing!} name={name} onClose={() => setDialog(null)} />}
    </section>
  );
}

/** Reported vs. current, only the entries that differ (or all of them). */
function Comparison({ data }: { data: TaxFilingStatus }) {
  const [all, setAll] = useState(false);
  const rows = data.comparison.filter((r) => all || r.changed);
  return (
    <div className="space-y-2">
      <div className="rounded-md border bg-background text-foreground">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={th}>{data.kind === "zm" ? "UID" : "Kennzahl"}</TableHead>
              <TableHead className={cn(th, "text-right")}>Gemeldet</TableHead>
              <TableHead className={cn(th, "text-right")}>Aktuell</TableHead>
              <TableHead className={cn(th, "text-right")}>Differenz</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={`${r.section}-${r.key}`} className={cn("hover:bg-transparent", !r.changed && "text-muted-foreground")}>
                <TableCell className="py-1.5 whitespace-normal">
                  {r.label}
                  {data.kind === "year" && r.section !== "summary" && (
                    <span className="ml-1.5 text-xs text-muted-foreground">({YEAR_SECTION_LABELS[r.section] ?? r.section})</span>
                  )}
                </TableCell>
                <TableCell className={cn("py-1.5 text-right tabular", r.text && "whitespace-normal")}>{r.text ? r.text.reported : formatCents(r.reportedCents)}</TableCell>
                <TableCell className={cn("py-1.5 text-right tabular", r.text && "whitespace-normal")}>{r.text ? r.text.current : formatCents(r.currentCents)}</TableCell>
                <TableCell className="py-1.5 text-right tabular">{r.changed && !r.text ? formatCents(r.currentCents - r.reportedCents) : ""}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {data.comparison.length > data.changedCount && (
        <button type="button" className="text-xs underline underline-offset-2" onClick={() => setAll(!all)}>
          {all ? "Nur Unterschiede anzeigen" : "Alle Werte anzeigen"}
        </button>
      )}
    </div>
  );
}

/** Newest first. A ZM without rows was only confirmed as not needed, unless amounts had been reported before. */
function FilingHistory({ kind, history }: { kind: TaxFilingKind; history: TaxFiling[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm">
          <History /> Verlauf
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 text-sm">
        {history.map((f, i) => (
          <div key={f.id} className="space-y-0.5">
            <div className="font-medium tabular">
              {history.slice(i).every((x) => isEmptyZm(kind, x.figures)) ? "Keine ZM nötig, bestätigt am" : "Abgegeben am"} {formatDate(f.filedOn)}
            </div>
            <div className="text-xs text-muted-foreground">Eingetragen am {dayOf(f.createdAt)}</div>
            {f.note && <div className="text-xs whitespace-pre-wrap">{f.note}</div>}
            {f.reopenedAt && (
              <div className="text-xs text-muted-foreground">
                Zur Korrektur geöffnet am {dayOf(f.reopenedAt)}: {f.reopenReason}
              </div>
            )}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** The figure to compare with FinanzOnline: KZ 095, the ZM total, the taxable profit (of the year-end result if there is one). */
function keyFigure(kind: TaxFilingKind, figures: FilingFigures) {
  const entries = Object.values(filingSections(kind, figures)).flat();
  const find = (key: string) => entries.find((e) => e.key === key);
  if (kind === "year") return find("final") ?? find("taxProfit");
  return find(kind === "uva" ? "095" : "total");
}

/** Waits for the answer before the user confirms, but never keeps them from going on when it fails. */
const useEffects = (kind: TaxFilingKind, period: string, euIn021 = false) => useQuery(taxFilingEffectsQuery(kind, period, euIn021));

/** Other filed reports that filing or reopening this one changes; nothing if there are none. */
function EffectsNote({ query: { data, isPending, isError }, reopen }: { query: ReturnType<typeof useEffects>; reopen: boolean }) {
  if (isPending) return <p className="text-sm text-muted-foreground">Auswirkung auf andere abgegebene Meldungen wird geprüft …</p>;
  if (isError) return <p className="text-sm text-warning">Ob sich dadurch andere abgegebene Meldungen ändern, konnte nicht geprüft werden. Bitte danach ansehen.</p>;
  const changed = data.filter((f) => !f.restored);
  const restored = data.filter((f) => f.restored);
  const list = (items: AffectedFiling[]) => (
    <ul className="mt-1 list-disc space-y-0.5 pl-4">
      {items.map((f) => (
        <li key={f.text}>{f.text}</li>
      ))}
    </ul>
  );
  return (
    <>
      {changed.length > 0 && (
        <div role="alert" className="rounded-md border border-warning-border bg-warning-muted px-3 py-2 text-sm text-warning">
          <p>Das ändert auch {changed.length === 1 ? "eine andere abgegebene Meldung" : "andere abgegebene Meldungen"}:</p>
          {list(changed)}
          <p className="mt-1">
            {reopen
              ? "nesev rechnet dort mit den Werten aus dieser Abgabe. Markierst du die Berichtigung wieder als abgegeben, wird neu gerechnet. Prüfe die Meldung danach und gib sie berichtigt ab, falls sie dann noch abweicht."
              : "Die Meldung weicht dann von der Abgabe ab. Prüfe sie und gib sie berichtigt ab, falls der neue Wert stimmt."}
          </p>
        </div>
      )}
      {restored.length > 0 && (
        <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
          <p>Danach {restored.length === 1 ? "stimmt diese Meldung" : "stimmen diese Meldungen"} wieder mit der Abgabe überein:</p>
          {list(restored)}
        </div>
      )}
    </>
  );
}

/** Success toast; stays longer when other filed reports have changed. */
function doneToast(text: string, affected: AffectedFiling[]) {
  const changed = affected.filter((f) => !f.restored);
  if (!changed.length) return void toast.success(text);
  toast.warning(text, { description: `Geändert hat sich auch: ${changed.map((f) => f.text).join(", ")}. Bitte dort prüfen.`, duration: 15_000 });
}

function FileDialog({
  data,
  name,
  warnings,
  euIn021,
  figures,
  nothing,
  onClose,
}: {
  data: TaxFilingStatus;
  name: string;
  warnings: string[];
  euIn021: boolean;
  figures: FilingFigures;
  nothing: boolean;
  onClose: () => void;
}) {
  const [filedOn, setFiledOn] = useState(data.today);
  const [note, setNote] = useState("");
  // as shown when the dialog was opened: a refetch behind it must not slip in figures nobody looked at
  const [shown] = useState(figures);
  const create = useCreateTaxFiling({
    onSuccess: ({ affected }) => doneToast(nothing ? `${name}: keine Meldung nötig, bestätigt` : `${name} als abgegeben markiert`, affected),
    onError: (err) => toast.error(apiErrorMessage(err)),
  });
  const effects = useEffects(data.kind, data.period.key, data.kind === "uva" && euIn021);
  const key = keyFigure(data.kind, shown);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(
      { kind: data.kind, periodKey: data.period.key, filedOn, note, euServicesIn021: data.kind === "uva" && euIn021, expected: { ...shown } },
      {
        // per call, so a late answer doesn't close a dialog that was opened again meanwhile
        onSuccess: onClose,
        // the figures (or the filing state) are newer than this dialog: the hook refetches, the user checks the page
        onError: (err) => isConflict(err) && onClose(),
      },
    );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{nothing ? `${name}: keine Meldung nötig` : `${name} als abgegeben markieren`}</DialogTitle>
          <DialogDescription>
            {nothing
              ? "In diesem Zeitraum gibt es keine meldepflichtigen EU-Umsätze. nesev lehnt danach jede Änderung ab, die doch eine ZM nötig machen würde."
              : "nesev merkt sich die angezeigten Zahlen und lehnt danach jede Änderung ab, die sie verändern würde. Das reicht nichts ein: Die Meldung selbst in FinanzOnline abgeben."}{" "}
            Mit „Korrigieren“ lässt sich der Zeitraum später wieder öffnen.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          {key && !nothing && (
            <div className="flex justify-between gap-4 rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <span className="text-muted-foreground">{key.label}</span>
              <span className="font-medium tabular">{formatCents(key.amountCents)}</span>
            </div>
          )}
          {warnings.length > 0 && (
            <div className="rounded-md border border-warning-border bg-warning-muted px-3 py-2 text-sm text-warning">
              <p>Vorher prüfen:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          <EffectsNote query={effects} reopen={false} />
          <div className="grid gap-1.5">
            <Label htmlFor="filed-on">{nothing ? "Bestätigt am" : "Abgegeben am"}</Label>
            <Input id="filed-on" type="date" value={filedOn} max={data.today} onChange={(e) => setFiledOn(e.target.value)} className="tabular" required />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="filing-note">Notiz</Label>
            <Input id="filing-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder="optional" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={create.isPending || effects.isPending}>
              {nothing ? "Keine ZM nötig" : "Als abgegeben markieren"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReopenDialog({ filing, name, onClose }: { filing: TaxFiling; name: string; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const reopen = useReopenTaxFiling({
    onSuccess: ({ affected }) => doneToast(`${name} kann jetzt korrigiert werden`, affected),
    onError: (err) => toast.error(apiErrorMessage(err)),
  });
  const effects = useEffects(filing.kind, filing.periodKey);
  const confirmed = isEmptyZm(filing.kind, filing.figures);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    reopen.mutate({ id: filing.id, reason }, { onSuccess: onClose, onError: (err) => isConflict(err) && onClose() });
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{name} korrigieren</DialogTitle>
          <DialogDescription>
            {confirmed
              ? `Öffnet den Zeitraum für Änderungen. Die Bestätigung vom ${formatDate(filing.filedOn)} bleibt im Verlauf. Kommen dadurch EU-Umsätze dazu, muss die ZM in FinanzOnline eingereicht werden.`
              : `Öffnet den Zeitraum für Änderungen. Die Meldung vom ${formatDate(filing.filedOn)} bleibt im Verlauf, und nesev zeigt den Unterschied zu den gemeldeten Zahlen. Die Berichtigung muss danach auch in FinanzOnline eingereicht werden.`}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <EffectsNote query={effects} reopen />
          <div className="grid gap-1.5">
            <Label htmlFor="reopen-reason">Grund</Label>
            <Textarea id="reopen-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required placeholder="z. B. Rechnung nachträglich erhalten" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={reopen.isPending || effects.isPending || !reason.trim()}>
              Zeitraum öffnen
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

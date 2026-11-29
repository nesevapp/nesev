import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ClipboardCheck, FileText, Loader2, ScanText, Trash2, Undo2, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { formatDate } from "@shared/dates";
import { formatCents } from "@shared/money";
import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  apiErrorMessage,
  type DocumentImportListItem,
  documentImportFileUrl,
  documentImportsQuery,
  useAnalyzeDocumentImports,
  useCancelDocumentImport,
  useDismissDocumentImports,
  useUndoDocumentImport,
  useUploadDocumentImports,
} from "@/sdk";
import { DropOverlay, useWindowFileDrag } from "@/features/expenses/components/file-drop";
import { formatBytes, ImportStatusBadge, NumberingHint } from "./import-ui";

const EMPTY: DocumentImportListItem[] = [];
const OPEN = new Set(["new", "queued", "running", "analyzed", "failed"]);

function pickPdfs(onFiles: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/pdf,.pdf";
  input.multiple = true;
  input.onchange = () => onFiles(Array.from(input.files ?? []));
  input.click();
}

/** /invoices/import: earlier invoices (PDFs from another tool) staged for import, with analysis and review. */
export function ImportListPage() {
  const navigate = useNavigate();
  const [showAll, setShowAll] = useState(false);
  const { data: items = EMPTY, isPending } = useQuery(documentImportsQuery(showAll ? "all" : "open"));
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [activeId, setActiveId] = useState<number | null>(null);
  const dragging = useWindowFileDrag();

  const upload = useUploadDocumentImports();
  const analyze = useAnalyzeDocumentImports();
  const cancel = useCancelDocumentImport();
  const dismiss = useDismissDocumentImports();
  const undo = useUndoDocumentImport();
  const busy = upload.isPending || analyze.isPending || dismiss.isPending;

  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    setSelected((s) => {
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [items]);

  const open = items.filter((i) => OPEN.has(i.status));
  const active = items.find((i) => i.id === activeId) ?? open[0] ?? items[0] ?? null;
  const targets = useMemo(() => (selected.size ? [...selected] : active && OPEN.has(active.status) ? [active.id] : []), [selected, active]);
  const analyzable = targets.filter((id) => {
    const s = items.find((i) => i.id === id)?.status;
    return s === "new" || s === "analyzed" || s === "failed";
  });
  const counts = {
    analyzed: open.filter((i) => i.status === "analyzed").length,
    running: open.filter((i) => i.status === "queued" || i.status === "running").length,
  };

  const onFiles = (files: File[], withAnalysis: boolean) => {
    const pdfs = files.filter((f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"));
    const rejected = files.filter((f) => !pdfs.includes(f)).map((f) => f.name);
    if (rejected.length) toast.error(`Nur PDF-Dateien: ${rejected.join(", ")}`);
    if (!pdfs.length) return;
    upload.mutate(pdfs, {
      onSuccess: ({ added, duplicates }) => {
        for (const d of duplicates) toast.info(`${d.name}: ${d.reason}`);
        if (!added.length) return;
        setActiveId(added[0]!.id);
        if (!withAnalysis) {
          toast.success(added.length === 1 ? "1 Rechnung bereit zum Import" : `${added.length} Rechnungen bereit zum Import`);
          return;
        }
        runAnalysis(added.map((a) => a.id));
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });
  };

  const runAnalysis = (ids: number[]) =>
    analyze.mutate(ids, {
      onSuccess: ({ queued, skipped }) => {
        if (queued.length) toast.success(queued.length === 1 ? "Analyse gestartet" : `${queued.length} Analysen gestartet`, { description: "Läuft lokal, eine Rechnung nach der anderen." });
        else if (skipped.length) toast.info(skipped.map((s) => s.reason).join(", "));
      },
      onError: (err) => toast.error(`Analyse nicht gestartet: ${apiErrorMessage(err)}`),
    });

  const onDismiss = (ids: number[]) =>
    dismiss.mutate(ids, {
      onSuccess: ({ dismissed }) => {
        setSelected(new Set());
        toast.success(dismissed === 1 ? "Verworfen" : `${dismissed} verworfen`);
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });

  const onUndo = (item: DocumentImportListItem) =>
    item.documentId &&
    undo.mutate(item.documentId, {
      onSuccess: () => toast.success(`Import von ${item.documentNumber ?? item.fileName} rückgängig gemacht`, { description: "Die PDF liegt wieder zum Import bereit." }),
      onError: (err) => toast.error(apiErrorMessage(err)),
    });

  const reviewTarget = active && (active.status === "analyzed" || active.status === "failed" || active.status === "new") ? active : null;

  return (
    <Page
      title="Rechnungen importieren"
      description="Rechnungen aus einem früheren Programm als PDF übernehmen, damit das Jahr vollständig ist (UVA, EAR, Dashboard). Analysiert wird nur, wenn du es startest – lokal auf diesem Gerät."
      actions={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => pickPdfs((f) => onFiles(f, false))}>
            {upload.isPending ? <Loader2 className="animate-spin" /> : <Upload />}
            PDFs hinzufügen
          </Button>
          <Button size="sm" disabled={busy} onClick={() => pickPdfs((f) => onFiles(f, true))}>
            <ScanText />
            Hochladen + analysieren
          </Button>
        </>
      }
    >
      <DropOverlay
        active={dragging}
        onFiles={(f) => onFiles(f, false)}
        label="Rechnungs-PDFs ablegen – sie werden nur bereitgelegt, nicht analysiert"
        className="fixed inset-4 z-50 text-base"
      />

      <NumberingHint className="mb-4" />

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
        <span>
          {open.length} offen
          {counts.running > 0 && ` · ${counts.running} in Analyse`}
          {counts.analyzed > 0 && ` · ${counts.analyzed} bereit zur Prüfung`}
        </span>
        <label className="ml-auto inline-flex items-center gap-2">
          <Switch checked={showAll} onCheckedChange={setShowAll} size="sm" />
          Importierte und verworfene anzeigen
        </label>
      </div>

      {isPending ? null : items.length === 0 ? (
        <button
          type="button"
          onClick={() => pickPdfs((f) => onFiles(f, false))}
          className="flex w-full flex-col items-center gap-2 rounded-lg border border-dashed px-6 py-16 text-center text-sm text-muted-foreground transition-colors hover:border-muted-foreground/50"
        >
          <FileText className="size-6 opacity-60" strokeWidth={1.5} />
          <span className="font-medium text-foreground">Keine Rechnungen zum Import</span>
          <span>PDFs hier ablegen oder klicken. Jede Rechnung wird vor dem Import geprüft.</span>
        </button>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,26rem)_1fr]">
          <div className="min-w-0">
            <div className="mb-2 flex h-8 items-center gap-2 px-1 text-sm">
              <Checkbox
                aria-label="Alle auswählen"
                checked={open.length > 0 && selected.size === open.length ? true : selected.size ? "indeterminate" : false}
                onCheckedChange={(v) => setSelected(v === true ? new Set(open.map((i) => i.id)) : new Set())}
              />
              <span className="text-muted-foreground">{selected.size ? `${selected.size} ausgewählt` : `${items.length} ${items.length === 1 ? "Datei" : "Dateien"}`}</span>
            </div>
            <ul className="divide-y rounded-lg border">
              {items.map((item) => (
                <li
                  key={item.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm transition-colors hover:bg-muted/40",
                    item.id === active?.id && "bg-muted/60",
                  )}
                  onClick={() => setActiveId(item.id)}
                  onDoubleClick={() => OPEN.has(item.status) && void navigate({ to: "/invoices/import/$id", params: { id: item.id } })}
                >
                  <Checkbox
                    className="mt-0.5"
                    aria-label={`${item.fileName} auswählen`}
                    disabled={!OPEN.has(item.status)}
                    checked={selected.has(item.id)}
                    onClick={(e) => e.stopPropagation()}
                    onCheckedChange={(v) =>
                      setSelected((s) => {
                        const next = new Set(s);
                        if (v === true) next.add(item.id);
                        else next.delete(item.id);
                        return next;
                      })
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium" title={item.fileName}>
                        {item.documentNumber ?? item.number ?? item.fileName}
                      </span>
                      {item.kind === "credit_note" && <span className="shrink-0 text-xs text-warning">Storno</span>}
                      <ImportStatusBadge status={item.status} className="ml-auto" />
                    </div>
                    <div className="flex gap-2 text-xs text-muted-foreground">
                      <span className="truncate">
                        {item.clientName ?? (item.number || item.documentNumber ? item.fileName : formatBytes(item.sizeBytes))}
                        {item.issueDate && ` · ${formatDate(item.issueDate)}`}
                      </span>
                      {item.grossCents != null && <span className="tabular ml-auto shrink-0">{formatCents(item.grossCents)}</span>}
                    </div>
                    {item.error && item.status !== "imported" && <div className="mt-0.5 truncate text-xs text-danger" title={item.error}>{item.error}</div>}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {reviewTarget && (
                <Button size="sm" asChild>
                  <Link to="/invoices/import/$id" params={{ id: reviewTarget.id }}>
                    <ClipboardCheck />
                    Prüfen & importieren
                  </Link>
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={!analyzable.length || busy} onClick={() => runAnalysis(analyzable)}>
                {analyze.isPending ? <Loader2 className="animate-spin" /> : <ScanText />}
                {analyzable.length > 1 ? `${analyzable.length} analysieren` : active?.status === "analyzed" ? "Erneut analysieren" : "Analysieren"}
              </Button>
              {active && (active.status === "queued" || active.status === "running") && (
                <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate(active.id, { onError: (err) => toast.error(apiErrorMessage(err)) })}>
                  <X />
                  Abbrechen
                </Button>
              )}
              {active?.status === "imported" && active.documentId && (
                <>
                  <Button size="sm" variant="outline" asChild>
                    <Link to={active.kind === "credit_note" ? "/credit-notes/$id" : "/invoices/$id"} params={{ id: active.documentId }}>
                      <FileText />
                      {active.kind === "credit_note" ? "Storno öffnen" : "Rechnung öffnen"}
                    </Link>
                  </Button>
                  <Button size="sm" variant="ghost" disabled={undo.isPending} onClick={() => onUndo(active)}>
                    <Undo2 />
                    Import rückgängig machen
                  </Button>
                </>
              )}
              {targets.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  onClick={() => onDismiss(targets)}
                >
                  <Trash2 />
                  {targets.length > 1 ? `${targets.length} verwerfen` : "Verwerfen"}
                </Button>
              )}
            </div>
            {active && OPEN.has(active.status) ? (
              <div className="h-[calc(100dvh-16rem)] min-h-[28rem] overflow-hidden rounded-lg border bg-muted/30">
                <iframe key={active.id} src={documentImportFileUrl(active.id)} title={active.fileName} className="size-full bg-white" />
              </div>
            ) : active?.status === "imported" ? (
              <p className="rounded-lg border px-4 py-6 text-sm text-muted-foreground">
                Als {active.documentNumber ?? "Rechnung"} importiert. Das Original-PDF ist jetzt das PDF der Rechnung.
              </p>
            ) : null}
          </div>
        </div>
      )}
    </Page>
  );
}

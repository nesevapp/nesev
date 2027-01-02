import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { FolderInput, Inbox, Loader2, RefreshCw, ScanText, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { originLabel, subjectLabel } from "@/features/mails/mail-labels";
import { ShowMailButton } from "@/features/mails/show-mail-button";
import { singleClick } from "@/lib/single-click";
import {
  apiErrorMessage,
  fileUrl,
  inboxItemsQuery,
  type InboxItem,
  mailInboxStatusQuery,
  useAnalyzeReceipts,
  useConvertInboxItems,
  useDismissInboxItems,
  useUploadToInbox,
} from "@/sdk";
import { DropOverlay, useWindowFileDrag } from "../components/file-drop";
import { formatTimestamp, INBOX_ACCEPT_LABEL, pickInboxFiles, splitInboxFiles } from "./inbox-files";
import { convertHint, groupByMail } from "./inbox-groups";
import { InboxHistory } from "./inbox-history";
import { InboxList, isPdf } from "./inbox-list";
import { InboxSources } from "./inbox-sources";
import { MailReviews } from "./mail-reviews";
import { useInboxCheck, useRefreshAfterFetch } from "./use-inbox-check";

const EMPTY: InboxItem[] = [];

export type InboxView = "open" | "history";

/** /expenses/inbox: receipts from the inbox folder, from mails or dropped here, waiting to become expenses, and what became of them. */
export function InboxPage({ view, setView }: { view: InboxView; setView: (view: InboxView) => void }) {
  const navigate = useNavigate();
  const { data: items = EMPTY, isPending } = useQuery(inboxItemsQuery());
  const { data: mail, isPending: mailPending } = useQuery(mailInboxStatusQuery);
  const reviews = mail?.reviews ?? [];
  const inboxCheck = useInboxCheck();
  useRefreshAfterFetch();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [activeId, setActiveId] = useState<number | null>(null);
  const dragging = useWindowFileDrag();

  const upload = useUploadToInbox();
  const convert = useConvertInboxItems();
  const dismiss = useDismissInboxItems();
  const analyze = useAnalyzeReceipts();
  const busy = convert.isPending || dismiss.isPending || analyze.isPending;

  // keep selection/preview in sync with the (polled) list
  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    setSelected((s) => {
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [items]);

  const groups = useMemo(() => groupByMail(items), [items]);
  // the clicked item, else the first (an id that isn't listed yet, e.g. right after an upload, wins once it is)
  const active = items.find((i) => i.id === activeId) ?? items[0] ?? null;
  // stays on what is shown: new receipts arrive on their own, and the buttons must not move on to one of those
  useEffect(() => {
    if (activeId === null && active) setActiveId(active.id);
  }, [activeId, active]);
  const allSelected = items.length > 0 && selected.size === items.length;
  const targets = useMemo(() => (selected.size ? [...selected] : active ? [active.id] : []), [selected, active]);
  const hint = useMemo(() => convertHint(items.filter((i) => targets.includes(i.id))), [items, targets]);

  const onFiles = (files: File[]) => {
    const { accepted, rejected } = splitInboxFiles(files);
    if (rejected.length) toast.error(`Nicht unterstützt: ${rejected.join(", ")}`);
    if (!accepted.length) return;
    upload.mutate(accepted, {
      onSuccess: ({ added, duplicates }) => {
        if (added.length) toast.success(added.length === 1 ? "1 Beleg im Eingang" : `${added.length} Belege im Eingang`);
        for (const d of duplicates) toast.info(`${d.name}: ${d.reason}`);
        if (added[0]) {
          setActiveId(added[0].id);
          setView("open");
        }
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });
  };

  const onConvert = (ids: number[], withAnalysis: boolean) => {
    convert.mutate(ids, {
      onSuccess: (created) => {
        setSelected(new Set());
        const go = () => created[0] && void navigate({ to: "/expenses/$id", params: { id: created[0].id } });
        const done = () => {
          if (created.length === 1) return go();
          toast.success(`${created.length} Ausgaben angelegt`, {
            description: withAnalysis ? "Belege werden analysiert." : "Als unvollständige Ausgaben gespeichert.",
            action: { label: "Anzeigen", onClick: () => void navigate({ to: "/expenses", search: { status: "incomplete" } }) },
          });
        };
        if (!withAnalysis) return done();
        analyze.mutate(
          created.map((e) => e.id),
          { onSuccess: done, onError: (err) => (toast.error(`Analyse nicht gestartet: ${apiErrorMessage(err)}`), done()) },
        );
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });
  };

  const onDismiss = (ids: number[]) => {
    dismiss.mutate(ids, {
      onSuccess: ({ dismissed }) => {
        setSelected(new Set());
        toast.success(dismissed === 1 ? "Beleg verworfen" : `${dismissed} Belege verworfen`);
      },
      onError: (err) => toast.error(apiErrorMessage(err)),
    });
  };

  const n = targets.length;
  const openCount = items.length + reviews.length;
  return (
    <Page
      title="Belege-Eingang"
      description="Belege aus dem Eingangsordner, aus Mails oder hier abgelegt. Daraus werden Ausgaben – analysiert wird nur, wenn du es auswählst."
      actions={
        <>
          {inboxCheck.available && (
            <Button
              variant="outline"
              size="sm"
              disabled={inboxCheck.checking}
              title={inboxCheck.title}
              onClick={() => void inboxCheck.check()}
            >
              {inboxCheck.checking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {inboxCheck.label}
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={upload.isPending} onClick={() => pickInboxFiles(onFiles)}>
            {upload.isPending ? <Loader2 className="animate-spin" /> : <Upload />}
            Dateien hinzufügen
          </Button>
        </>
      }
    >
      <DropOverlay
        active={dragging}
        onFiles={onFiles}
        label="Belege ablegen – sie landen im Eingang"
        className="fixed inset-4 z-50 text-base"
      />

      <InboxSources />

      <Tabs value={view} onValueChange={(v) => setView(v as InboxView)} className="mb-6">
        <TabsList>
          <TabsTrigger value="open">Offen{openCount > 0 && ` (${openCount})`}</TabsTrigger>
          <TabsTrigger value="history">Verlauf</TabsTrigger>
        </TabsList>
      </Tabs>

      {view === "history" && <InboxHistory />}

      {view === "open" && reviews.length > 0 && <MailReviews reviews={reviews} canFetch={!!mail?.config?.enabled} />}

      {view !== "open" || isPending || (items.length === 0 && (mailPending || reviews.length > 0)) ? null : items.length === 0 ? (
        <button
          type="button"
          onClick={() => pickInboxFiles(onFiles)}
          className="flex w-full flex-col items-center gap-2 rounded-lg border border-dashed px-6 py-16 text-center text-sm text-muted-foreground transition-colors hover:border-muted-foreground/50"
        >
          <Inbox className="size-6 opacity-60" strokeWidth={1.5} />
          <span className="font-medium text-foreground">Keine neuen Belege</span>
          <span>Dateien hier ablegen oder klicken ({INBOX_ACCEPT_LABEL}).</span>
        </button>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_1fr]">
          <div className="min-w-0">
            <div className="mb-2 flex h-8 items-center gap-2 px-1 text-sm">
              <Checkbox
                aria-label="Alle auswählen"
                checked={allSelected ? true : selected.size ? "indeterminate" : false}
                onCheckedChange={(v) => setSelected(v === true ? new Set(items.map((i) => i.id)) : new Set())}
              />
              <span className="text-muted-foreground">
                {selected.size ? `${selected.size} ausgewählt` : `${items.length} ${items.length === 1 ? "Beleg" : "Belege"}`}
              </span>
            </div>
            <InboxList
              groups={groups}
              selected={selected}
              onSelect={(id, on) =>
                setSelected((s) => {
                  const next = new Set(s);
                  if (on) next.add(id);
                  else next.delete(id);
                  return next;
                })
              }
              activeId={active?.id ?? null}
              onActivate={setActiveId}
            />
          </div>

          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={!n || busy} {...singleClick(() => onConvert(targets, false))}>
                {convert.isPending && !analyze.isPending ? <Loader2 className="animate-spin" /> : <FolderInput />}
                {n > 1 ? `${n} als Ausgaben anlegen` : "Als Ausgabe anlegen"}
              </Button>
              <Button size="sm" variant="outline" disabled={!n || busy} {...singleClick(() => onConvert(targets, true))}>
                {analyze.isPending ? <Loader2 className="animate-spin" /> : <ScanText />}
                Anlegen + analysieren
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-muted-foreground hover:text-destructive"
                disabled={!n || busy}
                {...singleClick(() => onDismiss(targets))}
              >
                <Trash2 />
                {n > 1 ? `${n} verwerfen` : "Verwerfen"}
              </Button>
            </div>
            {hint && (
              <p role="status" className="mb-2 rounded-lg border border-warning-border bg-warning-muted px-3 py-2 text-sm text-warning">
                {hint}
              </p>
            )}
            {active && active.mails.length > 0 && <ItemMail item={active} />}
            {active?.storedPath && <Preview item={active} path={active.storedPath} />}
          </div>
        </div>
      )}
    </Page>
  );
}

/** The mail the shown receipt came with. */
function ItemMail({ item }: { item: InboxItem }) {
  const mail = item.mails[0]!;
  return (
    <div className="mb-2 flex items-center gap-3 text-sm">
      <p className="min-w-0 flex-1 truncate text-muted-foreground" title={mail.sender}>
        <span className="text-foreground">{subjectLabel(mail.subject)}</span> · {originLabel(item)}
        {mail.sentAt && ` · ${formatTimestamp(mail.sentAt)}`}
      </p>
      <ShowMailButton mails={item.mails} />
    </div>
  );
}

function Preview({ item, path }: { item: InboxItem; path: string }) {
  const url = fileUrl(path);
  return (
    <div className="h-[calc(100dvh-14rem)] min-h-[28rem] overflow-auto rounded-lg border bg-muted/30">
      {isPdf(path) ? (
        <iframe key={item.id} src={url} title={item.fileName} className="size-full bg-white" />
      ) : (
        <div className="p-4">
          <img src={url} alt={item.fileName} className="mx-auto max-w-full rounded shadow-sm" />
        </div>
      )}
    </div>
  );
}

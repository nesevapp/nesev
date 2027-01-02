import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FileText, Mail } from "lucide-react";
import { originLabel, senderLabel, subjectLabel } from "@/features/mails/mail-labels";
import { ShowMailButton } from "@/features/mails/show-mail-button";
import { type InboxHistoryEntry, inboxHistoryQuery } from "@/sdk";
import { formatTimestamp } from "./inbox-files";

const OUTCOME = { deleted: "Ausgabe gelöscht", dismissed: "Verworfen", done: "Erledigt" } as const;

/** "Verlauf": what became of the receipts and mails that are no longer waiting. */
export function InboxHistory() {
  const { data, isPending, isError } = useQuery(inboxHistoryQuery);
  if (isPending) return null;
  if (isError) return <p className="text-sm text-muted-foreground">Der Verlauf konnte nicht geladen werden.</p>;
  if (!data.entries.length) {
    return (
      <p className="rounded-lg border border-dashed px-6 py-16 text-center text-sm text-muted-foreground">
        Noch nichts bearbeitet. Hier siehst du später, was aus Belegen und Mails geworden ist.
      </p>
    );
  }
  return (
    <>
      <ul className="divide-y rounded-lg border">
        {data.entries.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </ul>
      {data.more && <p className="mt-2 px-1 text-xs text-muted-foreground">Nur die letzten {data.entries.length} Einträge.</p>}
    </>
  );
}

function Entry({ entry }: { entry: InboxHistoryEntry }) {
  const isMail = entry.kind === "mail";
  const Icon = isMail ? Mail : FileText;
  const title = isMail ? subjectLabel(entry.title) : entry.title;
  // a dismissed file has lost its mail, so "hochgeladen" would be a guess
  const origin = isMail
    ? senderLabel(entry.sender)
    : entry.fromFolder || entry.mails.length
      ? originLabel({ sourcePath: entry.fromFolder ? "x" : "", mails: entry.mails })
      : "";
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 text-sm">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-label={isMail ? "Mail" : "Datei"} />
      <div className="min-w-56 flex-1">
        <div className="truncate font-medium" title={title}>
          {title}
        </div>
        <div className="truncate text-xs text-muted-foreground" title={entry.sender || undefined}>
          {formatTimestamp(entry.finishedAt)}
          {origin && ` · ${origin}`}
        </div>
      </div>
      <ShowMailButton mails={entry.mails} variant="ghost" size="xs" />
      <div className="max-w-full truncate sm:w-64 sm:text-right">
        {entry.outcome === "expense" && entry.expense ? (
          <Link to="/expenses/$id" params={{ id: entry.expense.id }} className="underline underline-offset-2">
            {[entry.expense.number ?? "Ausgabe", entry.expense.supplierName].filter(Boolean).join(" · ")}
          </Link>
        ) : (
          <span className="text-muted-foreground">{entry.outcome !== "expense" && OUTCOME[entry.outcome]}</span>
        )}
      </div>
    </li>
  );
}

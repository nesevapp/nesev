import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, CircleAlert, Info } from "lucide-react";
import { docLink } from "@/features/documents/config";
import { cn } from "@/lib/utils";
import { apiErrorMessage, type ChecklistLink, type YearChecklist, yearChecklistQuery } from "@/sdk";
import { cardOf } from "./cards";

type Item = YearChecklist["items"][number];

/** „Bereit für den Jahresabschluss?“: open points first, what is fine stays folded away. */
export function ChecklistCard({ year }: { year: number }) {
  const { data, error } = useQuery(yearChecklistQuery(year));
  const [showOk, setShowOk] = useState(false);
  if (!data)
    return error ? (
      <p role="alert" className="rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
        Die Checkliste für {year} konnte nicht geladen werden: {apiErrorMessage(error)}
      </p>
    ) : null;
  const order = { todo: 0, info: 1, ok: 2 };
  const items = [...data.items].sort((a, b) => order[a.state] - order[b.state]);
  const open = items.filter((i) => i.state !== "ok");
  const ok = items.filter((i) => i.state === "ok");
  return (
    <section aria-labelledby="checklist-title" className="rounded-lg border">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3">
        <h2 id="checklist-title" className="text-sm font-medium">
          Bereit für den Jahresabschluss {data.year}?
        </h2>
        {!data.empty && (
          <p className={cn("text-sm", data.todo ? "text-warning" : "text-success")} aria-live="polite">
            {data.todo ? `${data.todo} ${data.todo === 1 ? "Punkt ist" : "Punkte sind"} noch zu erledigen` : "nesev findet nichts mehr"}
          </p>
        )}
      </div>
      {open.length > 0 && (
        <ul className="divide-y border-t">
          {open.map((i) => (
            <Row key={i.key} item={i} />
          ))}
        </ul>
      )}
      {ok.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showOk}
            onClick={() => setShowOk(!showOk)}
            className="flex w-full items-center gap-2 border-t px-4 py-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRight className={cn("size-3.5 transition-transform", showOk && "rotate-90")} />
            {ok.length} {ok.length === 1 ? "Punkt ist" : "Punkte sind"} in Ordnung
          </button>
          {showOk && (
            <ul className="divide-y border-t">
              {ok.map((i) => (
                <Row key={i.key} item={i} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

const ICONS = { todo: CircleAlert, info: Info, ok: Check };
const TONES = { todo: "text-warning", info: "text-muted-foreground", ok: "text-success" };
const STATE_LABELS = { todo: "Zu erledigen", info: "Hinweis", ok: "In Ordnung" };

function Row({ item: i }: { item: Item }) {
  const Icon = ICONS[i.state];
  return (
    <li className="flex gap-3 px-4 py-2.5">
      <Icon className={cn("mt-0.5 size-4 shrink-0", TONES[i.state])} aria-label={STATE_LABELS[i.state]} />
      <div className="min-w-0 text-sm">
        <p>{i.title}</p>
        {i.detail && <p className="mt-0.5 max-w-prose text-xs leading-relaxed text-muted-foreground">{i.detail}</p>}
        {i.links.length > 0 && (
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {i.links.map((l, n) => (
              <li key={n}>
                <TargetLink link={l} />
              </li>
            ))}
            {i.more > 0 && <li className="text-muted-foreground">und {i.more} {i.more === 1 ? "weiterer Punkt" : "weitere Punkte"}</li>}
          </ul>
        )}
      </div>
    </li>
  );
}

const linkClass = "underline underline-offset-2 hover:text-foreground text-muted-foreground";

function TargetLink({ link: { label, target: t } }: { link: ChecklistLink }) {
  switch (t.kind) {
    case "expense":
      return (
        <Link to="/expenses/$id" params={{ id: t.id }} className={linkClass}>
          {label}
        </Link>
      );
    case "asset":
      return (
        <Link to="/assets/$id" params={{ id: t.id }} className={linkClass}>
          {label}
        </Link>
      );
    case "document":
      return (
        <Link {...docLink(t.docType, t.id)} className={linkClass}>
          {label}
        </Link>
      );
    case "uva":
    case "zm":
      return (
        <Link to="/tax" search={{ tab: t.kind, period: t.period }} className={linkClass}>
          {label}
        </Link>
      );
    case "bank":
      return (
        <Link to="/bank" search={{ status: "open", period: "all" }} className={linkClass}>
          {label}
        </Link>
      );
    case "tax-status":
      return (
        <Link to="/settings" search={{ tab: "belege" }} hash="steuerstatus" className={linkClass}>
          {label}
        </Link>
      );
    case "backup":
      return (
        <Link to="/export" className={linkClass}>
          {label}
        </Link>
      );
    case "e1a":
      return (
        <a href="#e1a" className={linkClass}>
          {label}
        </a>
      );
    case "question":
      return (
        <a href={`#${cardOf(t.field)}`} className={linkClass}>
          {label}
        </a>
      );
  }
}

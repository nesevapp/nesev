import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpCircle, ExternalLink, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type UpdateStatus, updateStatusQuery } from "@/sdk";

const DISMISS_KEY = "nesev.update-dismissed";

/** The command that updates this install (release binary or source checkout); the desktop app has none (new download). */
export function updateCommand(install: UpdateStatus["install"]): string | null {
  if (install === "desktop") return null;
  return install === "binary" ? "nesev update" : "git pull && bun install && bun run build";
}

/**
 * Inside the desktop app with its updater: the shell sets `window.__NESEV_DESKTOP__ = { update: true }` (an
 * initialization script, no IPC). Its update then starts from a link to `nesev-desktop://update`, which the shell
 * intercepts; in a normal browser that link would do nothing, so it's only shown inside the app.
 */
export function canUpdateInApp(install: UpdateStatus["install"]): boolean {
  if (install !== "desktop" || typeof window === "undefined") return false;
  return (window as { __NESEV_DESKTOP__?: { update?: boolean } }).__NESEV_DESKTOP__?.update === true;
}

export const DESKTOP_UPDATE_URL = "nesev-desktop://update";

/** The release page (notes + app downloads): the release's own link, else the latest release. */
export const releasePageUrl = (data: UpdateStatus) => data.url ?? "https://github.com/nesevapp/nesev/releases/latest";

function dismissedVersion(): string | null {
  try {
    return localStorage.getItem(DISMISS_KEY);
  } catch {
    return null;
  }
}

/** Sidebar card when a newer release is out; hidden per version once closed (security updates come back daily). */
export function UpdateHint() {
  const { data } = useQuery(updateStatusQuery);
  const [dismissed, setDismissed] = useState(dismissedVersion);
  if (!data?.newer || !data.latest) return null;
  if (dismissed === data.latest && !data.security) return null;

  const close = () => {
    try {
      localStorage.setItem(DISMISS_KEY, data.latest!);
    } catch {
      // storage unavailable: it comes back on the next load
    }
    setDismissed(data.latest);
  };
  const Icon = data.security ? ShieldAlert : ArrowUpCircle;
  const command = updateCommand(data.install);
  const inApp = canUpdateInApp(data.install);

  return (
    <div
      role="status"
      className={cn(
        "relative mx-3 mb-3 flex shrink-0 flex-col gap-1.5 rounded-lg border p-3 text-xs",
        data.security ? "border-warning-border bg-warning-muted text-warning" : "bg-background",
      )}
    >
      <button
        type="button"
        onClick={close}
        aria-label="Hinweis schließen"
        className="absolute top-2 right-2 rounded p-0.5 opacity-60 hover:opacity-100"
      >
        <X className="size-3.5" />
      </button>
      <span className="flex items-center gap-1.5 pr-5 font-medium">
        <Icon className="size-4 shrink-0" strokeWidth={1.75} />
        {data.security ? "Sicherheitsupdate" : "Update"}: nesev {data.latest}
      </span>
      {command ? (
        <span className={cn(!data.security && "text-muted-foreground")}>
          Du hast {data.current}. Im Terminal: <code className="font-mono">{command}</code>
        </span>
      ) : inApp ? (
        <span className={cn(!data.security && "text-muted-foreground")}>
          Du hast {data.current}. Die App lädt das Update und startet neu, deine Daten bleiben.
        </span>
      ) : (
        <span className={cn(!data.security && "text-muted-foreground")}>
          Du hast {data.current}. Lade die neue Version der App herunter und ersetze die alte, deine Daten bleiben.
        </span>
      )}
      {inApp && (
        <Button size="sm" className="mt-1 h-7 self-start text-xs" asChild>
          <a href={DESKTOP_UPDATE_URL}>Jetzt aktualisieren</a>
        </Button>
      )}
      {(data.url || !command) && (
        <a
          href={releasePageUrl(data)}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
        >
          {command || inApp ? "Was ist neu" : "Neue Version herunterladen"} <ExternalLink className="size-3" />
        </a>
      )}
    </div>
  );
}

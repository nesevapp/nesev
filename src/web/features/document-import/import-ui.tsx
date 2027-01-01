import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Hash } from "lucide-react";
import { IMPORT_STATUS_LABELS, type ImportStatus } from "@shared/document-import";
import { confidenceLevel, FIELD_SOURCE_LABELS, type FieldSuggestion } from "@shared/receipts";
import { cn } from "@/lib/utils";
import { documentImportNumberingQuery } from "@/sdk";

const STATUS_TONES: Record<ImportStatus, string> = {
  new: "border-border bg-secondary text-secondary-foreground",
  queued: "border-info-border bg-info-muted text-info",
  running: "border-info-border bg-info-muted text-info",
  analyzed: "border-highlight-border bg-highlight-muted text-highlight",
  failed: "border-danger-border bg-danger-muted text-danger",
  imported: "border-success-border bg-success-muted text-success",
  dismissed: "border-dashed border-border text-muted-foreground",
};

export function ImportStatusBadge({ status, className }: { status: ImportStatus; className?: string }) {
  return (
    <span className={cn("inline-flex h-5 items-center rounded-full border px-2 text-xs font-medium whitespace-nowrap", STATUS_TONES[status], className)}>
      {IMPORT_STATUS_LABELS[status]}
    </span>
  );
}

/** Dot with the suggestion's confidence (green / amber / red), source and note as tooltip. */
export function ConfidenceDot({ s, className }: { s: FieldSuggestion<unknown> | undefined; className?: string }) {
  if (!s) return null;
  const level = confidenceLevel(s.confidence);
  return (
    <span
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        level === "high" ? "bg-success-solid" : level === "medium" ? "bg-warning-solid" : "bg-danger-solid",
        className,
      )}
      title={`Erkannt: Sicherheit ${Math.round(s.confidence * 100)} % · ${FIELD_SOURCE_LABELS[s.source]}${s.note ? ` · ${s.note}` : ""}`}
    />
  );
}

/** Label text with the confidence dot of its suggestion. */
export function SuggestedLabel({ label, s }: { label: string; s?: FieldSuggestion<unknown> }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {label}
      <ConfidenceDot s={s} />
    </span>
  );
}

/** The note of a low/medium-confidence suggestion under its field. */
export function SuggestionNote({ s }: { s?: FieldSuggestion<unknown> }) {
  if (!s?.note || confidenceLevel(s.confidence) === "high") return null;
  return <p className="text-xs text-warning">{s.note}</p>;
}

/**
 * After imports: the highest imported number per year, and where the numbering for new invoices is set (nesev skips
 * numbers that already exist, so the next own invoice continues after the imported ones).
 */
export function NumberingHint({ className }: { className?: string }) {
  const { data: years = [] } = useQuery(documentImportNumberingQuery);
  if (!years.length) return null;
  return (
    <div className={cn("flex items-start gap-3 rounded-lg border border-info-border bg-info-muted px-4 py-3 text-sm", className)}>
      <Hash className="mt-0.5 size-4 shrink-0 text-info" />
      <div className="space-y-1">
        <div>
          {years.map((y, i) => (
            <span key={y.year}>
              {i > 0 && " · "}
              {y.year}: höchste importierte Nummer <span className="tabular font-medium">{y.highest}</span> ({y.count - y.creditNotes}{" "}
              {y.count - y.creditNotes === 1 ? "Rechnung" : "Rechnungen"}
              {y.creditNotes > 0 && `, ${y.creditNotes} ${y.creditNotes === 1 ? "Storno" : "Stornos"}`})
            </span>
          ))}
        </div>
        <div className="text-muted-foreground">
          Neue Rechnungen setzen danach fort – Format und nächste Nummer unter{" "}
          <Link to="/settings" search={{ tab: "belege" }} hash="nummernkreise" className="text-foreground underline underline-offset-2">
            Einstellungen → Nummernkreise
          </Link>{" "}
          prüfen.
        </div>
      </div>
    </div>
  );
}

export function formatBytes(n: number): string {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

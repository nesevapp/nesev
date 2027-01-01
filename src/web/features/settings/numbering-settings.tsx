import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { todayIso } from "@shared/dates";
import type { NumberedType } from "@shared/documents";
import { duplicatePatternError, formatNumber, MAX_SEQUENCE, type NumberFormats, NUMBERED_TYPES, validateNumberPattern } from "@shared/numbering";
import { FormSection } from "@/components/form-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiErrorMessage, type NumberingEntry, type NumberingInput, numberingQuery, useUpdateNumbering } from "@/sdk";

type Draft = Record<NumberedType, { pattern: string; next: string }>;

const toDraft = (types: NumberingEntry[]): Draft =>
  Object.fromEntries(types.map((t) => [t.type, { pattern: t.pattern, next: String(t.next) }])) as Draft;

const PLACEHOLDERS: [string, string][] = [
  ["{JJJJ}", "Jahr (2026)"],
  ["{JJ}", "Jahr zweistellig (26)"],
  ["{N}", "laufende Nummer (16)"],
  ["{NNNN}", "laufende Nummer mit Nullen auf 4 Stellen (0016); {NN} bis {NNNNNN} für 2 bis 6 Stellen"],
];

interface RowState {
  patternError: string | null;
  next: number | null;
  nextError: string | null;
  preview: string | null;
  /** next number raised above the current one: numbers in between are skipped */
  gap: { from: number; to: number } | null;
}

function rowState(entry: NumberingEntry, draft: { pattern: string; next: string }, year: number): RowState {
  const pattern = draft.pattern.trim();
  const patternError = validateNumberPattern(pattern);
  const raw = draft.next.trim();
  const next = /^\d+$/.test(raw) ? Number(raw) : null;
  // only an edited next number is sent and checked against the existing numbers (like the server does): with gaps
  // (imported 1–5 and 20, sequence at 0) the unchanged next free number 6 lies below minNext 21 and is fine
  const edited = raw !== String(entry.next);
  const nextError =
    next === null || next < 1
      ? "Bitte eine ganze Zahl ab 1 eingeben"
      : next > MAX_SEQUENCE
        ? `Höchstens ${MAX_SEQUENCE}`
        : edited && next < entry.minNext
          ? `Mindestens ${entry.minNext}${entry.highest ? ` – ${entry.highest} ist bereits vergeben` : ""}`
          : null;
  return {
    patternError,
    next,
    nextError,
    preview: !patternError && next !== null && !nextError ? formatNumber(pattern, year, next) : null,
    gap: next !== null && !nextError && next > entry.next ? { from: entry.next, to: next - 1 } : null,
  };
}

/** "Nummernkreise" in Einstellungen → Belege: number pattern and next number per numbered type (src/shared/numbering.ts). */
export function NumberingSettingsSection() {
  const thisYear = Number(todayIso().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const { data } = useQuery(numberingQuery(year));
  const update = useUpdateNumbering();
  const [draft, setDraft] = useState<Draft | null>(null);

  // server data (year switch, save, refetch after finalizing elsewhere) replaces the form
  useEffect(() => {
    if (data) setDraft(toDraft(data.types));
  }, [data]);

  if (!data || !draft || data.year !== year) {
    return (
      <div id="nummernkreise" className="max-w-4xl scroll-mt-8 border-t pt-8">
        <FormSection title="Nummernkreise">
          <p className="text-sm text-muted-foreground">Wird geladen…</p>
        </FormSection>
      </div>
    );
  }

  const rows = data.types.map((entry) => ({ entry, d: draft[entry.type], s: rowState(entry, draft[entry.type], year) }));
  const changed = rows.filter(({ entry, d }) => d.pattern.trim() !== entry.pattern || d.next.trim() !== String(entry.next));
  const dirty = changed.length > 0;
  const formats = Object.fromEntries(rows.map(({ entry, d }) => [entry.type, d.pattern.trim()])) as NumberFormats;
  const duplicate = rows.every(({ s }) => !s.patternError) ? duplicatePatternError(formats) : null;
  const invalid = rows.some(({ s }) => s.patternError || s.nextError) || !!duplicate;

  const set = (type: NumberedType, patch: Partial<{ pattern: string; next: string }>) =>
    setDraft({ ...draft, [type]: { ...draft[type], ...patch } });

  const save = () => {
    const types: NumberingInput["types"] = {};
    for (const { entry, d, s } of changed) {
      types[entry.type] = { pattern: d.pattern.trim(), ...(d.next.trim() !== String(entry.next) && s.next !== null ? { next: s.next } : {}) };
    }
    update.mutate(
      { year, types },
      {
        onSuccess: () => toast.success("Nummernkreise gespeichert"),
        onError: (err) => toast.error(apiErrorMessage(err)),
      },
    );
  };

  return (
    <div id="nummernkreise" className="max-w-4xl scroll-mt-8 border-t pt-8">
      <FormSection
        title="Nummernkreise"
        description="Format und nächste Nummer je Belegart, z. B. um die Nummern aus einem anderen Programm fortzuführen. Finalisierte Nummern ändern sich nie: ein neues Format gilt ab der nächsten Nummer."
      >
        <div className="grid gap-1.5 rounded-lg border bg-muted/40 px-4 py-3 text-sm">
          <p className="font-medium">Platzhalter</p>
          <ul className="grid gap-0.5 text-muted-foreground">
            {PLACEHOLDERS.map(([code, text]) => (
              <li key={code}>
                <code className="font-mono text-foreground">{code}</code> {text}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            Erlaubt sind außerdem Buchstaben (ohne Umlaute), Ziffern und <code className="font-mono">- / . _ #</code>. Das Jahr muss
            enthalten sein, weil die Nummern jedes Jahr neu beginnen. Beispiel: <code className="whitespace-nowrap font-mono text-foreground">RE-{"{N}"}/{"{JJJJ}"}</code>{" "}
            mit nächster Nummer 16 → <span className="whitespace-nowrap font-mono text-foreground">RE-16/{year}</span>.
          </p>
        </div>

        <div className="flex items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="numbering-year">Jahr</Label>
            <Select value={String(year)} onValueChange={(v) => setYear(Number(v))} disabled={dirty}>
              <SelectTrigger id="numbering-year" className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[thisYear - 1, thisYear, thisYear + 1].map((y) => (
                  <SelectItem key={y} value={String(y)}>
                    {y}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="pb-2 text-xs text-muted-foreground">
            {dirty ? "Zum Wechseln des Jahres erst speichern oder verwerfen." : "Die nächste Nummer gilt für Belege mit Datum in diesem Jahr."}
          </p>
        </div>

        <ul className="divide-y rounded-lg border">
          {rows.map(({ entry, d, s }) => (
            <li key={entry.type} className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <div className="grid min-w-0 gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`numbering-${entry.type}`}>{entry.label}</Label>
                  {d.pattern.trim() !== entry.defaultPattern && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={() => set(entry.type, { pattern: entry.defaultPattern })}
                    >
                      <RotateCcw className="size-3" /> Standard ({entry.defaultPattern})
                    </Button>
                  )}
                </div>
                <Input
                  id={`numbering-${entry.type}`}
                  value={d.pattern}
                  onChange={(e) => set(entry.type, { pattern: e.target.value })}
                  maxLength={60}
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono"
                  aria-invalid={!!s.patternError}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`numbering-next-${entry.type}`}>Nächste Nummer {year}</Label>
                <Input
                  id={`numbering-next-${entry.type}`}
                  value={d.next}
                  onChange={(e) => set(entry.type, { next: e.target.value })}
                  inputMode="numeric"
                  className="tabular"
                  aria-invalid={!!s.nextError}
                />
              </div>
              <div className="text-xs sm:col-span-2">
                {s.patternError ? (
                  <p className="text-danger">{s.patternError}</p>
                ) : s.nextError ? (
                  <p className="text-danger">{s.nextError}</p>
                ) : (
                  <p className="text-muted-foreground">
                    Nächste: <span className="font-mono text-foreground">{s.preview}</span>
                    {entry.highest && <> · zuletzt vergeben: <span className="font-mono">{entry.highest}</span></>}
                  </p>
                )}
                {s.gap && (
                  <p className="mt-0.5 text-warning">
                    {s.gap.from === s.gap.to ? `Nummer ${s.gap.from} wird` : `Nummern ${s.gap.from} bis ${s.gap.to} werden`} übersprungen – passt,
                    wenn diese Nummern im bisherigen Programm vergeben wurden.
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
        {duplicate && <p className="text-sm text-danger">{duplicate}</p>}

        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={save} disabled={!dirty || invalid || update.isPending}>
            {update.isPending ? "Speichern…" : "Nummernkreise speichern"}
          </Button>
          <Button type="button" variant="ghost" disabled={!dirty} onClick={() => setDraft(toDraft(data.types))}>
            Verwerfen
          </Button>
        </div>
      </FormSection>
    </div>
  );
}

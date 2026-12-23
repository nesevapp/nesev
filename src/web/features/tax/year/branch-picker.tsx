import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronsUpDown, Search, X } from "lucide-react";
import { BRANCH_CODES, branchCodeProblem, BRANCHES } from "@shared/branches";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const search = (q: string) => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const text = (code: string) => `${code} ${BRANCHES[code]}`.toLowerCase();
  const found = BRANCH_CODES.filter((code) => words.every((w) => (/^\d+$/.test(w) ? code.startsWith(w) : text(code).includes(w))));
  // „programm“: Programmierungstätigkeiten before Fernsehprogramme
  const atWordStart = (code: string) => words.every((w) => text(code).split(/[^\p{L}\d]+/u).some((x) => x.startsWith(w)));
  return [...found.filter(atWordStart), ...found.filter((code) => !atWordStart(code))];
};

/** Branchenkennzahl from the official ÖNACE 2025 list, searched by number or text. An invalid stored code still shows. */
export function BranchPicker({ labelledBy, value, onChange }: { labelledBy?: string; value: string | undefined; onChange: (v: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const id = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const options = search(q);
  const oldCode = /^\d{3}$/.test(q.trim()) ? branchCodeProblem(q.trim()) : null;
  const invalid = value !== undefined && branchCodeProblem(value) !== null;

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const select = (code: string | null) => {
    if (code !== (value ?? null)) onChange(code);
    setOpen(false);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setActive((i) => Math.min(i + 1, options.length - 1));
    else if (e.key === "ArrowUp") setActive((i) => Math.max(i - 1, 0));
    else if (e.key === "Enter") options[active] && select(options[active]);
    else return;
    e.preventDefault();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQ("");
          setActive(Math.max(0, BRANCH_CODES.indexOf(value ?? "")));
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-labelledby={labelledBy ? `${labelledBy} ${id}-value` : undefined}
          aria-invalid={invalid || undefined}
          className="w-72 max-w-full justify-between px-3 font-normal"
        >
          <span id={`${id}-value`} className={cn("truncate", !value && "text-muted-foreground")}>
            {value ? `${value} ${BRANCHES[value] ?? "(ungültig)"}` : "Auswählen…"}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-0">
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Nummer oder Tätigkeit…"
            role="searchbox"
            aria-label="Branche suchen"
            aria-controls={`${id}-list`}
            aria-activedescendant={options[active] ? `${id}-${options[active]}` : undefined}
            className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        <ul ref={listRef} id={`${id}-list`} role="listbox" className="max-h-72 overflow-y-auto p-1">
          {options.map((code, i) => (
            <li
              key={code}
              id={`${id}-${code}`}
              data-index={i}
              role="option"
              aria-selected={code === value}
              onMouseMove={() => setActive(i)}
              onClick={() => select(code)}
              className={cn("flex cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-sm", i === active && "bg-accent text-accent-foreground")}
            >
              <span className="tabular">{code}</span>
              <span className="min-w-0 flex-1">{BRANCHES[code]}</span>
              {code === value && <Check className="mt-0.5 size-4 shrink-0" />}
            </li>
          ))}
          {options.length === 0 && <li className="px-2 py-4 text-sm text-muted-foreground">{oldCode ?? "Nichts gefunden."}</li>}
        </ul>
        {value && (
          <div className="border-t p-1">
            <button
              type="button"
              onClick={() => select(null)}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <X className="size-4" /> Auswahl entfernen
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

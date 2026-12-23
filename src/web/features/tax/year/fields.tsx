import { createContext, type ReactNode, use, useId, useState } from "react";
import { formatDate } from "@shared/dates";
import { formatCentsPlain, parseMoneyToCents } from "@shared/money";
import { MAX_ANSWER_CENTS } from "@shared/schemas/tax-year";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// Answer controls of the Jahresabschluss. Each one saves on its own (choice: at once, text: on blur) and can be
// unanswered, which plain switches and number inputs can't show.

/** An answer is on its way to the server: choices wait for it, so that two quick clicks don't work on the same old state. */
export const SavingContext = createContext(false);

/** One question: label and explanation on the left, the control on the right. */
export function Question({ label, help, open, children }: { label: string; help?: ReactNode; open?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="grid gap-x-8 gap-y-2 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
      <div className="max-w-prose">
        <div id={id} className="text-sm font-medium">
          {label}
          {open && <span className="ml-2 text-xs font-normal text-warning">offen</span>}
        </div>
        {help && <div className="mt-1 text-xs leading-relaxed text-muted-foreground">{help}</div>}
      </div>
      <div className="sm:min-w-56 sm:justify-self-end">{children(id)}</div>
    </div>
  );
}

/** Segmented choice; clicking the active option again clears the answer. */
export function Choice<T extends string>({
  labelledBy,
  value,
  options,
  onChange,
  disabled,
}: {
  labelledBy?: string;
  value: T | undefined;
  options: { value: T; label: string }[];
  onChange: (v: T | null) => void;
  disabled?: boolean;
}) {
  const saving = use(SavingContext);
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex w-fit flex-wrap rounded-md border p-0.5 text-sm">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={disabled}
          // not `disabled`: that would take the keyboard focus away after every click
          aria-disabled={saving || undefined}
          onClick={() => !saving && onChange(value === o.value ? null : o.value)}
          className={cn(
            "rounded px-3 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60 aria-disabled:cursor-default aria-disabled:opacity-60",
            value === o.value ? "bg-secondary font-medium" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function YesNo({ value, onChange, ...rest }: { labelledBy?: string; value: boolean | undefined; onChange: (v: boolean | null) => void; disabled?: boolean }) {
  return (
    <Choice
      {...rest}
      value={value === undefined ? undefined : value ? "yes" : "no"}
      options={[
        { value: "yes", label: "Ja" },
        { value: "no", label: "Nein" },
      ]}
      onChange={(v) => onChange(v === null ? null : v === "yes")}
    />
  );
}

/**
 * Text input that saves a parsed value on blur or Enter; empty = not answered. An entry that can't be saved stays in
 * the field with `rule` below it (Escape brings the saved value back). The text isn't reformatted on focus: that would
 * drop the selection made by Tab, and typing would append to the old value.
 */
function CommitInput<T>({
  labelledBy,
  value,
  show,
  parse,
  rule,
  onChange,
  className,
  suffix,
  ...props
}: {
  labelledBy?: string;
  value: T | undefined;
  show: (v: T) => string;
  parse: (s: string) => T | null;
  /** what is allowed, German */
  rule: string;
  onChange: (v: T | null) => void;
  suffix?: string;
} & Pick<React.ComponentProps<typeof Input>, "className" | "placeholder" | "maxLength" | "inputMode" | "type" | "min" | "max">) {
  const ruleId = useId();
  const [text, setText] = useState<string | null>(null);
  /** left with an entry that can't be saved */
  const [refused, setRefused] = useState(false);
  const reset = () => {
    setText(null);
    setRefused(false);
  };
  const commit = (input: HTMLInputElement) => {
    // a half-typed date reads as "" but isn't meant to clear the answer
    const incomplete = input.validity.badInput;
    if (text === null && !incomplete) return setRefused(false);
    const entered = (text ?? "").trim();
    const next = entered === "" ? null : parse(entered);
    if (incomplete || (entered !== "" && next === null)) return setRefused(true);
    if (next !== null ? next !== value : value !== undefined) onChange(next);
    reset();
  };
  return (
    <div>
      <div className="flex items-center gap-2">
        <Input
          {...props}
          aria-labelledby={labelledBy}
          aria-invalid={refused || undefined}
          aria-describedby={refused ? ruleId : undefined}
          autoComplete="off"
          className={cn("tabular", className)}
          value={text ?? (value === undefined ? "" : show(value))}
          onChange={(e) => {
            setText(e.target.value);
            if (refused && parse(e.target.value) !== null) setRefused(false);
          }}
          onBlur={(e) => commit(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit(e.currentTarget);
            if (e.key === "Escape") {
              // a half-typed date is only in the DOM, which React doesn't touch while the value stays the same
              e.currentTarget.value = value === undefined ? "" : show(value);
              reset();
            }
          }}
        />
        {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
      </div>
      {refused && (
        <p id={ruleId} role="alert" className="mt-1 max-w-56 text-xs text-danger">
          Nicht gespeichert. {rule}
        </p>
      )}
    </div>
  );
}

type FieldProps<T> = { labelledBy?: string; value: T | undefined; onChange: (v: T | null) => void; placeholder?: string };

export function MoneyInput(p: FieldProps<number>) {
  const parse = (s: string) => {
    const v = parseMoneyToCents(s);
    return v === null || v < 0 || v > MAX_ANSWER_CENTS ? null : v;
  };
  return <CommitInput {...p} show={formatCentsPlain} parse={parse} rule="Erlaubt ist ein Betrag ab 0, z. B. 1.234,56." inputMode="decimal" suffix="€" className="w-36 text-right" />;
}

export function IntegerInput({ min, max, suffix, ...p }: FieldProps<number> & { min: number; max: number; suffix?: string }) {
  const parse = (s: string) => (/^\d{1,4}$/.test(s.trim()) && Number(s) >= min && Number(s) <= max ? Number(s) : null);
  return <CommitInput {...p} show={String} parse={parse} rule={`Erlaubt ist eine ganze Zahl von ${min} bis ${max}.`} inputMode="numeric" suffix={suffix} className="w-20 text-right" />;
}

export function DateInput({ min, max, ...p }: FieldProps<string> & { min: string; max: string }) {
  return (
    <CommitInput
      {...p}
      type="date"
      min={min}
      max={max}
      show={(v) => v}
      parse={(s) => (s >= min && s <= max ? s : null)}
      rule={`Erlaubt ist ein ganzes Datum von ${formatDate(min)} bis ${formatDate(max)}.`}
      className="w-40"
    />
  );
}

/** Card of the page: title, one line of explanation, content. */
export function YearCard({ id, title, hint, children, action }: { id: string; title: string; hint?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-6">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-prose">
          <h2 id={`${id}-title`} className="text-sm font-medium">
            {title}
          </h2>
          {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

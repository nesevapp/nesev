import type { TaxYearAnswers, TaxYearPatch } from "@shared/schemas/tax-year";

// Entries of the text fields that aren't saved (yet), per year and answer. They live outside the fields because those
// are gone after a year switch, while a save may still be refused then: the entry is there again when the user returns.

export type AnswerField = keyof TaxYearAnswers;

export type Draft =
  /** breaks the rule of the field; never sent */
  | { status: "invalid"; text: string }
  | { status: "saving"; text: string; value: unknown }
  /** the server said no (filed year, …) or wasn't reachable */
  | { status: "refused"; text: string };

export type DraftStore = ReturnType<typeof createDraftStore>;

export function createDraftStore() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const keyOf = (year: number, field: AnswerField) => `${year}:${field}`;
  const get = (year: number, field: AnswerField) => drafts.get(keyOf(year, field));
  const set = (year: number, field: AnswerField, draft: Draft | undefined) => {
    if (get(year, field) === draft) return;
    if (draft) drafts.set(keyOf(year, field), draft);
    else drafts.delete(keyOf(year, field));
    for (const l of listeners) l();
  };
  return {
    get,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Follows a save: its entries go once it succeeded and stay as refused otherwise. An entry made since is left alone. */
    async track(year: number, patch: TaxYearPatch, saved: Promise<unknown>) {
      const sent = (Object.keys(patch) as AnswerField[]).map((field) => ({ field, draft: get(year, field) }));
      const settle = (next: (d: Draft) => Draft | undefined) => {
        for (const { field, draft } of sent) if (draft && get(year, field) === draft) set(year, field, next(draft));
      };
      try {
        await saved;
      } catch {
        return settle((d) => (d.status === "saving" ? { status: "refused", text: d.text } : d));
      }
      // React Query tells the page about the new answers in a task of its own: without this the old one flashes up
      await new Promise((r) => setTimeout(r));
      settle(() => undefined);
    },
  };
}

/**
 * What leaving a field (or Enter) does with its entry. `draft`: the new one, undefined = none; `save`: the value to
 * send, null = not answered.
 */
export function commitEntry<T>(
  text: string,
  o: { incomplete: boolean; saved: T | undefined; draft: Draft | undefined; parse: (s: string) => T | null; show: (v: T) => string },
): { draft: Draft | undefined; save?: { value: T | null } } {
  const entered = text.trim();
  const value = entered === "" ? null : o.parse(entered);
  if (o.incomplete || (entered !== "" && value === null)) return { draft: { status: "invalid", text } };
  const saving = o.draft?.status === "saving" ? o.draft : null;
  if (value === (saving ? saving.value : (o.saved ?? null))) return { draft: saving ?? undefined };
  return { draft: { status: "saving", text: value === null ? "" : o.show(value), value }, save: { value } };
}

/** Toast for a refused answer. The lock message of the server already says „Nicht gespeichert“. `year`: only when another one is shown. */
export function notSavedText(message: string, year?: number) {
  const reason = message.replace(/^Nicht gespeichert:\s*/, "");
  return `${year ? `Angabe für ${year} nicht gespeichert` : "Nicht gespeichert"}: ${reason}`;
}

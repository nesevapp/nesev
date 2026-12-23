import type { MutationOptions, QueryClient, QueryKey } from "@tanstack/react-query";
import type { TaxYearPatch } from "@shared/schemas/tax-year";
import { keys } from "./keys";

/** `year`: the one the answer was given for, not the one shown when the save runs or the response arrives. */
export type TaxYearSave = { year: number; json: TaxYearPatch };

export const TAX_YEAR_SAVE_KEY = ["tax-year-save"] as const;

/**
 * Saves answers of a year. React Query replaces the options of a waiting mutation on every render, so nothing in here
 * may depend on the page: the year comes only from the variables.
 */
export function taxYearSaveOptions<T>(d: {
  qc: QueryClient;
  save: (year: number, json: TaxYearPatch) => Promise<T>;
  /** refreshes what depends on the answers, except the result just written */
  invalidate: (saved: QueryKey) => unknown;
  onError?: (err: Error, save: TaxYearSave) => void;
}) {
  return {
    mutationKey: TAX_YEAR_SAVE_KEY,
    mutationFn: ({ year, json }) => d.save(year, json),
    // One after the other: two quick answers must not overwrite the page with the older result. Also across years,
    // whose results depend on each other.
    scope: { id: "tax-year" },
    onSuccess: async (saved, { year }) => {
      const key = keys.tax.yearEnd(year);
      // a refetch that started before the save would bring the old answers back
      await d.qc.cancelQueries({ queryKey: key });
      d.qc.setQueryData(key, saved);
      void d.invalidate(key);
    },
    onError: (err, save) => d.onError?.(err, save),
  } satisfies MutationOptions<T, Error, TaxYearSave>;
}

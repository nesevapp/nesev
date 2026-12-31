import { keepPreviousData, queryOptions, useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import type { TaxYearPatch } from "@shared/schemas/tax-year";
import { parseResponse, taxYears } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";
import { TAX_YEAR_SAVE_KEY, type TaxYearSave, taxYearSaveOptions } from "./tax-year-save";

/** Jahresabschluss: the answers of a year and the result computed from them. */
export const taxYearsApi = {
  get: (year: number) => parseResponse(taxYears[":year"].$get({ param: { year: String(year) } })),
  /** patch: omitted = unchanged, null = not answered */
  update: (year: number, json: TaxYearPatch) => parseResponse(taxYears[":year"].$put({ param: { year: String(year) }, json })),
};

export type { TaxYearPatch };

export const taxYearQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.yearEnd(year), queryFn: () => taxYearsApi.get(year), placeholderData: keepPreviousData });

/** The year is part of what is saved: `mutate({ year, json })`. `onError` also runs after a year switch or when the page is gone. */
export function useUpdateTaxYear(onError?: (err: Error, save: TaxYearSave) => void) {
  const qc = useQueryClient();
  const invalidate = useInvalidate();
  return useMutation(taxYearSaveOptions({ qc, save: taxYearsApi.update, invalidate: (saved) => invalidate("taxYears", saved), onError }));
}

/** An answer of this year is on its way to the server (or waits for an earlier one). */
export const useIsSavingTaxYear = (year: number) =>
  useIsMutating({ mutationKey: TAX_YEAR_SAVE_KEY, predicate: (m) => (m.state.variables as TaxYearSave | undefined)?.year === year }) > 0;

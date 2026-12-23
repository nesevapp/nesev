import { keepPreviousData, queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { TaxYearPatch } from "@shared/schemas/tax-year";
import { parseResponse, taxYears } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";

/** Jahresabschluss: the answers of a year and the result computed from them. */
export const taxYearsApi = {
  get: (year: number) => parseResponse(taxYears[":year"].$get({ param: { year: String(year) } })),
  /** patch: omitted = unchanged, null = not answered */
  update: (year: number, json: TaxYearPatch) => parseResponse(taxYears[":year"].$put({ param: { year: String(year) }, json })),
};

export type TaxYear = Awaited<ReturnType<typeof taxYearsApi.get>>;
export type { TaxYearPatch };

export const taxYearQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.yearEnd(year), queryFn: () => taxYearsApi.get(year), placeholderData: keepPreviousData });

export function useUpdateTaxYear(year: number, onError?: (err: Error) => void) {
  const qc = useQueryClient();
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (json: TaxYearPatch) => taxYearsApi.update(year, json),
    // one after the other: two quick answers must not overwrite the page with the older result
    scope: { id: `tax-year-${year}` },
    onSuccess: async (saved) => {
      const key = keys.tax.yearEnd(year);
      // a refetch that started before the save would bring the old answers back
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData(key, saved);
      void invalidate("taxYears", key);
    },
    onError,
  });
}

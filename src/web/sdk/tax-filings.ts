import { queryOptions, useMutation } from "@tanstack/react-query";
import type { TaxFilingCreateInput } from "@shared/schemas/tax-filing";
import type { TaxFilingKind } from "@shared/tax-filings";
import { idParam, isConflict, parseResponse, taxFilings } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";

/** Filed UVA / ZM / annual returns: a filing locks its period until it is reopened („Korrigieren“). */
export const taxFilingsApi = {
  list: (year?: number) => parseResponse(taxFilings.index.$get({ query: { year: year ? String(year) : undefined } })),
  status: (kind: TaxFilingKind, period: string) => parseResponse(taxFilings.status.$get({ query: { kind, period } })),
  create: (json: TaxFilingCreateInput) => parseResponse(taxFilings.index.$post({ json })),
  reopen: (id: number, reason: string) => parseResponse(taxFilings[":id"].reopen.$post({ param: idParam(id), json: { reason } })),
};

export type TaxFiling = Awaited<ReturnType<typeof taxFilingsApi.list>>[number];
export type TaxFilingStatus = Awaited<ReturnType<typeof taxFilingsApi.status>>;
export type { TaxFilingCreateInput, TaxFilingKind };

export const taxFilingsQuery = (year?: number) =>
  queryOptions({ queryKey: keys.tax.filings(year), queryFn: () => taxFilingsApi.list(year) });

export const taxFilingStatusQuery = (kind: TaxFilingKind, period: string) =>
  queryOptions({ queryKey: keys.tax.filingStatus(kind, period), queryFn: () => taxFilingsApi.status(kind, period) });

/** `onError` also runs when the dialog is closed (or another call started) before the answer arrives. */
export function useCreateTaxFiling(onError?: (err: Error) => void) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (json: TaxFilingCreateInput) => taxFilingsApi.create(json),
    onSuccess: () => invalidate("taxFilings"),
    // 409: the figures have changed since they were shown, or the period has been filed elsewhere
    onError: (err) => {
      if (isConflict(err)) void invalidate("taxFilings");
      onError?.(err);
    },
  });
}

export function useReopenTaxFiling(onError?: (err: Error) => void) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) => taxFilingsApi.reopen(id, reason),
    onSuccess: () => invalidate("taxFilings"),
    onError,
  });
}

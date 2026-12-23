import { queryOptions, useMutation } from "@tanstack/react-query";
import type { TaxFilingCreateInput } from "@shared/schemas/tax-filing";
import type { TaxFilingKind } from "@shared/tax-filings";
import { idParam, isConflict, parseResponse, taxFilings } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";

/** Filed UVA / ZM / annual returns: a filing locks its period until it is reopened („Korrigieren“). */
export const taxFilingsApi = {
  status: (kind: TaxFilingKind, period: string) => parseResponse(taxFilings.status.$get({ query: { kind, period } })),
  effects: (kind: TaxFilingKind, period: string, euIn021: boolean) => parseResponse(taxFilings.effects.$get({ query: { kind, period, euIn021: euIn021 ? "1" : "0" } })),
  create: (json: TaxFilingCreateInput) => parseResponse(taxFilings.index.$post({ json })),
  reopen: (id: number, reason: string) => parseResponse(taxFilings[":id"].reopen.$post({ param: idParam(id), json: { reason } })),
};

export type TaxFilingStatus = Awaited<ReturnType<typeof taxFilingsApi.status>>;
export type TaxFiling = TaxFilingStatus["history"][number];
type TaxFilingResult = Pick<Awaited<ReturnType<typeof taxFilingsApi.create>>, "affected">;
export type AffectedFiling = Awaited<ReturnType<typeof taxFilingsApi.effects>>[number];
export type { TaxFilingCreateInput, TaxFilingKind };

export const taxFilingStatusQuery = (kind: TaxFilingKind, period: string) =>
  queryOptions({ queryKey: keys.tax.filingStatus(kind, period), queryFn: () => taxFilingsApi.status(kind, period) });

/** Other filed reports that change when the period is filed, or reopened if it is filed. Asked anew for every dialog. */
export const taxFilingEffectsQuery = (kind: TaxFilingKind, period: string, euIn021: boolean) =>
  queryOptions({ queryKey: keys.tax.filingEffects(kind, period, euIn021), queryFn: () => taxFilingsApi.effects(kind, period, euIn021), staleTime: 0, gcTime: 0, retry: false });

/** What to tell the user: also runs when the dialog is closed (or another call started) before the answer arrives. */
type FilingCallbacks = { onSuccess?: (result: TaxFilingResult) => void; onError?: (err: Error) => void };

export function useCreateTaxFiling(on: FilingCallbacks = {}) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (json: TaxFilingCreateInput) => taxFilingsApi.create(json),
    onSuccess: async (result) => {
      await invalidate("taxFilings");
      on.onSuccess?.(result);
    },
    // 409: the figures have changed since they were shown, or the period has been filed elsewhere
    onError: (err) => {
      if (isConflict(err)) void invalidate("taxFilings");
      on.onError?.(err);
    },
  });
}

export function useReopenTaxFiling(on: FilingCallbacks = {}) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) => taxFilingsApi.reopen(id, reason),
    onSuccess: async (result) => {
      await invalidate("taxFilings");
      on.onSuccess?.(result);
    },
    onError: (err) => {
      if (isConflict(err)) void invalidate("taxFilings"); // reopened elsewhere
      on.onError?.(err);
    },
  });
}

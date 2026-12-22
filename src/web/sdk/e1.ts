import { queryOptions } from "@tanstack/react-query";
import { e1, parseResponse } from "./client";
import { keys } from "./keys";

/** Einkommensteuererklärung (E 1) of a calendar year with the Beilage E 1a. The answers are saved with useUpdateTaxYear. */
export const e1Api = {
  get: (year: number) => parseResponse(e1[":year"].e1.$get({ param: { year: String(year) } })),
  /** Whether the FinanzOnline upload file can be created (errors in German). */
  finanzOnlineCheck: (year: number) => parseResponse(e1[":year"].e1.finanzonline.$get({ param: { year: String(year) } })),
};

export type E1View = Awaited<ReturnType<typeof e1Api.get>>;

/** Refetched on mount: address and tax number come from the settings, which don't invalidate the tax views. */
export const e1Query = (year: number) => queryOptions({ queryKey: keys.tax.e1(year), queryFn: () => e1Api.get(year), refetchOnMount: "always" });

/** Never from the cache: tax number and address come from the settings, which don't invalidate the tax views. */
export const e1FinanzOnlineQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.e1FinanzOnline(year), queryFn: () => e1Api.finanzOnlineCheck(year), staleTime: 0 });

export const e1XmlUrl = (year: number) => `/api/tax-years/${year}/e1.xml`;

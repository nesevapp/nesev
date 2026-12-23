import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { parseResponse, taxYears } from "./client";
import { keys } from "./keys";

/** Beilage E 1a: header and Kennzahlen in form order, sources, checks. */
export const e1aApi = {
  get: (year: number) => parseResponse(taxYears[":year"].e1a.$get({ param: { year: String(year) } })),
};

export type E1a = Awaited<ReturnType<typeof e1aApi.get>>;

/** Refetched on mount: the address comes from the settings, which don't invalidate the tax views. */
export const e1aQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.e1a(year), queryFn: () => e1aApi.get(year), placeholderData: keepPreviousData, refetchOnMount: "always" });

export const e1aCsvUrl = (year: number) => `/api/tax-years/${year}/e1a.csv`;

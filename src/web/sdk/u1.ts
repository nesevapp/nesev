import { queryOptions } from "@tanstack/react-query";
import { parseResponse, u1 } from "./client";
import { keys } from "./keys";

/** Umsatzsteuererklärung (U 1) of a calendar year, with the comparison to the filed UVAs. */
export const u1Api = {
  get: (year: number) => parseResponse(u1[":year"].u1.$get({ param: { year: String(year) } })),
  /** Whether the FinanzOnline upload file can be created (errors in German). */
  finanzOnlineCheck: (year: number) => parseResponse(u1[":year"].u1.finanzonline.$get({ param: { year: String(year) } })),
};

export type U1View = Awaited<ReturnType<typeof u1Api.get>>;

/** Refetched on mount: the UVA rhythm comes from the settings, which don't invalidate the tax views. */
export const u1Query = (year: number) => queryOptions({ queryKey: keys.tax.u1(year), queryFn: () => u1Api.get(year), refetchOnMount: "always" });

/** Never from the cache: tax number and address come from the settings, which don't invalidate the tax views. */
export const u1FinanzOnlineQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.u1FinanzOnline(year), queryFn: () => u1Api.finanzOnlineCheck(year), staleTime: 0 });

/** Download URLs (plain links, the browser handles the attachment). */
export const u1Urls = {
  csv: (year: number) => `/api/tax-years/${year}/u1.csv`,
  xml: (year: number) => `/api/tax-years/${year}/u1.xml`,
};

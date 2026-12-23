import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { parseResponse, taxYears } from "./client";
import { keys } from "./keys";

/** „Bereit für den Jahresabschluss?“ */
export const yearChecklistApi = {
  get: (year: number) => parseResponse(taxYears[":year"].checklist.$get({ param: { year: String(year) } })),
};

export type YearChecklist = Awaited<ReturnType<typeof yearChecklistApi.get>>;
export type ChecklistLink = YearChecklist["items"][number]["links"][number];

/** Refetched on mount: ignored bank bookings, settings and backups don't invalidate the tax views. */
export const yearChecklistQuery = (year: number) =>
  queryOptions({ queryKey: keys.tax.checklist(year), queryFn: () => yearChecklistApi.get(year), placeholderData: keepPreviousData, refetchOnMount: "always" });

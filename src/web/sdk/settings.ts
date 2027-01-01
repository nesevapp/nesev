import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { NumberingUpdate } from "@shared/numbering";
import type { SettingsUpdate } from "@shared/schemas/settings";
import { parseResponse, settings } from "./client";
import { keys } from "./keys";

export const settingsApi = {
  get: () => parseResponse(settings.index.$get()),
  update: (json: SettingsUpdate) => parseResponse(settings.index.$put({ json })),
  uploadLogo: (file: File) => parseResponse(settings.logo.$post({ form: { file } })),
  deleteLogo: () => parseResponse(settings.logo.$delete()),
  numbering: (year: number) => parseResponse(settings.numbering.$get({ query: { year: String(year) } })),
  updateNumbering: (json: NumberingUpdate) => parseResponse(settings.numbering.$put({ json })),
};

export type Settings = Awaited<ReturnType<typeof settingsApi.get>>;
export type SettingsInput = SettingsUpdate;
export type NumberingOverview = Awaited<ReturnType<typeof settingsApi.numbering>>;
export type NumberingEntry = NumberingOverview["types"][number];
export type NumberingInput = NumberingUpdate;

// Other features use settingsQuery too (e.g. for default texts / payment terms).
export const settingsQuery = queryOptions({
  queryKey: keys.settings.all,
  queryFn: settingsApi.get,
});

function useSetSettings() {
  const qc = useQueryClient();
  return (data: Settings) => qc.setQueryData(settingsQuery.queryKey, data);
}

export function useUpdateSettings() {
  const onSuccess = useSetSettings();
  return useMutation({ mutationFn: settingsApi.update, onSuccess });
}

export function useUploadLogo() {
  const onSuccess = useSetSettings();
  return useMutation({ mutationFn: settingsApi.uploadLogo, onSuccess });
}

export function useDeleteLogo() {
  const onSuccess = useSetSettings();
  return useMutation({ mutationFn: settingsApi.deleteLogo, onSuccess });
}

/** Nummernkreise of `year`: pattern, next number and preview per numbered type (refetched on mount: finalizing moves it). */
export const numberingQuery = (year: number) => queryOptions({ queryKey: keys.settings.numbering(year), queryFn: () => settingsApi.numbering(year) });

export function useUpdateNumbering() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: settingsApi.updateNumbering,
    onSuccess: (data) => qc.setQueryData(keys.settings.numbering(data.year), data),
  });
}

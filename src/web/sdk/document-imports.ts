import { queryOptions, useMutation } from "@tanstack/react-query";
import type { ImportCommitInput } from "@shared/schemas/document-import";
import { documentImports, idParam, parseResponse } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";

// Import of earlier invoices from PDF: staged files, explicit analysis, review + import, undo.

export const documentImportsApi = {
  list: (status: "open" | "all" = "open") => parseResponse(documentImports.index.$get({ query: { status } })),
  get: (id: number) => parseResponse(documentImports[":id"].$get({ param: idParam(id) })),
  numbering: () => parseResponse(documentImports.numbering.$get()),
  creditTargets: () => parseResponse(documentImports["credit-targets"].$get()),
  /** Staged only, never analysed. */
  upload: (files: File[]) => parseResponse(documentImports.upload.$post({ form: { files } })),
  analyze: (ids: number[]) => parseResponse(documentImports.analyze.$post({ json: { ids } })),
  cancel: (id: number) => parseResponse(documentImports[":id"].cancel.$post({ param: idParam(id) })),
  dismiss: (ids: number[]) => parseResponse(documentImports.dismiss.$post({ json: { ids } })),
  commit: (id: number, json: ImportCommitInput) => parseResponse(documentImports[":id"].import.$post({ param: idParam(id), json })),
  documentInfo: (documentId: number) => parseResponse(documentImports.documents[":id"].$get({ param: idParam(documentId) })),
  undo: (documentId: number) => parseResponse(documentImports.documents[":id"].undo.$post({ param: idParam(documentId) })),
};

export type DocumentImportListItem = Awaited<ReturnType<typeof documentImportsApi.list>>[number];
export type DocumentImportDetail = Awaited<ReturnType<typeof documentImportsApi.get>>;
export type DocumentImportClientMatch = DocumentImportDetail["clientMatches"][number];
export type DocumentImportCreditTarget = Awaited<ReturnType<typeof documentImportsApi.creditTargets>>[number];
export type DocumentImportNumbering = Awaited<ReturnType<typeof documentImportsApi.numbering>>;
export type DocumentImportUploadResult = Awaited<ReturnType<typeof documentImportsApi.upload>>;
export type DocumentImportCommitInput = ImportCommitInput;

/** The staged PDF (inline, for the preview). */
/** Staged PDF for the preview iframe: no thumbnail pane, page fitted to the width (Chrome/Firefox viewer hints). */
export const documentImportFileUrl = (id: number) => `/api/document-imports/${id}/file#navpanes=0&view=FitH`;

const POLL_MS = 1500;
const active = (s: string | undefined) => s === "queued" || s === "running";

/** Polls while an analysis is queued or running. */
export const documentImportsQuery = (status: "open" | "all" = "open") =>
  queryOptions({
    queryKey: keys.documentImports.list(status),
    queryFn: () => documentImportsApi.list(status),
    refetchInterval: (q) => (q.state.data?.some((i) => active(i.status)) ? POLL_MS : false),
  });

export const documentImportQuery = (id: number) =>
  queryOptions({
    queryKey: keys.documentImports.detail(id),
    queryFn: () => documentImportsApi.get(id),
    refetchInterval: (q) => (active(q.state.data?.status) ? POLL_MS : false),
  });

export const documentImportNumberingQuery = queryOptions({
  queryKey: keys.documentImports.numbering,
  queryFn: () => documentImportsApi.numbering(),
});

/** Finalized invoices (own and imported) a storno can be imported for. */
export const documentImportCreditTargetsQuery = queryOptions({
  queryKey: keys.documentImports.creditTargets,
  queryFn: () => documentImportsApi.creditTargets(),
});

export const documentImportInfoQuery = (documentId: number) =>
  queryOptions({ queryKey: keys.documentImports.document(documentId), queryFn: () => documentImportsApi.documentInfo(documentId) });

export function useUploadDocumentImports() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (files: File[]) => documentImportsApi.upload(files), onSuccess: () => void invalidate("documentImports") });
}

export function useAnalyzeDocumentImports() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (ids: number[]) => documentImportsApi.analyze(ids), onSuccess: () => void invalidate("documentImports") });
}

export function useCancelDocumentImport() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (id: number) => documentImportsApi.cancel(id), onSuccess: () => void invalidate("documentImports") });
}

export function useDismissDocumentImports() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (ids: number[]) => documentImportsApi.dismiss(ids), onSuccess: () => void invalidate("documentImports") });
}

export function useCommitDocumentImport() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, json }: { id: number; json: ImportCommitInput }) => documentImportsApi.commit(id, json),
    onSuccess: () => void invalidate("documentImportCommit"),
  });
}

export function useUndoDocumentImport() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (documentId: number) => documentImportsApi.undo(documentId), onSuccess: () => void invalidate("documentImportCommit") });
}

import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { MailInboxConfigInput, MailInboxStatus, MailInboxTestInput } from "@shared/mail-inbox";
import { idParam, mailInbox, mails, parseResponse } from "./client";
import { useInvalidate } from "./invalidate";
import { keys } from "./keys";

// Receipts by mail: the IMAP account, the review list and stored mail copies.

export const mailInboxApi = {
  status: () => parseResponse(mailInbox.index.$get()),
  /** Logs in and lists the folders; stores nothing. */
  test: (json: MailInboxTestInput) => parseResponse(mailInbox.test.$post({ json })),
  save: (json: MailInboxConfigInput) => parseResponse(mailInbox.index.$put({ json })),
  setEnabled: (enabled: boolean) => parseResponse(mailInbox.enabled.$post({ json: { enabled } })),
  fetch: () => parseResponse(mailInbox.fetch.$post()),
  remove: () => parseResponse(mailInbox.index.$delete()),
  reviewsDone: (ids: number[]) => parseResponse(mailInbox.reviews.done.$post({ json: { ids } })),
  reviewsRetry: (ids: number[]) => parseResponse(mailInbox.reviews.retry.$post({ json: { ids } })),
  reviewToExpense: (id: number) => parseResponse(mailInbox.reviews[":id"].expense.$post({ param: idParam(id) })),
};

export const mailsApi = {
  get: (id: number) => parseResponse(mails[":id"].$get({ param: idParam(id) })),
  acceptAsInvoice: (id: number) => parseResponse(mails[":id"]["invoice-ok"].$post({ param: idParam(id) })),
};

export type { MailFetchResult, MailInboxError, MailInboxStatus, MailRef, MailReview, MailView } from "@shared/mail-inbox";

/** The HTML version, for an <iframe sandbox="">. */
export const mailHtmlUrl = (id: number) => `/api/mails/${id}/html`;
export const mailEmlUrl = (id: number) => `/api/mails/${id}/eml`;

/** Polled: nesev fetches on its own, and faster while a fetch is running. */
export const mailInboxStatusQuery = queryOptions({
  queryKey: keys.mailInbox.status,
  queryFn: () => mailInboxApi.status(),
  refetchInterval: (query) => (query.state.data?.running ? 1500 : 30_000),
});

export const mailQuery = (id: number) => queryOptions({ queryKey: keys.mail(id), queryFn: () => mailsApi.get(id), staleTime: Infinity });

export function useTestMailInbox() {
  // the variables hold the password: not kept after the component is gone
  return useMutation({ mutationFn: (json: MailInboxTestInput) => mailInboxApi.test(json), gcTime: 0 });
}

function useOnStatus() {
  const qc = useQueryClient();
  const invalidate = useInvalidate();
  return (status: MailInboxStatus) => {
    qc.setQueryData(keys.mailInbox.status, status);
    void invalidate("mailInbox");
  };
}

export function useSaveMailInbox() {
  const onStatus = useOnStatus();
  return useMutation({ mutationFn: (json: MailInboxConfigInput) => mailInboxApi.save(json), onSuccess: onStatus, gcTime: 0 });
}

export function useSetMailInboxEnabled() {
  const onStatus = useOnStatus();
  return useMutation({ mutationFn: (enabled: boolean) => mailInboxApi.setEnabled(enabled), onSuccess: onStatus });
}

export function useRemoveMailInbox() {
  const onStatus = useOnStatus();
  return useMutation({ mutationFn: () => mailInboxApi.remove(), onSuccess: onStatus });
}

export function useFetchMails() {
  const onStatus = useOnStatus();
  return useMutation({ mutationFn: () => mailInboxApi.fetch(), onSuccess: ({ status }) => onStatus(status) });
}

export function useMailReviewsDone() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (ids: number[]) => mailInboxApi.reviewsDone(ids), onSuccess: () => void invalidate("mailInbox") });
}

export function useMailReviewsRetry() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (ids: number[]) => mailInboxApi.reviewsRetry(ids), onSuccess: () => void invalidate("mailInbox") });
}

/** "Mail reicht als Beleg" */
export function useAcceptMailAsInvoice() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (ids: number[]) => Promise.all(ids.map((id) => mailsApi.acceptAsInvoice(id))), onSuccess: () => void invalidate("mailAccepted") });
}

export function useMailReviewToExpense() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (id: number) => mailInboxApi.reviewToExpense(id), onSuccess: () => void invalidate("mailReviewExpense") });
}

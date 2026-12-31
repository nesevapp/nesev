import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, inboxStatusQuery, mailInboxStatusQuery, useFetchMails, useInvalidate, useScanInbox } from "@/sdk";
import { type CheckOutcome, checkToast } from "./inbox-texts";

/** "Jetzt prüfen": the folder and the mails at once (whatever is set up), with one message at the end. */
export function useInboxCheck() {
  const qc = useQueryClient();
  const { data: folder } = useQuery(inboxStatusQuery);
  const { data: mail } = useQuery(mailInboxStatusQuery);
  const scan = useScanInbox();
  const fetchMails = useFetchMails();
  const hasFolder = !!folder?.path;
  const hasMail = !!mail?.config?.enabled;

  const checkFolder = async (): Promise<CheckOutcome["folder"]> => {
    try {
      return (await scan.mutateAsync()).result;
    } catch (err) {
      return { imported: 0, pending: 0, error: apiErrorMessage(err) };
    }
  };

  const checkMail = async (): Promise<CheckOutcome["mail"]> => {
    try {
      const { result } = await fetchMails.mutateAsync();
      return { added: result.added, reviews: result.reviews, error: result.error?.message ?? null, skipped: !result.ran };
    } catch (err) {
      // a long fetch can outlive the request
      const status = await qc.fetchQuery({ ...mailInboxStatusQuery, staleTime: 0 }).catch(() => null);
      return { added: 0, reviews: 0, error: status?.running ? null : apiErrorMessage(err), running: status?.running };
    }
  };

  const check = async () => {
    const [folderResult, mailResult] = await Promise.all([hasFolder ? checkFolder() : undefined, hasMail ? checkMail() : undefined]);
    const { kind, text, description } = checkToast({ folder: folderResult, mail: mailResult });
    toast[kind](text, { description });
  };

  return {
    check,
    checking: scan.isPending || fetchMails.isPending,
    available: hasFolder || hasMail,
    label: hasMail && !hasFolder ? "Jetzt abrufen" : "Jetzt prüfen",
    title: hasMail && hasFolder ? "Ordner prüfen und Mails abrufen" : undefined,
  };
}

/** Mails are also fetched in the background (schedule, "Erneut abrufen"): reloads the items when such a fetch has ended. */
export function useRefreshAfterFetch() {
  const { data: mail } = useQuery(mailInboxStatusQuery);
  const invalidate = useInvalidate();
  const seen = useRef<string | null>(null);
  const running = !!mail?.running;
  const state = mail ? `${running} ${mail.lastSuccessAt}` : null;
  useEffect(() => {
    if (state === null || state === seen.current) return;
    const first = seen.current === null;
    seen.current = state;
    if (!first && !running) void invalidate("receiptInbox");
  });
}

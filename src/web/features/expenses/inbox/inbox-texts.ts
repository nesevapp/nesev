// Texts of the Belege-Eingang: counts and the result of "Jetzt prüfen".

const receipts = (n: number) => (n === 1 ? "1 Beleg" : `${n} Belege`);
const mailsToCheck = (n: number) => (n === 1 ? "1 Mail zu prüfen" : `${n} Mails zu prüfen`);

/** Tooltip of the count badge: "2 Belege im Eingang, 1 Mail zu prüfen", "" when there is nothing. */
export function inboxCountTitle({ items, reviews }: { items: number; reviews: number }): string {
  return [items > 0 && `${receipts(items)} im Belege-Eingang`, reviews > 0 && mailsToCheck(reviews)].filter(Boolean).join(", ");
}

/** What a check found. A source that isn't set up is left out. */
export interface CheckOutcome {
  folder?: { imported: number; pending: number; error: string | null };
  mail?: {
    added: number;
    reviews: number;
    error: string | null;
    /** the answer didn't come in time, but the server is still fetching */
    running?: boolean;
    /** nothing was tried (paused meanwhile) */
    skipped?: boolean;
  };
}

export interface CheckToast {
  kind: "success" | "warning" | "error" | "info";
  text: string;
  description?: string;
}

/** One message for folder and mails together. */
export function checkToast({ folder, mail }: CheckOutcome): CheckToast {
  const both = !!folder && !!mail;
  const added = (folder?.imported ?? 0) + (mail?.added ?? 0);
  const news = [
    added > 0 && (added === 1 ? "1 neuer Beleg" : `${added} neue Belege`),
    !!mail?.reviews && mailsToCheck(mail.reviews),
  ].filter((t) => typeof t === "string");
  const errors = [
    folder?.error && (both ? `Ordner: ${folder.error}` : folder.error),
    mail?.error && (both ? `Mails: ${mail.error}` : mail.error),
  ].filter((t) => !!t);
  const notes = [
    !!folder?.pending && "Dateien werden noch geschrieben – gleich nochmal prüfen.",
    mail?.running && "Der Mail-Abruf läuft noch, neue Belege erscheinen von selbst.",
    mail?.skipped && "Mails wurden nicht abgerufen, der Abruf ist pausiert.",
  ].filter((t) => typeof t === "string");
  const lines = (parts: string[]) => parts.join(" · ") || undefined;

  if (news.length) {
    return { kind: errors.length ? "warning" : "success", text: news.join(", "), description: lines([...errors, ...notes] as string[]) };
  }
  const [first, ...rest] = [...errors, ...notes] as string[];
  if (first) return { kind: errors.length ? "error" : "info", text: first, description: lines(rest) };
  return { kind: "info", text: "Keine neuen Belege" };
}

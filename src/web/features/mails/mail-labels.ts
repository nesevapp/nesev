import type { MailRef } from "@/sdk";

// Labels for stored mails. Sender, subject and date come from strangers and may be missing.

/** "Muster GmbH <rechnung@example.com>" → "Muster GmbH"; without a name the address; "" if unknown. */
export function senderName(sender: string): string {
  const [, name, address] = /^(.*?)\s*<([^<>]*)>\s*$/s.exec(sender) ?? [];
  if (address === undefined) return sender.trim();
  return name!.trim().replace(/^"(.*)"$/s, "$1").trim() || address.trim();
}

export const senderLabel = (sender: string) => senderName(sender) || "Unbekannter Absender";
export const subjectLabel = (subject: string) => subject.trim() || "Ohne Betreff";

/** Where an inbox item came from. A file from the folder can turn up in a mail too. */
export function originLabel(item: { sourcePath: string; mails: Pick<MailRef, "sender">[] }): string {
  const mail = item.mails[0];
  if (!mail) return item.sourcePath ? "aus Ordner" : "hochgeladen";
  const name = senderName(mail.sender);
  const byMail = name ? `per Mail von ${name}` : "per Mail";
  return item.sourcePath ? `aus Ordner, auch ${byMail}` : byMail;
}

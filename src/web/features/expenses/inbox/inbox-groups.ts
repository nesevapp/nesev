import type { MailRef } from "@/sdk";

// Items that came with the same mail are often about one payment (invoice + payment receipt). They are only shown
// together: what to do with them is up to the user.

interface WithMails {
  id: number;
  mails: Pick<MailRef, "id">[];
}

export interface InboxGroup<T> {
  /** set if the group has more than one item: the mail all of them came with */
  mailId: number | null;
  items: T[];
}

/**
 * Each item once, in list order; items of one mail move up to the first of them. A file that came with several mails
 * joins the mail with the most items (e.g. the same terms attached to every invoice don't tie all invoices together).
 */
export function groupByMail<T extends WithMails>(items: T[]): InboxGroup<T>[] {
  const mailOf = new Map<number, number>();
  for (;;) {
    const open = new Map<number, T[]>();
    for (const item of items) {
      if (mailOf.has(item.id)) continue;
      for (const mail of item.mails) open.set(mail.id, [...(open.get(mail.id) ?? []), item]);
    }
    let best: [number, T[]] | null = null;
    for (const entry of open) if (entry[1].length > (best?.[1].length ?? 1)) best = entry;
    if (!best) break;
    for (const item of best[1]) mailOf.set(item.id, best[0]);
  }

  const groups: InboxGroup<T>[] = [];
  const byMail = new Map<number, InboxGroup<T>>();
  for (const item of items) {
    const mailId = mailOf.get(item.id) ?? null;
    const known = mailId === null ? undefined : byMail.get(mailId);
    if (known) {
      known.items.push(item);
      continue;
    }
    const group = { mailId, items: [item] };
    groups.push(group);
    if (mailId !== null) byMail.set(mailId, group);
  }
  return groups;
}

export const groupHint = (count: number) => `${count} Belege aus einer Mail, evtl. dieselbe Zahlung`;

/** Shown at the convert buttons when the chosen items include several of one mail, else null. */
export function convertHint(chosen: WithMails[]): string | null {
  const perMail = new Map<number, number>();
  for (const item of chosen) for (const mail of item.mails) perMail.set(mail.id, (perMail.get(mail.id) ?? 0) + 1);
  const most = Math.max(0, ...perMail.values());
  if (most < 2) return null;
  const which = most === chosen.length ? groupHint(most) : "Mehrere der ausgewählten Belege sind aus derselben Mail, evtl. dieselbe Zahlung";
  return `${which}. Jeder Beleg wird eine eigene Ausgabe.`;
}

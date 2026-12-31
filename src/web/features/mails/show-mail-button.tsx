import { useState } from "react";
import { ChevronDown, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatTimestamp } from "@/features/expenses/inbox/inbox-files";
import type { MailRef } from "@/sdk";
import { MailDialog } from "./mail-dialog";
import { senderLabel, subjectLabel } from "./mail-labels";

/** "Mail anzeigen": opens the mail, or a menu if the same file came with several mails. Nothing without a mail. */
export function ShowMailButton({
  mails,
  variant = "outline",
  size = "sm",
  className,
}: {
  mails: MailRef[];
  variant?: "outline" | "ghost";
  size?: "sm" | "xs";
  className?: string;
}) {
  const [shown, setShown] = useState<{ id: number; open: boolean } | null>(null);
  const first = mails[0];
  if (!first) return null;
  const show = (id: number) => setShown({ id, open: true });

  return (
    <>
      {mails.length === 1 ? (
        <Button type="button" variant={variant} size={size} className={className} onClick={() => show(first.id)}>
          <Mail />
          Mail anzeigen
        </Button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant={variant} size={size} className={className}>
              <Mail />
              {mails.length} Mails anzeigen
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 max-w-96">
            {mails.map((m) => (
              <DropdownMenuItem key={m.id} onSelect={() => show(m.id)}>
                <div className="min-w-0">
                  <div className="truncate">{subjectLabel(m.subject)}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {senderLabel(m.sender)}
                    {m.sentAt && ` · ${formatTimestamp(m.sentAt)}`}
                  </div>
                </div>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {shown && <MailDialog mailId={shown.id} open={shown.open} onOpenChange={(open) => setShown({ ...shown, open })} />}
    </>
  );
}

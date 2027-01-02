import { FileText, Image, Mail } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { originLabel } from "@/features/mails/mail-labels";
import { cn } from "@/lib/utils";
import type { InboxItem } from "@/sdk";
import { formatBytes, formatTimestamp } from "./inbox-files";
import { groupHint, type InboxGroup } from "./inbox-groups";

export const isPdf = (path: string) => path.toLowerCase().endsWith(".pdf");

interface ListProps {
  selected: Set<number>;
  onSelect: (id: number, selected: boolean) => void;
  activeId: number | null;
  onActivate: (id: number) => void;
}

/** The waiting receipts; several of one mail stand together under a hint. */
export function InboxList({ groups, ...list }: ListProps & { groups: InboxGroup<InboxItem>[] }) {
  return (
    <ul className="divide-y overflow-hidden rounded-lg border">
      {groups.map((group) =>
        group.items.length === 1 ? (
          <ItemRow key={group.items[0]!.id} item={group.items[0]!} {...list} />
        ) : (
          <li key={`mail-${group.mailId}`}>
            <p id={`inbox-mail-${group.mailId}`} className="flex items-center gap-1.5 bg-warning-muted px-3 py-1.5 text-xs text-warning">
              <Mail className="size-3.5 shrink-0" />
              {groupHint(group.items.length)}
            </p>
            <ul aria-labelledby={`inbox-mail-${group.mailId}`} className="border-l-2 border-warning-border">
              {group.items.map((item) => (
                <ItemRow key={item.id} item={item} {...list} />
              ))}
            </ul>
          </li>
        ),
      )}
    </ul>
  );
}

function ItemRow({ item, selected, onSelect, activeId, onActivate }: ListProps & { item: InboxItem }) {
  const origin = originLabel(item);
  return (
    <li
      className={cn(
        "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors hover:bg-muted/40",
        item.id === activeId && "bg-muted/60",
      )}
      onClick={() => onActivate(item.id)}
    >
      <Checkbox
        aria-label={`${item.fileName} auswählen`}
        checked={selected.has(item.id)}
        onClick={(e) => e.stopPropagation()}
        onCheckedChange={(v) => onSelect(item.id, v === true)}
      />
      {item.storedPath && isPdf(item.storedPath) ? (
        <FileText className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <Image className="size-4 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium" title={item.fileName}>
          {item.fileName}
        </div>
        <div className="text-xs text-muted-foreground">
          <span className="line-clamp-2 break-words" title={origin}>
            {formatTimestamp(item.createdAt)} · {formatBytes(item.sizeBytes)} · {origin}
          </span>
        </div>
      </div>
    </li>
  );
}

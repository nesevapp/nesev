import { useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { filterFolders, type MailFolder } from "./mail-inbox-form";

/** cmdk trims values, folder names may start or end with a space */
const itemValue = (path: string) => `[${path}]`;

/** Searchable list of the folders the server returned. Long nested names wrap instead of being cut off. */
export function MailFolderPicker({
  id,
  labelId,
  value,
  folders,
  onChange,
  disabled,
  "aria-describedby": describedBy,
}: {
  id: string;
  labelId: string;
  value: string;
  folders: MailFolder[];
  onChange: (path: string) => void;
  disabled?: boolean;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          // the chosen folder too, not only the label
          aria-labelledby={`${labelId} ${id}`}
          aria-describedby={describedBy}
          disabled={disabled}
          className="h-auto min-h-9 w-full min-w-0 justify-between px-3 py-1.5 text-left font-normal whitespace-normal"
        >
          <span className={cn("min-w-0 wrap-anywhere", !value && "text-muted-foreground")}>{value || "Ordner auswählen…"}</span>
          <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) p-0">
        <Command label="Ordner suchen" shouldFilter={false} defaultValue={value ? itemValue(value) : undefined}>
          <CommandInput value={search} onValueChange={setSearch} placeholder="Ordner suchen…" />
          <CommandList>
            <CommandEmpty>Kein Ordner gefunden.</CommandEmpty>
            {filterFolders(folders, search).map((f) => (
              <CommandItem
                key={f.path}
                value={itemValue(f.path)}
                onSelect={() => {
                  onChange(f.path);
                  setOpen(false);
                }}
              >
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {f.path}
                  {f.inbox && <span className="text-muted-foreground"> · Posteingang</span>}
                </span>
                <Check className={cn("size-4", value !== f.path && "invisible")} />
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown } from "lucide-react";
import { formatDate } from "@shared/dates";
import { formatCents } from "@shared/money";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { documentsQuery } from "@/sdk";

const MAX_SHOWN = 50;

export interface PickedInvoice {
  id: number;
  number: string;
  netCents: number;
}

/**
 * Finalized invoice an asset was sold with (search by number, client, title). Without EU / third-country invoices: the
 * server refuses them, a sale of goods abroad isn't modelled.
 */
export function InvoicePicker({ value, onChange, id }: { value: PickedInvoice | null; onChange: (invoice: PickedInvoice) => void; id?: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const { data, isPending } = useQuery({ ...documentsQuery({ type: "invoice", q: q.trim() || undefined }), enabled: open });
  const invoices = (data ?? []).filter((d) => d.status !== "draft" && d.number && d.taxMode !== "EU_REVERSE_CHARGE" && d.taxMode !== "THIRD_COUNTRY");
  return (
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQ("");
      }}
    >
      <PopoverTrigger asChild>
        <Button id={id} type="button" variant="outline" role="combobox" aria-expanded={open} className="w-full justify-between px-3 font-normal">
          {value ? (
            <span className="tabular">
              {value.number} <span className="text-muted-foreground">· {formatCents(value.netCents)} netto</span>
            </span>
          ) : (
            <span className="text-muted-foreground">Rechnung auswählen…</span>
          )}
          <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) p-0">
        <Command shouldFilter={false}>
          <CommandInput value={q} onValueChange={setQ} placeholder="Nummer, Kunde, Titel…" />
          <CommandList>
            <CommandEmpty>{isPending ? "Lädt…" : "Keine fertiggestellte Inlandsrechnung gefunden."}</CommandEmpty>
            {invoices.slice(0, MAX_SHOWN).map((d) => (
              <CommandItem
                key={d.id}
                value={String(d.id)}
                onSelect={() => {
                  onChange({ id: d.id, number: d.number!, netCents: d.netCents });
                  setOpen(false);
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">
                    <span className="tabular">{d.number}</span> · {d.clientName}
                  </div>
                  <div className="text-xs text-muted-foreground tabular">
                    {formatDate(d.issueDate)} · {formatCents(d.netCents)} netto
                  </div>
                </div>
                <Check className={cn("size-4", value?.id !== d.id && "invisible")} />
              </CommandItem>
            ))}
          </CommandList>
          {invoices.length > MAX_SHOWN && (
            <p className="border-t px-3 py-2 text-xs text-muted-foreground">
              {MAX_SHOWN} von {invoices.length} Rechnungen. Für die übrigen nach Nummer, Kunde oder Titel suchen.
            </p>
          )}
        </Command>
      </PopoverContent>
    </Popover>
  );
}

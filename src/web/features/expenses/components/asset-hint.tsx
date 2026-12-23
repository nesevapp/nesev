import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { HardDrive, Plus, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { formatAssetNumber } from "@shared/assets";
import { deductedTwice, deductedTwiceText, type VatTreatment } from "@shared/expenses";
import { formatCents } from "@shared/money";
import type { AssetFormValues } from "@shared/schemas/asset";
import { Button } from "@/components/ui/button";
import { AssetFormDialog } from "@/features/assets/components/asset-form-dialog";
import { apiErrorMessage, assetLinksQuery, assetPrefillQuery } from "@/sdk";

/**
 * Warns while the lines are edited, before saving: the expense has an asset, but its cost is (partly) expensed at once
 * too. Only a warning, the user may delete the asset next.
 */
export function DeductedTwiceHint({
  expenseId,
  lines,
  treatment,
  smallBusiness,
}: {
  expenseId: number;
  lines: readonly { category?: string; netCents?: number; taxCents?: number; deductibleBp?: number; businessShareBp?: number }[];
  treatment: VatTreatment;
  smallBusiness: boolean;
}) {
  const { data } = useQuery(assetLinksQuery);
  const linked = (data ?? []).filter((a) => a.expenseId === expenseId);
  const amounts = lines.map((l) => ({ category: l.category, netCents: l.netCents || 0, taxCents: l.taxCents || 0, deductibleBp: l.deductibleBp ?? 10000, businessShareBp: l.businessShareBp ?? 10000 }));
  const kind = deductedTwice(amounts, treatment, smallBusiness, linked);
  if (!kind) return null;
  return (
    <div role="alert" className="mt-4 flex items-start gap-2 rounded-md border border-warning-border bg-warning-muted px-3 py-2.5 text-sm text-warning">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
      <div>
        <p>{deductedTwiceText(kind, linked.map((a) => `${formatAssetNumber(a.number)} ${a.name}`))}</p>
        <p className="mt-1 flex flex-wrap gap-x-3">
          {linked.map((a) => (
            <Link key={a.id} to="/assets/$id" params={{ id: a.id }} className="font-medium underline underline-offset-2">
              {formatAssetNumber(a.number)} öffnen
            </Link>
          ))}
        </p>
      </div>
    </div>
  );
}

/**
 * Shown in the expense editor when a line has category "anlagen": such lines are capitalized (AfA via the
 * Anlagenverzeichnis), so the asset has to be created there. Links to assets already created from this expense.
 */
export function AssetHint({ expenseId, number, dirty }: { expenseId: number | null; number: string | null; dirty: boolean }) {
  const qc = useQueryClient();
  const links = useQuery(assetLinksQuery);
  const linked = (links.data ?? []).filter((a) => a.expenseId === expenseId);
  const [defaults, setDefaults] = useState<Partial<AssetFormValues> | null>(null);
  const [loading, setLoading] = useState(false);
  const canCreate = expenseId != null && !dirty;

  const openCreate = async () => {
    if (expenseId == null) return;
    setLoading(true);
    try {
      const p = await qc.fetchQuery(assetPrefillQuery(expenseId));
      setDefaults({ name: p.name, expenseId, acquisitionDate: p.acquisitionDate, inServiceDate: p.inServiceDate, costCents: p.costCents, businessShareBp: p.businessShareBp });
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-info-border bg-info-muted px-3 py-2.5 text-sm">
      <div className="flex items-start gap-2">
        <HardDrive className="mt-0.5 size-4 shrink-0 text-info" />
        <div>
          <p>Anlagegüter werden nicht als Ausgabe erfasst, sondern über die Nutzungsdauer abgeschrieben (AfA).</p>
          {linked.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {canCreate ? "Noch keine Anlage im Anlagenverzeichnis — sonst fehlt die AfA in der EAR." : "Zuerst speichern, dann im Anlagenverzeichnis anlegen."}
            </p>
          ) : (
            <p className="flex flex-wrap gap-x-3 text-xs">
              {linked.map((a) => (
                <Link key={a.id} to="/assets/$id" params={{ id: a.id }} className="font-medium text-info hover:underline">
                  Anlage {formatAssetNumber(a.number)} öffnen ({a.name}, {formatCents(a.costCents)})
                </Link>
              ))}
            </p>
          )}
        </div>
      </div>
      <Button type="button" variant={linked.length ? "ghost" : "outline"} size="sm" className="bg-background" disabled={!canCreate || loading} onClick={() => void openCreate()}>
        <Plus />
        {linked.length ? "Weitere Anlage" : "Im Anlagenverzeichnis anlegen"}
      </Button>
      <AssetFormDialog
        open={defaults != null}
        onOpenChange={(open) => !open && setDefaults(null)}
        defaults={defaults ?? undefined}
        source={number ? `Aus Ausgabe ${number}` : "Aus Ausgabe"}
      />
    </div>
  );
}

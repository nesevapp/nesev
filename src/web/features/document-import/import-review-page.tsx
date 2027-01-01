import { useState } from "react";
import { type Control, type FieldPath, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { AlertTriangle, ArrowLeft, Check, FileDown, Loader2, Rows3, ScanText, SkipForward, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { COUNTRY_OPTIONS } from "@shared/countries";
import { todayIso } from "@shared/dates";
import { compareTotals, fallbackItems, IMPORT_KIND_LABELS, type ImportFields, type ImportItem } from "@shared/document-import";
import { formatCents } from "@shared/money";
import { formatClientNumber } from "@shared/schemas/client";
import { importCommitSchema } from "@shared/schemas/document-import";
import type { z } from "@shared/schemas/zod";
import { TAX_MODE_LABELS, TAX_MODES, type TaxMode } from "@shared/tax";
import { Page } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ClientPicker } from "@/features/clients/components/ClientPicker";
import { LineItemsEditor, newItem } from "@/features/documents/components/line-items-editor";
import { cn } from "@/lib/utils";
import {
  apiErrorMessage,
  type Client,
  type DocumentImportDetail,
  documentImportCreditTargetsQuery,
  documentImportFileUrl,
  documentImportQuery,
  documentImportsQuery,
  useAnalyzeDocumentImports,
  useCancelDocumentImport,
  useCommitDocumentImport,
  useDismissDocumentImports,
} from "@/sdk";
import { ImportStatusBadge, NumberingHint, SuggestedLabel, SuggestionNote } from "./import-ui";

type Values = z.input<typeof importCommitSchema>;
type Data = z.infer<typeof importCommitSchema>;
type FormControlT = Control<Values, unknown, Data>;

const LEGAL_FORM = /\b(gmbh|ges\.?m\.?b\.?h|ag|og|kg|e\.\s?u\.|ltd|limited|inc|llc|se|s\.a\.|s\.r\.l\.|b\.v\.|plc|gbr|kft)\b/i;

const toForm = (items: ImportItem[]): Values["items"] => items.map((i) => ({ ...i, articleId: null }));

function defaultsFrom(d: DocumentImportDetail): Values {
  const f: ImportFields = d.result?.fields ?? {};
  const best = d.clientMatches[0] && d.clientMatches[0].score >= 0.75 && !d.clientMatches[0].archived ? d.clientMatches[0] : null;
  const taxMode = f.taxMode?.value ?? "AT_DOMESTIC";
  const name = f.clientName?.value ?? "";
  // the model's lines when they reproduce the totals (or there is nothing else), else one line per rate
  const items = f.items && (d.result?.itemsMatchTotals || !d.result?.fallbackItems) ? f.items.value : (d.result?.fallbackItems ?? f.items?.value);
  const issueDate = f.issueDate?.value ?? todayIso();
  const storno = f.kind?.value === "credit_note";
  const parent = storno ? d.referencedInvoice : null;
  return {
    type: storno ? "credit_note" : "invoice",
    parentId: parent?.id ?? null,
    referencedNumber: storno ? (f.referencedNumber?.value ?? "") : "",
    // standalone storno: the user says whether the cancelled invoice was paid (no default)
    externalInvoicePaid: null,
    number: f.number?.value ?? "",
    issueDate,
    dueDate: f.dueDate?.value ?? null,
    servicePeriodStart: f.servicePeriodStart?.value ?? null,
    servicePeriodEnd: f.servicePeriodEnd?.value ?? null,
    // a storno of an invoice that isn't in nesev keeps the reference in its title
    title: f.title?.value ?? (storno && !parent && f.referencedNumber ? `Storno zu Rechnung ${f.referencedNumber.value}` : ""),
    // a storno keeps its invoice's tax mode
    taxMode: parent?.taxMode ?? taxMode,
    clientId: best?.id ?? null,
    client: {
      type: f.clientUid || LEGAL_FORM.test(name) || !name ? "company" : "person",
      // a storno takes the invoice's client (the server uses the invoice's snapshot)
      name: name || parent?.clientName || "",
      contactPerson: f.clientContactPerson?.value ?? "",
      street: f.clientStreet?.value ?? "",
      zip: f.clientZip?.value ?? "",
      city: f.clientCity?.value ?? "",
      country: f.clientCountry?.value ?? "AT",
      uid: f.clientUid?.value ?? "",
      email: f.clientEmail?.value ?? "",
    },
    items: items?.length ? toForm(items) : [newItem()],
    paidAt: !storno && f.paid?.value.paid ? (f.paid.value.paidAt ?? issueDate) : null,
    confirmDifference: false,
  };
}

/** /invoices/import/$id: PDF on the left, the prefilled form on the right; import → next item. */
export function ImportReviewPage({ id }: { id: number }) {
  const { data: d, error } = useQuery(documentImportQuery(id));
  if (error) {
    return (
      <Page title="Rechnung importieren">
        <p className="text-sm text-danger">{apiErrorMessage(error)}</p>
      </Page>
    );
  }
  if (!d) return null;
  // a finished (re-)analysis brings new suggestions: a fresh form
  return <Review key={`${d.id}:${d.status === "queued" || d.status === "running" ? "busy" : d.finishedAt}`} d={d} />;
}

function useGoNext(id: number) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    const list = await qc.fetchQuery(documentImportsQuery("open"));
    const others = list.filter((i) => i.id !== id);
    const next = others.find((i) => i.id > id && i.status === "analyzed") ?? others.find((i) => i.status === "analyzed") ?? others.find((i) => i.status === "new" || i.status === "failed");
    if (next) void navigate({ to: "/invoices/import/$id", params: { id: next.id } });
    else void navigate({ to: "/invoices/import" });
  };
}

function Review({ d }: { d: DocumentImportDetail }) {
  const f: ImportFields = d.result?.fields ?? {};
  const printed = f.totals?.value ?? null;
  const goNext = useGoNext(d.id);
  const navigate = useNavigate();
  const analyze = useAnalyzeDocumentImports();
  const cancel = useCancelDocumentImport();
  const dismiss = useDismissDocumentImports();
  const commit = useCommitDocumentImport();
  const busyRun = d.status === "queued" || d.status === "running";
  const done = d.status === "imported" || d.status === "dismissed";

  const form = useForm<Values, unknown, Data>({ resolver: zodResolver(importCommitSchema), defaultValues: defaultsFrom(d) });
  const { control } = form;
  const taxMode = useWatch({ control, name: "taxMode" }) as TaxMode;
  const items = useWatch({ control, name: "items" }) ?? [];
  const clientId = useWatch({ control, name: "clientId" });
  const paidAt = useWatch({ control, name: "paidAt" });
  const number = useWatch({ control, name: "number" });
  const confirmDifference = useWatch({ control, name: "confirmDifference" });
  const type = useWatch({ control, name: "type" });
  const parentId = useWatch({ control, name: "parentId" });
  const isStorno = type === "credit_note";
  const { data: targets = [] } = useQuery({ ...documentImportCreditTargetsQuery, enabled: isStorno });
  const parent = targets.find((t) => t.id === parentId) ?? (d.referencedInvoice?.id === parentId ? d.referencedInvoice : null);
  const refNumber = useWatch({ control, name: "referencedNumber" }) || null;
  /** the cancelled invoice isn't in nesev (e.g. last year's from the old tool): a standalone credit note */
  const standalone = isStorno && !parent;
  const externalPaid = useWatch({ control, name: "externalInvoicePaid" });
  const creditLeft = parent ? parent.grossCents - parent.creditedCents : null;
  const [clientMode, setClientMode] = useState<"existing" | "new">(form.getValues("clientId") ? "existing" : "new");
  const [itemsKey, setItemsKey] = useState(0);

  const cmp = compareTotals(
    items.map((i) => ({ quantity: i.quantity ?? 0, unitPriceCents: i.unitPriceCents ?? 0, taxRateBp: i.taxRateBp ?? 0, discountBp: i.discountBp ?? 0 })),
    taxMode,
    printed,
  );
  const grossDiff = cmp.grossDiffCents != null && cmp.grossDiffCents !== 0;
  const overCredit = isStorno && creditLeft != null && cmp.computed.grossCents > creditLeft;
  const fallback = printed ? fallbackItems(printed, taxMode, number, type ?? "invoice", parent?.number ?? refNumber) : null;

  const setType = (next: "invoice" | "credit_note") => {
    form.setValue("type", next, { shouldDirty: true });
    if (next === "credit_note") {
      form.setValue("paidAt", null);
      if (!form.getValues("parentId") && d.referencedInvoice) pickParent(d.referencedInvoice);
    } else form.setValue("parentId", null);
  };

  const pickParent = (t: { id: number; number: string; taxMode: TaxMode; clientName: string } | null) => {
    form.setValue("parentId", t?.id ?? null, { shouldDirty: true });
    if (!t) {
      // standalone: the form's client and tax mode count again
      form.setValue("taxMode", f.taxMode?.value ?? "AT_DOMESTIC");
      return;
    }
    form.setValue("referencedNumber", t.number);
    form.setValue("externalInvoicePaid", null);
    form.setValue("taxMode", t.taxMode);
    if (!form.getValues("client.name")) form.setValue("client.name", t.clientName);
  };

  const setItems = (next: ImportItem[]) => {
    form.setValue("items", toForm(next), { shouldDirty: true });
    form.setValue("confirmDifference", false);
    setItemsKey((k) => k + 1);
  };

  const pickClient = (c: Client | null) => {
    form.setValue("clientId", c?.id ?? null, { shouldDirty: true });
    if (!c) return;
    // the snapshot shows the client as on the PDF: only empty fields come from the client record
    const fill = (key: "name" | "street" | "zip" | "city" | "uid" | "email" | "contactPerson", value: string) => {
      if (!form.getValues(`client.${key}`)) form.setValue(`client.${key}`, value);
    };
    fill("name", c.name);
    fill("contactPerson", c.contactPerson);
    fill("street", c.street);
    fill("zip", c.zip);
    fill("city", c.city);
    fill("uid", c.uid);
    fill("email", c.email);
    if (!f.clientCountry || f.clientCountry.confidence < 0.5) form.setValue("client.country", c.country);
    form.setValue("client.type", c.type);
  };

  const onSubmit = form.handleSubmit((values) => {
    if (values.type === "credit_note") {
      if (!values.parentId && clientMode === "existing" && !values.clientId) {
        form.setError("clientId", { message: "Bitte einen Kunden wählen oder „Neuen Kunden anlegen“" });
        return;
      }
      commit.mutate(
        { id: d.id, json: { ...values, clientId: values.parentId ? null : clientMode === "existing" ? values.clientId : null, paidAt: null } },
        {
          onSuccess: (res) => {
            toast.success(`Storno ${res.number} importiert`, {
              description: parent ? `Gutschrift zu Rechnung ${parent.number}` : refNumber ? `Eigenständige Gutschrift (Rechnung ${refNumber} ist nicht in nesev)` : undefined,
              action: { label: "Öffnen", onClick: () => void navigate({ to: "/credit-notes/$id", params: { id: res.documentId } }) },
            });
            for (const w of res.warnings) toast.warning(`${res.number}: ${w}`, { duration: 15_000 });
            void goNext();
          },
          onError: (err) => {
            const message = apiErrorMessage(err);
            if (/Nummer/.test(message)) form.setError("number", { message });
            toast.error(message);
          },
        },
      );
      return;
    }
    if (clientMode === "existing" && !values.clientId) {
      form.setError("clientId", { message: "Bitte einen Kunden wählen oder „Neuen Kunden anlegen“" });
      return;
    }
    commit.mutate(
      { id: d.id, json: { ...values, clientId: clientMode === "existing" ? values.clientId : null } },
      {
        onSuccess: (res) => {
          toast.success(`${res.number} importiert`, {
            description: res.createdClient ? "Kunde wurde neu angelegt." : undefined,
            action: { label: "Öffnen", onClick: () => void navigate({ to: "/invoices/$id", params: { id: res.documentId } }) },
          });
          for (const w of res.warnings) toast.warning(`${res.number}: ${w}`, { duration: 15_000 });
          void goNext();
        },
        onError: (err) => {
          const message = apiErrorMessage(err);
          if (/Nummer/.test(message)) form.setError("number", { message });
          toast.error(message);
        },
      },
    );
  });

  const runAnalysis = () =>
    analyze.mutate([d.id], { onError: (err) => toast.error(`Analyse nicht gestartet: ${apiErrorMessage(err)}`) });

  return (
    <Page
      className="max-w-[100rem]"
      title={
        <span className="flex flex-wrap items-center gap-3">
          <Link to="/invoices/import" className="text-muted-foreground hover:text-foreground" aria-label="Zurück zur Liste">
            <ArrowLeft className="size-5" />
          </Link>
          Rechnung importieren
          <ImportStatusBadge status={d.status} />
        </span>
      }
      description={<span className="break-all">{d.fileName}</span>}
      actions={
        !done && (
          <>
            {busyRun ? (
              <Button variant="outline" size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate(d.id)}>
                <X />
                Analyse abbrechen
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={analyze.isPending} onClick={runAnalysis}>
                {analyze.isPending ? <Loader2 className="animate-spin" /> : <ScanText />}
                {d.result ? "Erneut analysieren" : "Analysieren"}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => void goNext()}>
              <SkipForward />
              Überspringen
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive"
              disabled={dismiss.isPending}
              onClick={() =>
                dismiss.mutate([d.id], {
                  onSuccess: () => {
                    toast.success("Verworfen");
                    void goNext();
                  },
                  onError: (err) => toast.error(apiErrorMessage(err)),
                })
              }
            >
              <Trash2 />
              Verwerfen
            </Button>
          </>
        )
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          {d.storedPath ? (
            <div className="h-[calc(100dvh-10rem)] min-h-[32rem] overflow-hidden rounded-lg border bg-muted/30">
              <iframe src={documentImportFileUrl(d.id)} title={d.fileName} className="size-full bg-white" />
            </div>
          ) : (
            <p className="rounded-lg border px-4 py-6 text-sm text-muted-foreground">Die Datei liegt nicht mehr im Import.</p>
          )}
        </div>

        <div className="min-w-0">
          {done ? (
            <div className="space-y-4 text-sm">
              {d.status === "imported" && d.documentId ? (
                <p>
                  Bereits importiert als{" "}
                  <Link
                    to={f.kind?.value === "credit_note" ? "/credit-notes/$id" : "/invoices/$id"}
                    params={{ id: d.documentId }}
                    className="font-medium underline underline-offset-2"
                  >
                    {d.documentNumber ?? "Rechnung"}
                  </Link>
                  .
                </p>
              ) : (
                <p className="text-muted-foreground">Verworfen.</p>
              )}
              <NumberingHint />
            </div>
          ) : busyRun ? (
            <div className="flex items-center gap-3 rounded-lg border px-4 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {d.status === "queued" ? "Wartet auf die Analyse …" : "Wird analysiert (lokal) …"} Die Vorschläge erscheinen hier.
            </div>
          ) : (
            <Form {...form}>
              <form onSubmit={onSubmit} className="space-y-6">
                {!d.result && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-info-border bg-info-muted px-4 py-3 text-sm">
                    <span className="flex-1">Noch nicht analysiert – Felder von Hand ausfüllen oder die Analyse starten.</span>
                    <Button type="button" size="sm" variant="outline" onClick={runAnalysis} disabled={analyze.isPending}>
                      <ScanText />
                      Analysieren
                    </Button>
                  </div>
                )}
                {d.numberConflict && (
                  <div className="flex gap-2 rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    {d.numberConflict} – schon importiert? Dann diese Datei verwerfen.
                  </div>
                )}
                {(d.error || (d.result?.warnings.length ?? 0) > 0) && (
                  <div className="space-y-1 rounded-lg border border-warning-border bg-warning-muted px-4 py-3 text-sm text-warning">
                    {d.error && d.error !== "Abgebrochen" && (
                      <div className="flex gap-2">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        {d.error}
                      </div>
                    )}
                    {d.result?.warnings.map((w) => (
                      <div key={w} className="flex gap-2">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        {w}
                      </div>
                    ))}
                  </div>
                )}

                <section className="flex flex-wrap items-center gap-3">
                  <span className="text-sm font-medium">
                    <SuggestedLabel label="Art" s={f.kind} />
                  </span>
                  <div className="inline-flex rounded-md border p-0.5 text-sm">
                    {(["invoice", "credit_note"] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        className={cn("rounded px-2.5 py-1", type === k ? "bg-secondary font-medium" : "text-muted-foreground hover:text-foreground")}
                        onClick={() => setType(k)}
                      >
                        {IMPORT_KIND_LABELS[k]}
                      </button>
                    ))}
                  </div>
                  {f.kind?.note && <span className="text-xs text-muted-foreground">{f.kind.note}</span>}
                </section>

                <section className="grid gap-4 sm:grid-cols-2">
                  <TextInput control={control} name="number" label="Rechnungsnummer" s={f.number} className="tabular" />
                  <TextInput control={control} name="title" label="Betreff" s={f.title} placeholder="optional" />
                  <DateInput control={control} name="issueDate" label="Rechnungsdatum" s={f.issueDate} required />
                  <DateInput control={control} name="dueDate" label="Fällig am" s={f.dueDate} />
                  <DateInput control={control} name="servicePeriodStart" label="Leistung von" s={f.servicePeriodStart} />
                  <DateInput control={control} name="servicePeriodEnd" label="Leistung bis" s={f.servicePeriodEnd} />
                </section>

                {isStorno && (
                  <section className="space-y-3 border-t pt-5">
                    <h2 className="text-sm font-semibold">Storno zu Rechnung</h2>
                    <FormField
                      control={control}
                      name="parentId"
                      render={({ fieldState }) => (
                        <FormItem>
                          <FormLabel>
                            <SuggestedLabel label="Zu Rechnung" s={f.referencedNumber} />
                          </FormLabel>
                          <Select value={parentId ? String(parentId) : "none"} onValueChange={(v) => pickParent(targets.find((t) => t.id === Number(v)) ?? null)}>
                            <FormControl>
                              <SelectTrigger className="w-full" aria-invalid={!!fieldState.error}>
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="none">{refNumber ? `${refNumber} – nicht in nesev (eigenständige Gutschrift)` : "Keine Rechnung in nesev (eigenständige Gutschrift)"}</SelectItem>
                              {targets.map((t) => (
                                <SelectItem key={t.id} value={String(t.id)}>
                                  <span className="tabular">{t.number}</span> · {t.clientName} · {formatCents(t.grossCents)}
                                  {t.creditedCents > 0 && ` (noch ${formatCents(t.grossCents - t.creditedCents)})`}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    {standalone && (
                      <div className="space-y-3 rounded-lg border border-info-border bg-info-muted px-4 py-3 text-sm">
                        <p>
                          {refNumber ? <>Zu Rechnung: <span className="tabular font-medium">{refNumber}</span> – nicht in nesev. </> : null}
                          Wird als eigenständige Gutschrift übernommen: mindert den Umsatz im Zeitraum des Stornos, Kunde und Steuermodus wie
                          unten. Ist die Rechnung doch in nesev, oben auswählen (oder sie zuerst importieren).
                        </p>
                        <TextInput control={control} name="referencedNumber" label="Stornierte Rechnung (Nr. laut PDF)" s={f.referencedNumber} className="tabular" />
                        <FormField
                          control={control}
                          name="externalInvoicePaid"
                          render={() => (
                            <FormItem>
                              <FormLabel>War die Rechnung {refNumber ?? ""} bezahlt?</FormLabel>
                              <div className="flex flex-wrap gap-2">
                                {([true, false] as const).map((v) => (
                                  <Button
                                    key={String(v)}
                                    type="button"
                                    size="sm"
                                    variant={externalPaid === v ? "default" : "outline"}
                                    onClick={() => form.setValue("externalInvoicePaid", v, { shouldDirty: true, shouldValidate: true })}
                                  >
                                    {v ? `Rechnung ${refNumber ?? ""} war bezahlt` : `… war nicht bezahlt (storniert vor Zahlung)`}
                                  </Button>
                                ))}
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {externalPaid === true
                                  ? "Die Zahlung war Einnahme: das Storno mindert EAR und Ist-UVA zu seinem Datum."
                                  : externalPaid === false
                                    ? "Nie Einnahme: keine Wirkung auf EAR und Ist-UVA; die Soll-UVA wird im Zeitraum des Stornos berichtigt."
                                    : "Bestimmt, ob das Storno die EAR (Einnahmen) mindert – bitte wählen."}
                              </p>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                    )}
                    {parent && (
                      <p className="text-sm text-muted-foreground">
                        Kunde und Steuermodus kommen von der Rechnung: {parent.clientName} · {TAX_MODE_LABELS[parent.taxMode]} · Rechnungsbetrag{" "}
                        <span className="tabular">{formatCents(parent.grossCents)}</span>
                        {parent.creditedCents > 0 && (
                          <>
                            , bereits gutgeschrieben <span className="tabular">{formatCents(parent.creditedCents)}</span>
                          </>
                        )}
                        . Ein Teilstorno ist möglich; die Rechnung gilt erst als erledigt, wenn sie ganz storniert oder bezahlt ist.
                      </p>
                    )}
                    {overCredit && (
                      <div className="flex gap-2 rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        Das Storno ({formatCents(cmp.computed.grossCents)}) übersteigt, was von Rechnung {parent!.number} noch offen ist ({formatCents(creditLeft!)}).
                      </div>
                    )}
                  </section>
                )}
                {(!isStorno || standalone) && (
                <section className="space-y-3 border-t pt-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="mr-auto text-sm font-semibold">Kunde</h2>
                    <div className="inline-flex rounded-md border p-0.5 text-sm">
                      {(["existing", "new"] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={cn("rounded px-2.5 py-1", clientMode === m ? "bg-secondary font-medium" : "text-muted-foreground hover:text-foreground")}
                          onClick={() => {
                            setClientMode(m);
                            if (m === "new") form.setValue("clientId", null);
                          }}
                        >
                          {m === "existing" ? "Bestehender Kunde" : "Neuen Kunden anlegen"}
                        </button>
                      ))}
                    </div>
                  </div>
                  {clientMode === "existing" && (
                    <FormField
                      control={control}
                      name="clientId"
                      render={({ fieldState }) => (
                        <FormItem>
                          <ClientPicker value={clientId ?? undefined} onChange={pickClient} aria-invalid={!!fieldState.error} />
                          {d.clientMatches.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 text-xs">
                              <span className="py-1 text-muted-foreground">Vorschläge:</span>
                              {d.clientMatches.map((m) => (
                                <button
                                  key={m.id}
                                  type="button"
                                  onClick={() => form.setValue("clientId", m.id, { shouldDirty: true })}
                                  className={cn(
                                    "rounded-full border px-2 py-1 hover:bg-muted",
                                    clientId === m.id && "border-primary bg-secondary",
                                  )}
                                  title={m.by === "uid" ? "gleiche UID-Nummer" : `ähnlicher Name (${Math.round(m.score * 100)} %)`}
                                >
                                  <span className="tabular text-muted-foreground">{formatClientNumber(m.number)}</span> {m.name}
                                  {m.by === "uid" && <Check className="ml-1 inline size-3 text-success" />}
                                  {m.archived && <span className="text-muted-foreground"> (archiviert)</span>}
                                </button>
                              ))}
                            </div>
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  )}
                  <p className="text-xs text-muted-foreground">
                    {clientMode === "existing"
                      ? "Die Rechnung zeigt den Kunden so, wie er auf dem PDF steht:"
                      : "Wird mit diesen Daten als neuer Kunde angelegt:"}
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <TextInput control={control} name="client.name" label="Name" s={f.clientName} />
                    <FormField
                      control={control}
                      name="client.type"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Art</FormLabel>
                          <Select value={field.value} onValueChange={field.onChange}>
                            <FormControl>
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="company">Unternehmen</SelectItem>
                              <SelectItem value="person">Privatperson</SelectItem>
                            </SelectContent>
                          </Select>
                        </FormItem>
                      )}
                    />
                    <TextInput control={control} name="client.contactPerson" label="Ansprechperson" s={f.clientContactPerson} />
                    <TextInput control={control} name="client.street" label="Straße" s={f.clientStreet} />
                    <div className="grid grid-cols-[6rem_1fr] gap-3">
                      <TextInput control={control} name="client.zip" label="PLZ" s={f.clientZip} className="tabular" />
                      <TextInput control={control} name="client.city" label="Ort" s={f.clientCity} />
                    </div>
                    <FormField
                      control={control}
                      name="client.country"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            <SuggestedLabel label="Land" s={f.clientCountry} />
                          </FormLabel>
                          <Select value={field.value} onValueChange={field.onChange}>
                            <FormControl>
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {COUNTRY_OPTIONS.map((c) => (
                                <SelectItem key={c.code} value={c.code}>
                                  {c.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <SuggestionNote s={f.clientCountry} />
                        </FormItem>
                      )}
                    />
                    <TextInput control={control} name="client.uid" label="UID-Nummer" s={f.clientUid} className="tabular" />
                    <TextInput control={control} name="client.email" label="E-Mail" s={f.clientEmail} />
                  </div>
                </section>
                )}

                <section className="space-y-3 border-t pt-5">
                  <div className="flex flex-wrap items-end gap-3">
                    <FormField
                      control={control}
                      name="taxMode"
                      render={({ field }) => (
                        <FormItem className="w-56">
                          <FormLabel>
                            <SuggestedLabel label="Steuermodus" s={f.taxMode} />
                          </FormLabel>
                          <Select value={field.value} onValueChange={(v) => field.onChange(v as TaxMode)} disabled={isStorno && !!parent}>
                            <FormControl>
                              <SelectTrigger className="w-full" title={isStorno && parent ? "wie die Rechnung" : undefined}>
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {TAX_MODES.map((m) => (
                                <SelectItem key={m} value={m}>
                                  {TAX_MODE_LABELS[m]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </FormItem>
                      )}
                    />
                    <div className="ml-auto flex flex-wrap gap-2">
                      {f.items && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setItems(f.items!.value)}>
                          <FileDown />
                          Erkannte Positionen
                        </Button>
                      )}
                      {fallback && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setItems(fallback)}>
                          <Rows3 />
                          Eine Zeile je Steuersatz
                        </Button>
                      )}
                    </div>
                  </div>
                  {f.taxMode?.note && <p className="-mt-1 text-xs text-muted-foreground">Erkannt: {f.taxMode.note}</p>}
                  {f.items && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <SuggestedLabel label="Positionen" s={f.items} />
                      {f.items.note && <span className="text-warning">– {f.items.note}</span>}
                    </p>
                  )}
                  <LineItemsEditor key={itemsKey} control={control} taxMode={taxMode} />
                </section>

                <section className="space-y-3 border-t pt-5">
                  <TotalsCompare cmp={cmp} />
                  {grossDiff && (
                    <FormField
                      control={control}
                      name="confirmDifference"
                      render={({ field }) => (
                        <label className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-muted px-3 py-2 text-sm text-danger">
                          <Checkbox className="mt-0.5" checked={!!field.value} onCheckedChange={(v) => field.onChange(v === true)} />
                          <span>
                            Der Gesamtbetrag weicht um {formatCents(Math.abs(cmp.grossDiffCents!))} vom PDF ab. Trotzdem so importieren
                            {fallback ? " (oder „Eine Zeile je Steuersatz“ verwenden)" : ""}.
                          </span>
                        </label>
                      )}
                    />
                  )}
                </section>

                {!isStorno && (
                <section className="flex flex-wrap items-end gap-4 border-t pt-5">
                  <label className="flex h-9 items-center gap-2 text-sm">
                    <Switch checked={paidAt != null} onCheckedChange={(v) => form.setValue("paidAt", v ? (form.getValues("issueDate") || todayIso()) : null)} />
                    <SuggestedLabel label="Bereits bezahlt" s={f.paid} />
                  </label>
                  {paidAt != null && (
                    <DateInput control={control} name="paidAt" label="Bezahlt am" required />
                  )}
                  <p className="basis-full text-xs text-muted-foreground">
                    {paidAt != null
                      ? "Wie „Als bezahlt markieren“: zählt in EAR und Ist-UVA zum Zahlungsdatum."
                      : "Bleibt offen – eine spätere Zahlung kann im Bankabgleich zugeordnet werden."}
                  </p>
                </section>
                )}

                <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t bg-background py-4">
                  <Button
                    type="submit"
                    disabled={commit.isPending || (grossDiff && !confirmDifference) || overCredit || (standalone && externalPaid == null)}
                  >
                    {commit.isPending ? <Loader2 className="animate-spin" /> : <Check />}
                    {isStorno ? "Als Storno importieren" : "Importieren"}
                  </Button>
                  <span className="text-xs text-muted-foreground">Danach geht es mit der nächsten Rechnung weiter.</span>
                </div>
              </form>
            </Form>
          )}
        </div>
      </div>
    </Page>
  );
}

function TotalsCompare({ cmp }: { cmp: ReturnType<typeof compareTotals> }) {
  const row = (label: string, computed: number, printed: number | null, strong = false) => {
    const diff = printed == null ? null : computed - printed;
    return (
      <tr className={cn("border-b last:border-b-0", strong && "font-semibold")}>
        <td className="py-1.5 pr-4">{label}</td>
        <td className="tabular py-1.5 pl-4 text-right">{formatCents(computed)}</td>
        <td className="tabular py-1.5 pl-4 text-right text-muted-foreground">{printed == null ? "–" : formatCents(printed)}</td>
        <td className={cn("tabular py-1.5 pl-4 text-right", diff ? "text-danger" : "text-success")}>
          {diff == null ? "" : diff === 0 ? <Check className="ml-auto size-4" /> : `${diff > 0 ? "+" : "−"}${formatCents(Math.abs(diff))}`}
        </td>
      </tr>
    );
  };
  return (
    <table className="w-full max-w-lg text-sm">
      <thead>
        <tr className="border-b text-xs text-muted-foreground">
          <th className="pb-1.5 text-left font-medium">Summen</th>
          <th className="pb-1.5 pl-4 text-right font-medium">berechnet</th>
          <th className="pb-1.5 pl-4 text-right font-medium">laut PDF</th>
          <th className="pb-1.5 pl-4 text-right font-medium">Differenz</th>
        </tr>
      </thead>
      <tbody>
        {row("Netto", cmp.computed.netCents, cmp.printed.netCents)}
        {row("USt.", cmp.computed.taxCents, cmp.printed.taxCents)}
        {row("Brutto", cmp.computed.grossCents, cmp.printed.grossCents, true)}
      </tbody>
    </table>
  );
}

function TextInput({
  control,
  name,
  label,
  s,
  className,
  placeholder,
}: {
  control: FormControlT;
  name: FieldPath<Values>;
  label: string;
  s?: { confidence: number; source: "xml" | "llm" | "rules" | "supplier"; note?: string; value: unknown };
  className?: string;
  placeholder?: string;
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            <SuggestedLabel label={label} s={s} />
          </FormLabel>
          <FormControl>
            <Input {...field} value={(field.value as string | null | undefined) ?? ""} className={className} placeholder={placeholder} />
          </FormControl>
          <SuggestionNote s={s} />
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function DateInput({
  control,
  name,
  label,
  s,
  required,
}: {
  control: FormControlT;
  name: "issueDate" | "dueDate" | "servicePeriodStart" | "servicePeriodEnd" | "paidAt";
  label: string;
  s?: { confidence: number; source: "xml" | "llm" | "rules" | "supplier"; note?: string; value: unknown };
  required?: boolean;
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>
            <SuggestedLabel label={label} s={s} />
          </FormLabel>
          <FormControl>
            <Input
              type="date"
              {...field}
              value={field.value ?? ""}
              onChange={(e) => field.onChange(required ? e.target.value : e.target.value || null)}
              className="tabular"
            />
          </FormControl>
          <SuggestionNote s={s} />
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

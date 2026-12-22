import { Fragment, type ReactNode, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Download } from "lucide-react";
import { toast } from "sonner";
import { countryName } from "@shared/countries";
import { formatDate } from "@shared/dates";
import { E1A_FORM_YEAR, E1A_SECTION_LABELS, type E1aHeader, type E1aLine, type E1aReport, type E1aSection, type E1aSource } from "@shared/e1a-report";
import { formatCents } from "@shared/money";
import type { TaxYearAnswers } from "@shared/schemas/tax-year";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { apiErrorMessage, e1aCsvUrl, e1aQuery, type TaxYearPatch } from "@/sdk";
import { CopyButton, SourceLink, Warnings } from "../components";
import { MoneyInput, Question, YearCard } from "./fields";

/** The Beilage E 1a as it is typed into FinanzOnline: header, Kennzahlen in form order with their records, checks. */
export function E1aCard({ year, answers, save }: { year: number; answers: TaxYearAnswers; save: (patch: TaxYearPatch) => void }) {
  const { data, error } = useQuery(e1aQuery(year));
  if (!data) return error ? <p className="text-sm text-danger">{apiErrorMessage(error)}</p> : null;
  if (!data.supported) return <p className="text-sm text-muted-foreground">{data.reason}</p>;
  const form = data.errors.filter((e) => e.kind === "form");
  const open = data.errors.length - form.length;
  return (
    <YearCard
      id="e1a"
      title="Beilage E 1a"
      hint={`Alles, was du in FinanzOnline in die Beilage einträgst, in der Reihenfolge des Formulars ${E1A_FORM_YEAR}. Beträge mit Cent, Vorzeichen genau wie angezeigt.`}
      action={
        <Button variant="outline" size="sm" asChild>
          <a href={e1aCsvUrl(data.year)} download>
            <Download /> CSV
          </a>
        </Button>
      }
    >
      <div className="space-y-4">
        <p className="max-w-prose text-xs leading-relaxed text-muted-foreground">
          Die Beilage E 1a lässt sich nicht einzeln hochladen, sie ist Teil der{" "}
          <a href="#e1" className="underline underline-offset-2">
            Einkommensteuererklärung (E 1)
          </a>
          . In der Datei für die E 1 ist sie enthalten, sonst tipp die Werte in FinanzOnline bei der E 1 ab.
        </p>
        {open > 0 && (
          <p className="text-sm text-warning">
            Noch nicht abgabefertig: {open === 1 ? "Ein Punkt ist" : `${open} Punkte sind`} oben noch offen, die Werte sind vorläufig.
          </p>
        )}
        {form.length > 0 && (
          <div role="alert" className="rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
            <p className="font-medium">FinanzOnline würde die Beilage so nicht annehmen:</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {form.map((e) => (
                <li key={e.text}>{e.text}</li>
              ))}
            </ul>
          </div>
        )}
        <Warnings items={data.warnings} />
        <Header h={data.header} />
        <div className="rounded-lg border px-4">
          <Question
            label="Einnahmen laut Mitteilung gemäß § 109a"
            help="Nur wenn dir ein Auftraggeber eine solche Mitteilung geschickt hat, etwa für Vorträge oder einen freien Dienstvertrag. Trag den Teil deiner Erlöse ein, der darin steht. Er wandert von KZ 9040 in KZ 9050, der Gewinn bleibt gleich. Sonst leer lassen."
          >
            {(id) => <MoneyInput labelledBy={id} value={answers.noticeIncomeCents} onChange={(v) => save({ noticeIncomeCents: v })} />}
          </Question>
        </div>
        <Lines r={data} />
      </div>
    </YearCard>
  );
}

function Header({ h }: { h: E1aHeader }) {
  const missing = <span className="text-warning">fehlt noch</span>;
  const { street, zip, city, country } = h.address;
  return (
    <dl className="divide-y rounded-lg border text-sm">
      <Field label="Einkunftsart">{h.incomeType === null ? missing : h.incomeType === "gewerbe" ? "Einkünfte aus Gewerbebetrieb (§ 23)" : "Einkünfte aus selbständiger Arbeit (§ 22)"}</Field>
      <Field label="Postleitzahl" copy={zip}>
        {zip || missing}
      </Field>
      <Field label="Ort" copy={city}>
        {city || missing}
      </Field>
      <Field label="Betriebsanschrift" copy={street}>
        {street || missing}
      </Field>
      {country !== "AT" && <Field label="Staat">{countryName(country)}</Field>}
      <Field label="Gewinnermittlung">{h.method === "GWA43" ? "Vollständige Einnahmen-Ausgaben-Rechnung gemäß § 4 Abs. 3" : "Basispauschalierung gemäß § 17 Abs. 1"}</Field>
      <Field label="Umsatzsteuer">{h.vatSystem === "net" ? "USt-Nettosystem" : "USt-Bruttosystem (Kleinunternehmer)"}</Field>
      <Field label="Branchenkennzahl" copy={h.branchCode ?? ""}>
        {h.branchCode ? `${h.branchCode} ${h.branchLabel}` : missing}
      </Field>
      <Field label="Mischbetrieb">{h.mixedBusiness ? "ankreuzen" : "nicht ankreuzen"}</Field>
      <Field label="Beginn des Wirtschaftsjahres" copy={formatDate(h.businessFrom)}>
        {formatDate(h.businessFrom)}
      </Field>
      <Field label="Ende des Wirtschaftsjahres" copy={formatDate(h.businessTo)}>
        {formatDate(h.businessTo)}
      </Field>
    </dl>
  );
}

function Field({ label, copy, children }: { label: string; copy?: string; children: ReactNode }) {
  return (
    <div className="grid min-h-9 items-center gap-x-6 px-4 py-1 sm:grid-cols-[14rem_minmax(0,1fr)]">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex items-center gap-1">
        <span className="min-w-0 break-words">{children}</span>
        {copy && <CopyText value={copy} label={label} />}
      </dd>
    </div>
  );
}

export function CopyText({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(value).then(
      () => {
        setDone(true);
        toast.success(`${label} kopiert`);
        setTimeout(() => setDone(false), 1500);
      },
      () => toast.error("Kopieren nicht möglich"),
    );
  return (
    <Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground" aria-label={`${label} kopieren`} title={`${value} kopieren`} onClick={copy}>
      {done ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
    </Button>
  );
}

function Lines({ r }: { r: E1aReport }) {
  const t = r.totals;
  const name = (cents: number) => (cents < 0 ? "Verlust" : "Gewinn");
  const rows = (s: E1aSection) => r.lines.filter((l) => l.section === s).map((l) => <Line key={l.kz} l={l} />);
  const corrections = rows("corrections");
  return (
    <div>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableBody>
            <Heading>{E1A_SECTION_LABELS.income}</Heading>
            {rows("income")}
            <Total label="Summe der Betriebseinnahmen" cents={t.incomeCents} />
            <Heading>{E1A_SECTION_LABELS.expenses}</Heading>
            {rows("expenses")}
            <Total label="Summe der Betriebsausgaben" cents={t.expensesCents} />
            <Total label={name(t.profitCents)} cents={t.profitCents} />
            {corrections.length > 0 && (
              <>
                <Heading>{E1A_SECTION_LABELS.corrections}</Heading>
                {corrections}
                <Total label={`${name(t.correctedProfitCents)} nach Korrekturen`} cents={t.correctedProfitCents} />
              </>
            )}
            <Heading>{E1A_SECTION_LABELS.allowance}</Heading>
            {rows("allowance")}
            {r.header.basicAllowanceWaived && (
              <TableRow className="hover:bg-transparent">
                <TableCell />
                <TableCell colSpan={2} className="py-1.5 whitespace-normal">
                  „Auf den Grundfreibetrag wird verzichtet“ ankreuzen
                </TableCell>
              </TableRow>
            )}
            <Total strong label={`Steuerlicher ${name(t.taxProfitCents)}`} cents={t.taxProfitCents} />
          </TableBody>
        </Table>
      </div>
      <p className="mt-2 max-w-prose text-xs text-muted-foreground">
        * Pflichtfeld, auch mit 0. Summen und Gewinn berechnet FinanzOnline selbst, sie müssen mit diesen übereinstimmen. Der steuerliche Gewinn kommt in die E 1, bei{" "}
        {r.header.incomeType === "gewerbe" ? "den Einkünften aus Gewerbebetrieb" : r.header.incomeType === "selbstaendig" ? "den Einkünften aus selbständiger Arbeit" : "deiner Einkunftsart"}.
      </p>
    </div>
  );
}

function Heading({ children }: { children: string }) {
  return (
    <TableRow className="bg-muted/30 hover:bg-muted/30">
      <TableCell colSpan={3} className="py-1.5 text-xs font-medium text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

function Line({ l }: { l: E1aLine }) {
  const [open, setOpen] = useState(false);
  const label = (
    <>
      {l.label}
      {l.mandatory && <span title="Pflichtfeld"> *</span>}
    </>
  );
  return (
    <>
      <TableRow className="hover:bg-transparent">
        <TableCell className="w-16 py-1.5 align-baseline tabular">{l.kz}</TableCell>
        <TableCell className="py-1.5 align-baseline whitespace-normal">
          {l.sources.length ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="-ml-5 inline-flex items-baseline gap-1.5 rounded text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <ChevronRight className={cn("size-3.5 shrink-0 self-center text-muted-foreground transition-transform", open && "rotate-90")} />
              <span>{label}</span>
            </button>
          ) : (
            label
          )}
          {l.note && <span className="block text-xs text-muted-foreground">{l.note}</span>}
        </TableCell>
        <TableCell className="py-1.5 text-right align-baseline tabular">
          <span className="inline-flex items-center gap-0.5">
            {formatCents(l.amountCents)}
            <CopyButton cents={l.amountCents} label={`KZ ${l.kz}`} />
          </span>
        </TableCell>
      </TableRow>
      {open && l.sources.map((s, i) => <Source key={i} s={s} />)}
    </>
  );
}

function Source({ s }: { s: E1aSource }) {
  const details = [s.date && formatDate(s.date), s.party, s.note].filter(Boolean);
  return (
    <TableRow className="bg-muted/20 text-xs hover:bg-muted/20">
      <TableCell />
      <TableCell className="py-1 whitespace-normal">
        {s.kind === "note" ? s.number : <SourceLink s={{ ...s, kind: s.kind }} />}
        {details.map((d, i) => (
          <Fragment key={i}>
            <span className="text-muted-foreground"> · {d}</span>
          </Fragment>
        ))}
      </TableCell>
      <TableCell className="py-1 pr-11 text-right tabular">{formatCents(s.amountCents)}</TableCell>
    </TableRow>
  );
}

function Total({ label, cents, strong }: { label: string; cents: number; strong?: boolean }) {
  return (
    <TableRow className={cn("font-medium hover:bg-transparent", strong && "border-t-2 text-base font-semibold")}>
      <TableCell />
      <TableCell className="py-2">{label}</TableCell>
      <TableCell className="py-2 pr-11 text-right tabular">{formatCents(cents)}</TableCell>
    </TableRow>
  );
}

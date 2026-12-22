import { type ReactNode, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import { formatDate } from "@shared/dates";
import { E1_FORM_YEAR, E1_GATES, type E1Report } from "@shared/e1";
import { formatCents } from "@shared/money";
import type { TaxYearAnswers } from "@shared/schemas/tax-year";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { apiErrorMessage, e1FinanzOnlineQuery, e1Query, e1XmlUrl, type TaxYearPatch } from "@/sdk";
import { CopyButton, Warnings } from "../components";
import { AnnualUploadSteps, FinanzOnlinePopover } from "../finanzonline-button";
import { Group } from "./answers-card";
import { CopyText } from "./e1a-card";
import { IntegerInput, Question, YearCard, YesNo } from "./fields";

/** Einkommensteuererklärung (E 1): is it the simple case, the two values next to the Beilage E 1a, file for FinanzOnline. */
export function E1Card({ year, answers: a, save }: { year: number; answers: TaxYearAnswers; save: (patch: TaxYearPatch) => void }) {
  const { data, error } = useQuery(e1Query(year));
  if (!data) return error ? <p className="text-sm text-danger">{apiErrorMessage(error)}</p> : null;
  return (
    <YearCard
      id="e1"
      title="Einkommensteuererklärung (E 1)"
      hint={`Einkommensteuer für ${year}, mit der Beilage E 1a. Elektronisch abzugeben bis ${formatDate(data.dueDate)}.`}
      action={data.supported && <E1FileButton year={year} />}
    >
      {data.supported ? (
        <div className="space-y-4">
          <Group title="Passt die Datei für dich?" note="nesev erstellt die Datei nur für einen einzigen Betrieb, auch wenn du daneben in Österreich angestellt warst. Beantwortest du eine der Ja/Nein-Fragen mit Ja, gibt es keine Datei.">
            <Question
              label="Von wie vielen österreichischen Arbeitgebern hast du Lohn bekommen?"
              // form E 1 2025, 13.1
              help="Auch pensionsauszahlende Stellen zählen. Arbeitslosengeld, Krankengeld und Wochengeld zählen nicht. 0, wenn du nicht angestellt warst."
              open={a.employers === undefined}
            >
              {(id) => <IntegerInput labelledBy={id} value={a.employers} min={0} max={20} onChange={(v) => save({ employers: v })} />}
            </Question>
            {E1_GATES.map((g) => (
              <Question key={g.field} label={g.label} help={g.help?.split("\n").map((p) => <p key={p} className="not-first:mt-1">{p}</p>)} open={a[g.field] === undefined}>
                {(id) => <YesNo labelledBy={id} value={a[g.field]} onChange={(v) => save({ [g.field]: v })} />}
              </Question>
            ))}
          </Group>
          <State r={data} />
          <Warnings items={data.warnings} />
          <Values r={data} />
          <NotCovered />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{data.reason} Trag die E 1 in FinanzOnline von Hand ein.</p>
      )}
    </YearCard>
  );
}

/** Why there is no file (yet). Points of the Beilage E 1a are listed there. */
function State({ r }: { r: E1Report }) {
  const count = (kind: E1Report["errors"][number]["kind"]) => r.errors.filter((e) => e.kind === kind);
  const [unsupported, open, e1a, form] = [count("unsupported"), count("open"), count("e1a"), count("form")];
  return (
    <>
      {unsupported.length > 0 && (
        <div className="rounded-lg border border-warning-border bg-warning-muted px-4 py-3 text-sm text-warning">
          <p className="font-medium">Für deine E 1 erstellt nesev keine Datei.</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {unsupported.map((e) => (
              <li key={e.text}>{e.text}</li>
            ))}
          </ul>
          <p className="mt-2">
            Trag die E 1 in FinanzOnline von Hand ein. Die Werte für deinen Betrieb stehen in der{" "}
            <a href="#e1a" className="underline underline-offset-2">
              Beilage E 1a
            </a>{" "}
            und hier darunter.
          </p>
        </div>
      )}
      {form.map((e) => (
        <p key={e.text} role="alert" className="flex gap-2 rounded-lg border border-danger-border bg-danger-muted px-4 py-3 text-sm text-danger">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          {e.text}
        </p>
      ))}
      {unsupported.length === 0 && open.length > 0 && (
        <p className="text-sm text-warning">{open.length === 1 ? "Eine Frage ist" : `${open.length} Fragen sind`} noch offen. Die Datei gibt es erst, wenn alle beantwortet sind.</p>
      )}
      {e1a.length > 0 && (
        <p className="text-sm text-warning">
          Die{" "}
          <a href="#e1a" className="underline underline-offset-2">
            Beilage E 1a
          </a>{" "}
          ist noch nicht fertig, die Werte sind vorläufig.
        </p>
      )}
    </>
  );
}

function Values({ r }: { r: E1Report }) {
  return (
    <div className="overflow-hidden rounded-lg border">
      <Table>
        <TableBody>
          <Row
            kz={r.profit?.kz ?? ""}
            label={r.profit?.label ?? "Einkünfte aus dem Betrieb"}
            note={r.profit?.source ?? "Zuerst oben die Art der Tätigkeit beantworten."}
            value={
              r.profit ? (
                <>
                  {formatCents(r.profit.amountCents)}
                  <CopyButton cents={r.profit.amountCents} label={`KZ ${r.profit.kz}`} />
                </>
              ) : (
                <span className="pr-8 text-warning">offen</span>
              )
            }
          />
          <Row
            kz="13.1"
            label="Anzahl der inländischen gehalts- oder pensionsauszahlenden Stellen"
            note={r.employers ? "Den Lohnzettel übermittelt dein Arbeitgeber, du legst ihn nicht bei." : "Ohne Anstellung oder Pension: 0 eintragen."}
            value={
              r.employers === null ? (
                <span className="pr-8 text-warning">offen</span>
              ) : (
                <>
                  {r.employers}
                  <CopyText value={String(r.employers)} label="Anzahl" />
                </>
              )
            }
          />
        </TableBody>
      </Table>
    </div>
  );
}

function Row({ kz, label, note, value }: { kz: string; label: string; note: string; value: ReactNode }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="w-16 py-1.5 align-baseline tabular">{kz}</TableCell>
      <TableCell className="py-1.5 align-baseline whitespace-normal">
        {label}
        <span className="block text-xs text-muted-foreground">{note}</span>
      </TableCell>
      <TableCell className="py-1.5 text-right align-baseline tabular">
        <span className="inline-flex items-center gap-0.5">{value}</span>
      </TableCell>
    </TableRow>
  );
}

/** Whether an uploaded E 1 can still be edited in FinanzOnline is not documented by the BMF (docs/tax-notes.md). */
function NotCovered() {
  return (
    <div className="max-w-prose space-y-2 text-xs leading-relaxed text-muted-foreground">
      <p>
        <span className="font-medium text-foreground">Nicht enthalten:</span> Familienbonus Plus, Alleinverdiener-, Alleinerzieher- und erhöhter
        Pensionistenabsetzbetrag, Mehrkindzuschlag, Kindermehrbetrag, Unterhalt, außergewöhnliche Belastungen, Werbungskosten, ein Pendlerpauschale, das dein
        Arbeitgeber nicht berücksichtigt hat, und Sonderausgaben wie Steuerberatung oder der Nachkauf von Versicherungszeiten. Brauchst du etwas davon, tipp die E 1 besser ganz in FinanzOnline ab, statt die
        Datei hochzuladen: Ob sich eine hochgeladene Erklärung dort noch ergänzen lässt, ist nicht gesichert.
      </p>
      <p>
        <span className="font-medium text-foreground">Automatisch berücksichtigt:</span> Kirchenbeitrag und Spenden in Österreich, das Öko-Sonderausgabenpauschale und das
        Telearbeitspauschale laut Lohnzettel. Dafür musst du nichts eintragen.
      </p>
      <p>
        nesev berechnet keine Einkommensteuer. Bezeichnungen laut Formular {E1_FORM_YEAR}. Name, Adresse und Familienstand stehen nicht in der Datei, prüf sie in FinanzOnline.
      </p>
    </div>
  );
}

function E1FileButton({ year }: { year: number }) {
  const [open, setOpen] = useState(false);
  const check = useQuery({ ...e1FinanzOnlineQuery(year), enabled: open });
  return (
    <FinanzOnlinePopover label="E 1" href={e1XmlUrl(year)} check={check} open={open} setOpen={setOpen}>
      {(fastnr) => <AnnualUploadSteps fastnr={fastnr} />}
    </FinanzOnlinePopover>
  );
}

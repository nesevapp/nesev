import type { ReactNode } from "react";
import { formatCents } from "@shared/money";
import type { TaxYearAnswers } from "@shared/schemas/tax-year";
import { branchCodeProblem } from "@shared/branches";
import { taxParams, WORKPLACE_LAST_YEAR } from "@shared/tax-params";
import type { YearEndReport } from "@shared/year-end";
import type { TaxYearPatch } from "@/sdk";
import { BranchPicker } from "./branch-picker";
import { Choice, DateInput, IntegerInput, MoneyInput, Question, YearCard, YesNo } from "./fields";

export interface AnswerProps {
  answers: TaxYearAnswers;
  report: YearEndReport;
  save: (patch: TaxYearPatch) => void;
}

/** Questions about the year. Follow-up questions appear when they matter. */
export function AnswersCard({ answers: a, report: r, save }: AnswerProps) {
  const p = taxParams(r.year)!;
  const open = new Set<string>(r.questions.map((q) => q.field));
  const placePossible = a.worksAtHome === true && a.claimsStudy === false && a.otherBusinessRoom !== undefined && a.otherBusinessRoom !== "all";
  const limit = formatCents(p.workplace.otherIncomeLimitCents);
  return (
    <YearCard id="answers" title="Angaben" hint="Jede Antwort wird sofort gespeichert. Ein Klick auf die gewählte Antwort nimmt sie zurück.">
      <div className="grid gap-6">
        <Group title="Betrieb">
          <Question
            label="Art der Tätigkeit"
            help="Freiberuflich (§ 22) sind z. B. Vortragende, Ärztinnen oder Ziviltechniker. Bei der Softwareentwicklung kommt es auf die Tätigkeit an. Hast du einen Gewerbeschein, ist sie meist gewerblich (§ 23). Übernimm im Zweifel die Einordnung aus deiner letzten Erklärung."
            open={open.has("incomeType")}
          >
            {(id) => (
              <Choice
                labelledBy={id}
                value={a.incomeType}
                options={[
                  { value: "selbstaendig", label: "Freiberuflich" },
                  { value: "gewerbe", label: "Gewerblich" },
                ]}
                onChange={(v) => save({ incomeType: v })}
              />
            )}
          </Question>
          <Question
            label="Branchenkennzahl"
            help={
              <>
                {a.branchCode && open.has("branchCode") && <p className="mb-1 text-warning">{branchCodeProblem(a.branchCode)}</p>}
                Die ersten drei Ziffern deines ÖNACE-2025-Codes, z. B. 621 für Programmierung oder 622 für IT-Beratung. Der Code steht in der
                Klassifikationsmitteilung der Statistik Austria. Codes aus Erklärungen vor 2025 (ÖNACE 2008) gelten nicht mehr und können heute etwas anderes bedeuten.
              </>
            }
            open={open.has("branchCode")}
          >
            {(id) => <BranchPicker labelledBy={id} value={a.branchCode} onChange={(v) => save({ branchCode: v })} />}
          </Question>
          <Question label={`Lief dein Betrieb das ganze Jahr ${r.year}?`} help="Nein, wenn du in diesem Jahr begonnen oder aufgehört hast." open={open.has("wholeYear")}>
            {(id) => <YesNo labelledBy={id} value={a.wholeYear} onChange={(v) => save(v === false ? { wholeYear: v } : { wholeYear: v, businessFrom: null, businessTo: null })} />}
          </Question>
          {a.wholeYear === false && (
            <>
              <Question label="Beginn" help="Leer lassen, wenn der Betrieb schon vor dem 1. Jänner lief." open={open.has("businessFrom")}>
                {(id) => <DateInput labelledBy={id} value={a.businessFrom} min={`${r.year}-01-01`} max={`${r.year}-12-31`} onChange={(v) => save({ businessFrom: v })} />}
              </Question>
              <Question label="Ende" help="Leer lassen, wenn der Betrieb weiterläuft.">
                {(id) => <DateInput labelledBy={id} value={a.businessTo} min={`${r.year}-01-01`} max={`${r.year}-12-31`} onChange={(v) => save({ businessTo: v })} />}
              </Question>
            </>
          )}
        </Group>

        <Group
          title="Arbeiten zu Hause"
          note={
            r.year <= WORKPLACE_LAST_YEAR
              ? `Das Arbeitsplatzpauschale gibt es nur noch bis ${WORKPLACE_LAST_YEAR}. Für Wirtschaftsjahre, die danach beginnen, ist es abgeschafft (§ 124b Z 495 EStG); dann sind nur noch ergonomische Möbel bis 300 € im Jahr absetzbar.`
              : undefined
          }
          result={r.workplace.final ? `${workplaceName(r)}. ${r.workplace.reason}` : r.workplace.reason}
        >
          <Question
            label="Arbeitest du für deine Selbständigkeit zu Hause und trägst du dort Wohnkosten?"
            help="Wohnkosten sind z. B. Miete, Kredit, Strom oder Heizung. Das Arbeitsplatzpauschale gilt sie ab."
            open={open.has("worksAtHome")}
          >
            {(id) => <YesNo labelledBy={id} value={a.worksAtHome} onChange={(v) => save({ worksAtHome: v })} />}
          </Question>
          {a.worksAtHome && (
            <Question
              label="Setzt du ein steuerliches Arbeitszimmer ab?"
              help="Gemeint ist ein eigener Raum, der Mittelpunkt deiner gesamten Tätigkeit ist und dessen Kosten du anteilig absetzt. nesev füllt die Kennzahl dafür (9275) nicht aus: Mit „Ja“ musst du die Erklärung an dieser Stelle von Hand ergänzen."
              open={open.has("claimsStudy")}
            >
              {(id) => <YesNo labelledBy={id} value={a.claimsStudy} onChange={(v) => save({ claimsStudy: v })} />}
            </Question>
          )}
          {a.worksAtHome && a.claimsStudy === false && (
            <Question
              label="Hattest du für deine Selbständigkeit einen Raum außerhalb der Wohnung?"
              help="Zum Beispiel ein eigenes Büro oder einen Coworking-Platz. Das Büro deines Arbeitgebers zählt hier nur, wenn du dort auch für deine Selbständigkeit arbeiten darfst."
              open={open.has("otherBusinessRoom")}
            >
              {(id) => (
                <Choice
                  labelledBy={id}
                  value={a.otherBusinessRoom}
                  options={[
                    { value: "no", label: "Nein" },
                    { value: "part", label: "Zeitweise" },
                    { value: "all", label: "Ganzes Jahr" },
                  ]}
                  onChange={(v) => save(v === "part" ? { otherBusinessRoom: v } : { otherBusinessRoom: v, workplaceMonths: null })}
                />
              )}
            </Question>
          )}
          {placePossible && a.otherBusinessRoom === "part" && (
            <Question label="In wie vielen Monaten hattest du keinen solchen Raum?" help="Angefangene Monate zählen voll." open={open.has("workplaceMonths")}>
              {(id) => <IntegerInput labelledBy={id} value={a.workplaceMonths} min={0} max={12} suffix="Monate" onChange={(v) => save({ workplaceMonths: v })} />}
            </Question>
          )}
          {placePossible && (
            <Question
              label="Hattest du eine andere Arbeit mit einem Arbeitsplatz außerhalb der Wohnung?"
              help={`Vor allem eine Anstellung mit Büro beim Arbeitgeber, auch wenn sie erst im Lauf des Jahres begonnen hat. Dann entscheidet die Höhe der Einkünfte daraus: bis ${limit} das große, darüber das kleine Pauschale.`}
              open={open.has("otherJobWorkplace")}
            >
              {(id) => <YesNo labelledBy={id} value={a.otherJobWorkplace} onChange={(v) => save(v ? { otherJobWorkplace: v } : { otherJobWorkplace: v, otherJobIncomeCents: null })} />}
            </Question>
          )}
          {placePossible && a.otherJobWorkplace && (
            <Question
              label={`Einkünfte daraus im Jahr ${r.year}`}
              help="Bei einer Anstellung: die steuerpflichtigen Bezüge laut Lohnzettel (Kennzahl 245) minus Werbungskosten. Es zählt das ganze Kalenderjahr, auch wenn du erst später begonnen hast."
              open={open.has("otherJobIncomeCents")}
            >
              {(id) => <MoneyInput labelledBy={id} value={a.otherJobIncomeCents} onChange={(v) => save({ otherJobIncomeCents: v })} />}
            </Question>
          )}
          {r.workplace.kind === "small" && r.workplace.final && (
            <Question
              label="Ergonomische Möbel für den Arbeitsplatz"
              help={`Schreibtisch, Drehstuhl oder Beleuchtung: bis ${formatCents(p.workplace.furnitureCents)} im Jahr zusätzlich zum kleinen Pauschale, samt Überhang aus dem Vorjahr. Nur eintragen, wenn der Kauf nicht schon als Ausgabe oder Anlage gebucht ist.`}
            >
              {(id) => <MoneyInput labelledBy={id} value={a.furnitureCents} onChange={(v) => save({ furnitureCents: v })} />}
            </Question>
          )}
        </Group>

        <Group title="Weitere Ausgaben">
          <Question
            label="Öffi-Zeitkarte"
            help="Voller Preis einer persönlichen Wochen-, Monats- oder Jahreskarte (z. B. Klimaticket), die du auch beruflich nutzt. Die Hälfte ist ohne weiteren Nachweis absetzbar. Nicht zusätzlich als Reisekosten buchen."
          >
            {(id) => <MoneyInput labelledBy={id} value={a.transitPassCents} onChange={(v) => save({ transitPassCents: v })} />}
          </Question>
        </Group>

        <Group title="Für die Einkommensteuererklärung (E 1)">
          <Question label="Von wie vielen österreichischen Arbeitgebern hast du Lohn bekommen?" help="0, wenn du nicht angestellt warst." open={open.has("employers")}>
            {(id) => <IntegerInput labelledBy={id} value={a.employers} min={0} max={20} onChange={(v) => save({ employers: v })} />}
          </Question>
          {E1_QUESTIONS.map((q) => (
            <Question key={q.field} label={q.label} help={q.help}>
              {(id) => <YesNo labelledBy={id} value={a[q.field]} onChange={(v) => save({ [q.field]: v })} />}
            </Question>
          ))}
        </Group>
      </div>
    </YearCard>
  );
}

const E1_QUESTIONS = [
  { field: "hasSeveralBusinesses", label: "Mehrere Betriebe?", help: "nesev rechnet mit einem einzigen Betrieb." },
  { field: "hasRentalIncome", label: "Einkünfte aus Vermietung?", help: undefined },
  { field: "hasForeignIncome", label: "Einkünfte aus dem Ausland?", help: "Zum Beispiel ausländischer Arbeitslohn oder Kapitalerträge. Kunden im Ausland zählen nicht dazu." },
  { field: "hasCapitalIncome", label: "Kapitalerträge oder Kryptowährungen zu erklären?", help: "Nein, wenn deine Bank oder dein Broker die Steuer schon abgezogen hat und du nichts zurückholen willst." },
  { field: "hasOtherIncome", label: "Andere Einkünfte?", help: "Zum Beispiel Privatverkäufe von Grundstücken oder Funktionsgebühren." },
  { field: "hasLossCarryforward", label: "Offene Verluste aus Vorjahren?", help: undefined },
  { field: "hasDeductionsOrCredits", label: "Sonderausgaben, außergewöhnliche Belastungen oder Absetzbeträge?", help: "Zum Beispiel Steuerberatung, Krankheitskosten, Familienbonus oder Pendlerpauschale." },
] as const satisfies readonly { field: keyof TaxYearAnswers; label: string; help: string | undefined }[];

export function workplaceName(r: YearEndReport): string {
  const { kind, amountCents } = r.workplace;
  if (kind === "none") return "Kein Arbeitsplatzpauschale";
  return `${kind === "big" ? "Großes" : "Kleines"} Arbeitsplatzpauschale: ${formatCents(amountCents)}`;
}

function Group({ title, note, result, children }: { title: string; note?: string; result?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border">
      <h3 className="border-b bg-muted/30 px-4 py-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {note && <p className="border-b px-4 py-2.5 text-xs leading-relaxed text-muted-foreground">{note}</p>}
      <div className="divide-y px-4">{children}</div>
      {result && (
        <p className="border-t bg-muted/30 px-4 py-2.5 text-sm" aria-live="polite">
          {result}
        </p>
      )}
    </div>
  );
}

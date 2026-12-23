// Year-end calculation for the E 1a: takes the EAR, the answers of the year (schemas/tax-year.ts) and the assets with
// an allowance, and returns the Kennzahlen, the final business income, what is still unanswered and a comparison of the
// ways to determine the profit. Pure; the DB side is src/server/services/tax-years.ts. A helper, not tax advice.
//
// Order of the form E 1a 2025:
//   section 4  income − expenses (incl. Arbeitsplatzpauschale)   = Gewinn/Verlust
//   section 5  corrections: − IFB, + IFB to be taxed again, + non-deductible costs  = Gewinn nach Korrekturen
//              − Grundfreibetrag 9221 − investitionsbedingter GFB 9227 + GFB to be taxed again 9234  = steuerlicher Gewinn
//
// Rules (sources in tax-params.ts / allowances.ts, open points in docs/tax-notes.md):
// - Arbeitsplatzpauschale (§ 4 Abs 4 Z 8 EStG; EStR 2000 Rz 1298 ff; E 2 Anm. 41–44): none without costs for housing,
//   with an Arbeitszimmer, or when another room is available for the business. Otherwise 1,200, or 300 when other
//   active income with a workplace outside the home is MORE than the limit. 1/12 per started month if the business
//   didn't run all year or the condition held only for a part of it (Rz 1302). The income limit is for the whole year
//   and is not prorated.
// - Gewinnfreibetrag (§ 10 EStG; Rz 3701 ff): base = profit after section 5 (the IFB is a Betriebsausgabe, § 11 Abs 1;
//   gains on ordinary asset sales belong to it, only § 24 gains don't). Nothing on a loss. The investment part is
//   limited by the cost of the assets chosen for it. KZ 9234 comes after the GFB in the form, so it isn't in the base.
// - Basispauschalierung (§ 17 Abs 1–3; Rz 4101 ff; E 2 Anm. 54): rate × turnover; besides it only KZ 9100, 9110, 9120,
//   9160 (reimbursed), 9165, 9215/9217 and 9225. No AfA, book values, IFB, furniture (Rz 4127), only the Grundfreibetrag.
// - Kleinunternehmerpauschalierung (§ 17 Abs 3a; Rz 4139 ff): 45 % / 20 % of all business income; besides it only SVS,
//   Arbeitsplatzpauschale, transport pass and reimbursed travel. Needs the form E 1a-K: comparison only.

import { type Allowance, ALLOWANCE_LABELS, type AllowanceAsset, allowanceProblems, CAR_COST_CAP_CENTS, ifbAmount, ifbRate, recapturedIn, retentionEnd } from "./allowances";
import { branchCodeProblem } from "./branches";
import { formatDate } from "./dates";
import { E1A_LABELS } from "./e1a";
import { categoryLabel } from "./expenses";
import { BP_SCALE, formatBp, formatCents, roundHalfAwayFromZero } from "./money";
import { PROFIT_METHOD_LABELS, type ProfitMethod, type TaxYearAnswers } from "./schemas/tax-year";
import { isServiceBranch } from "./service-branches";
import { taxParams, type TaxYearParams, unsupportedYearMessage } from "./tax-params";

/** What the calculation needs of the EarReport. */
export interface YearEndEar {
  year: number;
  e1a: { kz: string; label: string; amountCents: number }[];
  corrections: { kz: string; label: string; amountCents: number; note: string }[];
  groups: { categories: { key: string; amountCents: number }[] }[];
}

export interface YearEndAsset extends AllowanceAsset {
  id: number;
  /** AV-0001 */
  number: string;
  name: string;
  allowance: Allowance;
  disposalDate: string | null;
  disposalKind: "sold" | "scrapped" | null;
}

export interface YearEndContext {
  /** turnover (KZ 9040) of the previous year; null = nesev has none */
  previousTurnoverCents: number | null;
  /** net turnover for the Kleinunternehmer limit, by time of supply */
  smallBusinessTurnover: { currentCents: number; previousCents: number };
  /** profit method answered for earlier years */
  earlierMethods: { year: number; method: ProfitMethod }[];
  /** date of the oldest record in nesev: when it lies within the previous year, that turnover may be only a part */
  dataFrom: string | null;
}

export interface YearEndInput {
  ear: YearEndEar;
  answers: TaxYearAnswers;
  /** assets acquired in the year, and those with an allowance disposed of in it */
  assets: readonly YearEndAsset[];
  /** allowance claimed in an earlier year per asset id; null = can't be computed */
  claimedEarlier: ReadonlyMap<number, number | null>;
  /** null: figures only, the conditions of the flat rates stay unchecked */
  context: YearEndContext | null;
}

/** A line of the E 1a. `kz` is null only in the form "E1a-K", which nesev doesn't fill. */
export interface YearEndRow {
  kz: string | null;
  label: string;
  /** as entered in the form: expenses and the GFB without sign, section 5 with sign */
  amountCents: number;
  note?: string;
}

export interface AssetAllowance {
  assetId: number;
  number: string;
  name: string;
  allowance: Exclude<Allowance, "none">;
  kz: string;
  costCents: number;
  /** IFB rate; null for the GFB */
  rateBp: number | null;
  /** amount claimed for this asset (GFB: the part of its cost that covers the allowance, § 10 Abs 7) */
  amountCents: number;
  retentionEnd: string;
}

export interface Recapture {
  assetId: number;
  number: string;
  name: string;
  kind: "ifb" | "gfb";
  disposalDate: string;
  retentionEnd: string;
  /** null = unknown, see the question */
  amountCents: number | null;
  /** not taxed again: force majeure / official intervention */
  exempt: boolean;
}

export type YearEndVariant = "actual" | "basis_standard" | "basis_reduced" | "small_standard" | "small_service";

/** The complete result of one way to determine the profit. */
export interface MethodOutcome {
  key: YearEndVariant;
  method: ProfitMethod;
  label: string;
  form: "E1a" | "E1a-K";
  income: YearEndRow[];
  expenses: YearEndRow[];
  /** result of section 4 */
  profitCents: number;
  /** section 5, signed; without the Gewinnfreibetrag */
  corrections: YearEndRow[];
  /** "Gewinn/Verlust nach Vornahme der obigen Korrekturen": base of the Gewinnfreibetrag */
  correctedProfitCents: number;
  /** KZ 9221, 9227 (reduce the profit) and 9234 (raises it), all without sign */
  allowances: YearEndRow[];
  /** steuerlicher Gewinn/Verlust: goes to the E 1 */
  taxProfitCents: number;
  /** allowances claimed per asset (for the Anlagenverzeichnis) */
  assetAllowances: AssetAllowance[];
  /** may it be used? null = depends on an open question */
  eligible: boolean | null;
  /** why (not), German */
  reasons: string[];
}

export interface YearEndQuestion {
  field: keyof TaxYearAnswers;
  text: string;
  /** e1a: changes the figures or belongs on the E 1a · compare: only for the comparison · e1: only for the E 1 */
  scope: "e1a" | "compare" | "e1";
}

/** Costs of tax and legal advice. Next to a flat rate only Steuerberatung counts, as a Sonderausgabe in the E 1. */
export interface TaxAdvice {
  /** booked under „Steuer- & Rechtsberatung“ */
  bookedCents: number;
  /** of that Steuerberatung, as answered (at most what is booked); null = not answered */
  amountCents: number | null;
  /**
   * true: the chosen method is a flat rate, so `amountCents` belongs on the Beilage L 1d, KZ 460 (§ 18 Abs 1 Z 6 EStG;
   * EStR 2000 Rz 4116a/4127b; form L 1d 2025). false: part of the Betriebsausgaben already.
   */
  specialExpense: boolean;
}

export type WorkplaceKind = "big" | "small" | "none";

export interface WorkplaceResult {
  kind: WorkplaceKind;
  months: number;
  amountCents: number;
  furnitureCents: number;
  reason: string;
  /** false: an answer is missing, `kind` is the cautious assumption */
  final: boolean;
}

/** An asset of the year without an allowance that could have one, with what it would bring. */
export interface AllowanceSuggestion {
  assetId: number;
  number: string;
  name: string;
  costCents: number;
  /** null = not possible */
  ifbCents: number | null;
  /** extra investitionsbedingter GFB at today's profit; null = not possible */
  gfbCents: number | null;
}

export interface YearEndReport {
  supported: true;
  year: number;
  method: ProfitMethod;
  /** no profitMethod answered: actual costs as the default */
  methodIsDefault: boolean;
  businessMonths: number;
  /** Wirtschaftsjahr for the form */
  businessFrom: string;
  businessTo: string;
  /** the outcome of the chosen method: what goes on the E 1a */
  result: MethodOutcome;
  /** „Auf den Grundfreibetrag wird verzichtet“ */
  basicAllowanceWaived: boolean;
  workplace: WorkplaceResult;
  recaptures: Recapture[];
  suggestions: AllowanceSuggestion[];
  /** null = nothing booked */
  taxAdvice: TaxAdvice | null;
  /** nesev's turnover of the previous year; `partialFrom`: its records only start then. Null = none, or not loaded */
  previousTurnover: { cents: number; partialFrom: string | null } | null;
  questions: YearEndQuestion[];
  /** what has to be done by hand because nesev can't (German); the figures aren't ready for the form until then */
  blockers: string[];
  /** no open question of scope e1a and no blocker */
  complete: boolean;
  warnings: string[];
  /** all methods, the chosen one included */
  comparison: MethodOutcome[];
}

export interface YearEndUnsupported {
  supported: false;
  year: number;
  reason: string;
}
export type YearEndResult = YearEndReport | YearEndUnsupported;

const INCOME_KZ = new Set(["9040", "9060"]);
const row = (kz: string, amountCents: number, note?: string): YearEndRow => ({ kz, label: E1A_LABELS[kz] ?? kz, amountCents, ...(note ? { note } : {}) });
const sum = (rows: readonly { amountCents: number }[]) => rows.reduce((t, r) => t + r.amountCents, 0);
const rate = (cents: number, bp: number) => roundHalfAwayFromZero((cents * bp) / BP_SCALE);
const byKz = (a: YearEndRow, b: YearEndRow) => (a.kz ?? "").localeCompare(b.kz ?? "");

// ── Building blocks (exported for tests and the UI) ─────────────────────────────

/** Calendar months the business ran in, each started month in full. */
export function businessPeriod(year: number, a: TaxYearAnswers): { from: string; to: string; months: number } {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  let from = start;
  let to = end;
  if (a.wholeYear === false) {
    if (a.businessFrom && a.businessFrom > start && a.businessFrom <= end) from = a.businessFrom;
    if (a.businessTo && a.businessTo < end && a.businessTo >= from) to = a.businessTo;
  }
  return { from, to, months: Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1 };
}

export function workplaceAllowance(p: TaxYearParams, a: TaxYearAnswers, businessMonths: number): { result: WorkplaceResult; questions: YearEndQuestion[] } {
  const none = (reason: string): { result: WorkplaceResult; questions: YearEndQuestion[] } => ({
    result: { kind: "none", months: 0, amountCents: 0, furnitureCents: 0, reason, final: true },
    questions: [],
  });
  const ask = (field: keyof TaxYearAnswers, text: string, result?: WorkplaceResult) => ({
    result: result ?? { ...none("Noch nicht beantwortet, daher vorerst kein Arbeitsplatzpauschale.").result, final: false },
    questions: [{ field, text, scope: "e1a" as const }],
  });
  if (a.worksAtHome === false) return none("Du arbeitest nicht zu Hause oder hast keine Wohnkosten.");
  if (a.claimsStudy === true) return none("Mit einem steuerlichen Arbeitszimmer steht kein Arbeitsplatzpauschale zu.");
  if (a.otherBusinessRoom === "all") return none("Für deine Selbständigkeit steht dir ein anderer Raum zur Verfügung.");
  if (a.worksAtHome === undefined) return ask("worksAtHome", "Arbeitest du für deine Selbständigkeit zu Hause und trägst du dort Wohnkosten?");
  if (a.claimsStudy === undefined) return ask("claimsStudy", "Setzt du ein steuerliches Arbeitszimmer ab?");
  if (a.otherBusinessRoom === undefined) return ask("otherBusinessRoom", "Steht dir für deine Selbständigkeit ein Raum außerhalb der Wohnung zur Verfügung?");
  if (a.otherBusinessRoom === "part" && a.workplaceMonths === undefined)
    return ask("workplaceMonths", "In wie vielen Monaten hattest du für die Selbständigkeit keinen anderen Raum?");

  const months = a.otherBusinessRoom === "part" ? Math.min(a.workplaceMonths!, businessMonths) : businessMonths;
  if (months === 0) return none("In keinem Monat waren die Voraussetzungen erfüllt.");
  const make = (kind: "big" | "small", reason: string, final = true): WorkplaceResult => ({
    kind,
    months,
    amountCents: roundHalfAwayFromZero(((kind === "big" ? p.workplace.bigCents : p.workplace.smallCents) * months) / 12),
    furnitureCents: kind === "small" ? Math.min(a.furnitureCents ?? 0, p.workplace.furnitureCents) : 0,
    reason: months < 12 ? `${reason} Anteilig für ${months} von 12 Monaten.` : reason,
    final,
  });
  const limit = formatCents(p.workplace.otherIncomeLimitCents);
  if (a.otherJobWorkplace === undefined)
    return ask("otherJobWorkplace", "Hattest du daneben eine andere Erwerbstätigkeit mit einem Arbeitsplatz außerhalb der Wohnung?", make("small", "Vorläufig das kleine Pauschale, bis die Fragen beantwortet sind.", false));
  if (a.otherJobWorkplace === false) return { result: make("big", "Keine andere Erwerbstätigkeit mit einem Arbeitsplatz außerhalb der Wohnung."), questions: [] };
  if (a.otherJobIncomeCents === undefined)
    return ask("otherJobIncomeCents", `Wie hoch waren die Einkünfte aus dieser anderen Tätigkeit im ganzen Jahr (Grenze ${limit})?`, make("small", "Vorläufig das kleine Pauschale, bis die Einkünfte eingetragen sind.", false));
  const income = formatCents(a.otherJobIncomeCents);
  return {
    result:
      a.otherJobIncomeCents > p.workplace.otherIncomeLimitCents
        ? make("small", `Andere Einkünfte mit Arbeitsplatz außerhalb der Wohnung (${income}) liegen über ${limit}.`)
        : make("big", `Andere Einkünfte mit Arbeitsplatz außerhalb der Wohnung (${income}) liegen nicht über ${limit}.`),
    questions: [],
  };
}

/**
 * Grundfreibetrag and the room for the investitionsbedingter Gewinnfreibetrag at a profit (both 0 on a loss). Rounded
 * down to the cent: the BMF refuses more than the unrounded percentage ("Prüfungen Jahreserklärung" p. 38 and 41).
 */
export function profitAllowance(p: TaxYearParams, profitCents: number): { basicCents: number; investmentRoomCents: number } {
  const [basic, ...rest] = p.profitTiers;
  let left = Math.max(0, profitCents);
  const take = (width: number) => {
    const part = Math.min(left, width);
    left -= part;
    return part;
  };
  // the sum over the tiers is rounded, not each tier; cents × basis points are whole numbers, so nothing is lost before
  const basicCents = Math.floor((take(basic.widthCents) * basic.rateBp) / BP_SCALE);
  const investmentRoomCents = Math.floor(rest.reduce((t, tier) => t + take(tier.widthCents) * tier.rateBp, 0) / BP_SCALE);
  return { basicCents, investmentRoomCents };
}

/** First year in which a flat rate may be used again after leaving it voluntarily; null = no lock. */
function lockedUntil(year: number, lastUsed: number | undefined, lockYears: number): number | null {
  if (lastUsed === undefined || lastUsed >= year - 1) return null; // still in use last year: no change happened yet
  const again = lastUsed + lockYears + 1;
  return again > year ? again : null;
}

const lastYearWith = (method: ProfitMethod, answered: number | undefined, ctx: YearEndContext, year: number) => {
  const years = ctx.earlierMethods.filter((m) => m.method === method && m.year < year).map((m) => m.year);
  if (answered !== undefined && answered < year) years.push(answered);
  return years.length ? Math.max(...years) : undefined;
};

// ── Calculation ─────────────────────────────────────────────────────────────────

export function computeYearEnd(input: YearEndInput): YearEndResult {
  const { ear, answers: a, context: ctx } = input;
  const year = ear.year;
  const p = taxParams(year);
  if (!p) return { supported: false, year, reason: unsupportedYearMessage(year) };

  const questions: YearEndQuestion[] = [];
  const warnings: string[] = [];
  const blockers: string[] = [];
  const ask = (field: keyof TaxYearAnswers, scope: YearEndQuestion["scope"], text: string) => questions.push({ field, scope, text });

  // General data of the form
  if (a.incomeType === undefined) ask("incomeType", "e1a", "Ist deine Tätigkeit freiberuflich (§ 22) oder gewerblich (§ 23)?");
  const branchProblem = a.branchCode === undefined ? "Welche Branchenkennzahl hat dein Betrieb?" : branchCodeProblem(a.branchCode);
  if (branchProblem) ask("branchCode", "e1a", branchProblem);
  const branchCode = branchProblem ? undefined : a.branchCode;
  if (a.wholeYear === undefined) ask("wholeYear", "e1a", `Lief dein Betrieb das ganze Jahr ${year}?`);
  if (a.wholeYear === false && !a.businessFrom && !a.businessTo) ask("businessFrom", "e1a", "Wann hat dein Betrieb begonnen oder geendet?");
  if (a.employers === undefined) ask("employers", "e1", "Von wie vielen österreichischen Arbeitgebern hast du Lohn bekommen?");
  if (a.hasSeveralBusinesses) warnings.push("Mehrere Betriebe: nesev rechnet mit einem einzigen. Grundfreibetrag, Arbeitsplatzpauschale und Investitionsfreibetrag müssen auf die Betriebe aufgeteilt werden.");
  const period = businessPeriod(year, a);

  const place = workplaceAllowance(p, a, period.months);
  questions.push(...place.questions);
  const workplace = place.result;

  // EAR by Kennzahl and category
  const kz = new Map(ear.e1a.map((r) => [r.kz, r.amountCents]));
  const cat = (key: string) => sum(ear.groups.flatMap((g) => g.categories).filter((c) => c.key === key));
  const revenueCents = kz.get("9040") ?? 0;
  const saleCents = kz.get("9060") ?? 0;
  const income = [row("9040", revenueCents), ...(saleCents ? [row("9060", saleCents)] : [])];
  const totalIncome = sum(income);

  const transitCents = a.transitPassCents ? rate(a.transitPassCents, 5000) : 0;
  const placeRows: YearEndRow[] = [];
  if (workplace.amountCents) placeRows.push(row(workplace.kind === "big" ? "9217" : "9215", workplace.amountCents, workplace.reason));
  const transitRows = transitCents ? [row("9165", transitCents, `50 % von ${formatCents(a.transitPassCents!)}`)] : [];

  const housing = (["miete", "betriebskosten"] as const).filter((key) => cat(key) > 0);
  if (workplace.kind !== "none" && housing.length)
    warnings.push(`Unter ${housing.map((key) => `„${categoryLabel(key)}“`).join(" und ")} sind ${formatCents(housing.reduce((t, key) => t + cat(key), 0))} gebucht. Kosten der eigenen Wohnung (Miete, Strom, Heizung) deckt das Arbeitsplatzpauschale ab; sie dürfen nicht zusätzlich als Ausgabe gebucht sein.`);
  if (workplace.kind === "big" && a.furnitureCents) warnings.push("Ergonomisches Mobiliar ist nur neben dem kleinen Arbeitsplatzpauschale absetzbar und wird nicht berücksichtigt.");
  if (workplace.furnitureCents)
    warnings.push(`Ergonomisches Mobiliar (${formatCents(workplace.furnitureCents)}): Der Kauf darf nicht zusätzlich als Ausgabe oder Anlage erfasst sein, auch nicht als Werbungskosten bei der Anstellung.`);
  if (workplace.kind === "small" && (a.furnitureCents ?? 0) > p.workplace.furnitureCents)
    warnings.push(`Ergonomisches Mobiliar: Vom Betrag über ${formatCents(p.workplace.furnitureCents)} bleiben ${formatCents(a.furnitureCents! - p.workplace.furnitureCents)} als Überhang für das nächste Jahr.`);
  if (transitCents) warnings.push("Öffi-Karte: Die Kosten dürfen nicht zusätzlich als Reisekosten gebucht sein.");

  // Allowances to be taxed again: disposal within four years
  const recaptures: Recapture[] = [];
  for (const x of input.assets) {
    if (!recapturedIn(x, year)) continue;
    const exempt = a.forceMajeureAssetIds?.includes(x.id) ?? false;
    const kind = x.allowance === "gfb" ? "gfb" : "ifb";
    recaptures.push({
      assetId: x.id,
      number: x.number,
      name: x.name,
      kind,
      disposalDate: x.disposalDate!,
      retentionEnd: retentionEnd(x.acquisitionDate),
      amountCents: input.claimedEarlier.get(x.id) ?? null,
      exempt,
    });
    if (x.disposalKind === "scrapped" && !exempt && !a.ordinaryDisposalAssetIds?.includes(x.id))
      ask("forceMajeureAssetIds", "e1a", `${x.number} ${x.name}: Ist die Anlage durch höhere Gewalt oder einen behördlichen Eingriff ausgeschieden?`);
  }
  /** `total`: the answer, for all assets of the kind together (also those whose amount nesev knows) */
  const recaptured = (kind: "ifb" | "gfb", total: number | undefined): number => {
    const due = recaptures.filter((r) => r.kind === kind && !r.exempt);
    const name = kind === "ifb" ? "Investitionsfreibetrag" : "Gewinnfreibetrag";
    const unknown = due.filter((r) => r.amountCents === null);
    const known = due.filter((r) => r.amountCents !== null);
    const knownCents = known.reduce((t, r) => t + r.amountCents!, 0);
    const list = (rows: Recapture[], text: (r: Recapture) => string) => rows.map(text).join(", ");
    const asset = (r: Recapture) => `${r.number} ${r.name}`;
    if (total !== undefined) {
      if (unknown.length && total < knownCents)
        warnings.push(`Nachzuversteuernder ${name}: Eingetragen sind ${formatCents(total)}, aber allein für ${list(known, asset)} sind es laut nesev ${formatCents(knownCents)}. Der Betrag muss die Summe für alle Anlagen sein.`);
      if (due.length) return total;
      warnings.push(`Beim ${name} ist ein abweichender Betrag von ${formatCents(total)} eingetragen, aber ${year} wird keiner nachversteuert. Er bleibt ohne Wirkung und kann gelöscht werden.`);
      return 0;
    }
    if (unknown.length)
      ask(
        kind === "ifb" ? "recaptureIfbCents" : "recaptureGfbCents",
        "e1a",
        due.length === 1
          ? `${asset(due[0]!)}: Welcher ${name} wurde dafür geltend gemacht? nesev kann ihn für das Anschaffungsjahr nicht berechnen.`
          : `Wie viel ${name} wurde für ${list(due, asset)} insgesamt geltend gemacht? Für ${list(unknown, asset)} kann nesev ihn nicht berechnen.${known.length ? ` Die Summe muss auch enthalten: ${list(known, (r) => `${r.number} ${formatCents(r.amountCents!)}`)}.` : ""}`,
      );
    return knownCents;
  };
  const ifbBack = recaptured("ifb", a.recaptureIfbCents);
  const gfbBack = recaptured("gfb", a.recaptureGfbCents);
  const backRows = ifbBack ? [row("9337", ifbBack, "Vor Ablauf von vier Jahren ausgeschieden")] : [];

  // Assets acquired in the year
  const acquired = input.assets.filter((x) => Number(x.acquisitionDate.slice(0, 4)) === year);
  const claimable = acquired.filter((x) => {
    if (x.allowance === "none") return false;
    const problems = allowanceProblems(x, x.allowance);
    if (problems.length) warnings.push(`${x.number} ${x.name}: ${ALLOWANCE_LABELS[x.allowance]} nicht berücksichtigt. ${problems.join(" ")}`);
    else if (x.disposalDate && Number(x.disposalDate.slice(0, 4)) === year) warnings.push(`${x.number} ${x.name}: im selben Jahr wieder ausgeschieden, daher kein Freibetrag.`);
    else return true;
    return false;
  });

  /** IFB per asset, highest rate first up to the cost cap (§ 11 Abs 1 Z 2). */
  const ifbOf = (): AssetAllowance[] => {
    let room = Math.floor((p.investmentCostCapCents * period.months) / 12);
    return claimable
      .filter((x) => x.allowance !== "gfb")
      .map((x) => ({ x, r: ifbRate(x.acquisitionDate, x.allowance === "ifb_eco")! }))
      .sort((m, n) => n.r.rateBp - m.r.rateBp || m.x.acquisitionDate.localeCompare(n.x.acquisitionDate) || m.x.id - n.x.id)
      .map(({ x, r }) => {
        const cost = Math.min(x.costCents, room);
        room -= cost;
        return assetAllowance(x, r.kz, r.rateBp, ifbAmount(cost, r.rateBp));
      });
  };
  const ifb = ifbOf();
  for (const x of ifb)
    if (x.costCents > CAR_COST_CAP_CENTS)
      warnings.push(`${x.number} ${x.name}: Ist das ein Auto, zählt der Investitionsfreibetrag nur von höchstens ${formatCents(CAR_COST_CAP_CENTS)} der Kosten. nesev kennt die Art der Anlage nicht und rechnet mit ${formatCents(x.costCents)}; KZ ${x.kz} dann von Hand kürzen.`);
  if (sum(claimable.filter((x) => x.allowance !== "gfb").map((x) => ({ amountCents: x.costCents }))) > Math.floor((p.investmentCostCapCents * Math.min(period.months, p.raisedIfbMonths)) / 12) && ifb.length)
    warnings.push("Die Anschaffungskosten für den Investitionsfreibetrag sind so hoch, dass der (anteilige) Höchstbetrag eine Rolle spielt: bitte mit einer Steuerberatung prüfen.");

  /** Section 5 and the Gewinnfreibetrag on top of section 4. */
  const finish = (
    base: Pick<MethodOutcome, "key" | "method" | "label" | "form" | "income" | "expenses" | "eligible" | "reasons">,
    corrections: YearEndRow[],
    investments: boolean,
  ): MethodOutcome => {
    const profitCents = sum(base.income) - sum(base.expenses);
    const correctedProfitCents = profitCents + sum(corrections);
    const { basicCents, investmentRoomCents } = profitAllowance(p, correctedProfitCents);
    const allowances: YearEndRow[] = [];
    const basic = a.waiveBasicAllowance ? 0 : basicCents;
    if (basic) allowances.push(row("9221", basic, `${formatBp(p.profitTiers[0].rateBp)} von höchstens ${formatCents(p.profitTiers[0].widthCents)} Gewinn`));
    // GFB per asset: earliest acquisition first, so the part used is the one whose four years end first
    let room = investments ? investmentRoomCents : 0;
    const gfb = !investments
      ? []
      : claimable
          .filter((x) => x.allowance === "gfb")
          .sort((m, n) => m.acquisitionDate.localeCompare(n.acquisitionDate) || m.id - n.id)
          .map((x) => {
            const used = Math.min(x.costCents, room);
            room -= used;
            return assetAllowance(x, "9227", null, used);
          });
    if (sum(gfb)) allowances.push(row("9227", sum(gfb), `gedeckt durch ${gfb.filter((g) => g.amountCents).map((g) => g.number).join(", ")}`));
    if (gfbBack) allowances.push(row("9234", gfbBack, "Vor Ablauf von vier Jahren ausgeschieden"));
    return {
      ...base,
      profitCents,
      corrections: corrections.sort(byKz),
      correctedProfitCents,
      allowances,
      taxProfitCents: correctedProfitCents - basic - sum(gfb) + gfbBack,
      assetAllowances: investments ? [...ifb, ...gfb] : [],
    };
  };

  // 1. actual costs
  const ifbByKz = new Map<string, number>();
  for (const x of ifb) ifbByKz.set(x.kz, (ifbByKz.get(x.kz) ?? 0) + x.amountCents);
  const actual = finish(
    {
      key: "actual",
      method: "actual",
      label: PROFIT_METHOD_LABELS.actual,
      form: "E1a",
      income,
      expenses: [
        ...ear.e1a.filter((r) => !INCOME_KZ.has(r.kz)).map((r) => row(r.kz, r.amountCents)),
        ...placeRows,
        ...(workplace.furnitureCents ? [row("9216", workplace.furnitureCents)] : []),
        ...transitRows,
      ].sort(byKz),
      eligible: true,
      reasons: ["Immer möglich."],
    },
    [
      ...[...ifbByKz].filter(([, v]) => v).map(([k, v]) => row(k, -v, ifb.filter((x) => x.kz === k && x.amountCents).map((x) => x.number).join(", "))),
      ...backRows,
      ...ear.corrections.map((c) => row(c.kz, c.amountCents, c.note)),
    ],
    true,
  );

  // 2. flat rates
  const travelCents = Math.min(a.reimbursedTravelCents ?? 0, Math.max(0, totalIncome));
  const travelRows = travelCents ? [row("9160", travelCents, "Nur Reisekosten, die in gleicher Höhe ersetzt wurden")] : [];
  if ((a.reimbursedTravelCents ?? 0) > cat("reise") + cat("kfz") + cat("kfz_leasing"))
    warnings.push("Die ersetzten Reisekosten sind höher als die gebuchten Reise- und Kfz-Kosten. Bitte prüfen.");
  const subcontractors = cat("fremdleistungen");
  const direct = Math.min(a.directSubcontractorCents ?? 0, Math.max(0, subcontractors));
  if ((a.directSubcontractorCents ?? 0) > subcontractors) warnings.push(`Von den Fremdleistungen können höchstens die gebuchten ${formatCents(subcontractors)} zusätzlich zur Pauschale zählen.`);
  const chosen: ProfitMethod = a.profitMethod ?? "actual";
  // KZ 9275 is only for actual costs; it excludes 9215–9217, and its costs may be in no other KZ (E 2 Anm. 41)
  if (a.claimsStudy && a.worksAtHome !== false) {
    if (chosen === "actual")
      blockers.push(
        "Arbeitszimmer: nesev füllt KZ 9275 nicht aus. Trag die Kosten dort von Hand ein und zieh sie aus den anderen Kennzahlen heraus, in denen sie gebucht sind (z. B. Miete, AfA, Energie). Gewinn und Freibeträge ändern sich dadurch nicht automatisch mit.",
      );
    else warnings.push("Arbeitszimmer: Die Kosten sind mit der Pauschale abgegolten, KZ 9275 bleibt leer.");
  }
  const adviceCents = cat("beratung");
  const taxAdvice: TaxAdvice | null =
    adviceCents > 0
      ? { bookedCents: adviceCents, amountCents: a.taxAdviceCents === undefined ? null : Math.min(a.taxAdviceCents, adviceCents), specialExpense: chosen !== "actual" }
      : null;
  if (taxAdvice?.specialExpense && taxAdvice.amountCents === null)
    ask("taxAdviceCents", "e1", `Wie viel der gebuchten Steuer- und Rechtsberatung (${formatCents(adviceCents)}) war Steuerberatung? Bei einer Pauschalierung ist sie eine Sonderausgabe.`);
  const flatScope = (m: ProfitMethod) => (chosen === m ? ("e1a" as const) : ("compare" as const));
  if (subcontractors > 0 && a.directSubcontractorCents === undefined)
    ask("directSubcontractorCents", flatScope("basis"), `Wie viel der Fremdleistungen (${formatCents(subcontractors)}) ging direkt in deine Leistungen an Kunden ein?`);

  const svsCents = kz.get("9225") ?? 0;
  const basisOutcome = (variant: "standard" | "reduced"): MethodOutcome => {
    const { rateBp, capCents } = p.basis[variant];
    const base = Math.max(0, revenueCents - travelCents);
    const flat = Math.min(rate(base, rateBp), capCents);
    const expenses = [
      ...(kz.get("9100") ? [row("9100", kz.get("9100")!)] : []),
      ...(direct ? [row("9110", direct, "Nur Fremdlöhne, die unmittelbar in deine Leistungen eingehen")] : []),
      ...(kz.get("9120") ? [row("9120", kz.get("9120")!)] : []),
      ...travelRows,
      ...transitRows,
      ...placeRows,
      ...(svsCents ? [row("9225", svsCents)] : []),
      row("9259", flat, `${formatBp(rateBp)} von ${formatCents(base)}, höchstens ${formatCents(capCents)}`),
    ].sort(byKz);
    const check = ctx ? basisEligibility(year, p, a, ctx) : { eligible: null, reasons: [] };
    return finish(
      { key: `basis_${variant}`, method: "basis", label: `${PROFIT_METHOD_LABELS.basis} (${formatBp(rateBp)})`, form: "E1a", income, expenses, ...check },
      [...backRows],
      false,
    );
  };
  const smallOutcome = (variant: "standard" | "service"): MethodOutcome => {
    const { rateBp, capCents } = p.small[variant];
    const base = Math.max(0, totalIncome - travelCents);
    const plain = (rows: YearEndRow[]) => rows.map((r) => ({ ...r, kz: null }));
    const check = ctx ? smallEligibility(year, p, a, ctx) : { eligible: null, reasons: [] };
    return finish(
      {
        key: `small_${variant}`,
        method: "kleinunternehmer",
        label: `${PROFIT_METHOD_LABELS.kleinunternehmer} (${formatBp(rateBp)})`,
        form: "E1a-K",
        income: plain(income),
        expenses: [
          { kz: null, label: "Pauschale Betriebsausgaben", amountCents: Math.min(rate(base, rateBp), capCents), note: `${formatBp(rateBp)} von ${formatCents(base)}, höchstens ${formatCents(capCents)}` },
          ...plain([...travelRows, ...transitRows, ...placeRows, ...(svsCents ? [row("9225", svsCents)] : [])]),
        ],
        ...check,
      },
      plain(backRows),
      false,
    );
  };

  const basisVariants = (a.basisRate ? [a.basisRate] : (["standard", "reduced"] as const)).map(basisOutcome);
  if (!a.basisRate) ask("basisRate", flatScope("basis"), `Gilt für dich der Satz von ${formatBp(p.basis.standard.rateBp)} oder von ${formatBp(p.basis.reduced.rateBp)}?`);
  const smallRates: ("standard" | "service")[] = branchCode === undefined ? ["standard", "service"] : [isServiceBranch(branchCode, year) ? "service" : "standard"];
  const smallVariants = smallRates.map(smallOutcome);
  const comparison = [actual, ...basisVariants, ...smallVariants];

  // unanswered rate: the cautious variant (lower flat rate)
  const result = chosen === "actual" ? actual : chosen === "basis" ? basisVariants.at(-1)! : smallVariants.at(-1)!;
  const nesevTurnover = ctx && nesevPreviousTurnover(year, ctx);
  if (ctx && a.previousTurnoverCents === undefined && [...basisVariants, ...smallVariants].some((v) => v.eligible === null))
    ask(
      "previousTurnoverCents",
      chosen === "actual" ? "compare" : "e1a",
      nesevTurnover?.partialFrom
        ? `nesev hat erst ab ${formatDate(nesevTurnover.partialFrom)} Daten. War dein ganzer Umsatz ${year - 1} (netto) ${formatCents(nesevTurnover.cents)}?`
        : `Wie hoch war dein Umsatz ${year - 1} (netto)?`,
    );
  if (!a.basisRate)
    for (const v of basisVariants) {
      v.eligible &&= null; // only one of the two rates applies
      v.reasons.push("Nur, wenn dieser Satz für deine Tätigkeit gilt.");
    }
  if (chosen !== "actual") {
    if (result.eligible === false) warnings.push(`${result.label} ist gewählt, aber nicht zulässig: ${result.reasons.join(" ")}`);
    if (claimable.length) warnings.push("Bei einer Pauschalierung stehen Investitionsfreibetrag und investitionsbedingter Gewinnfreibetrag nicht zu; die Auswahl bei den Anlagen bleibt ohne Wirkung.");
    if (workplace.furnitureCents) warnings.push("Ergonomisches Mobiliar ist bei einer Pauschalierung nicht zusätzlich absetzbar.");
  } else {
    for (const g of actual.assetAllowances)
      if (g.allowance === "gfb" && g.amountCents < g.costCents)
        warnings.push(
          g.amountCents
            ? `${g.number} ${g.name}: Der Gewinn reicht nur für ${formatCents(g.amountCents)} von ${formatCents(g.costCents)} Gewinnfreibetrag.`
            : `${g.number} ${g.name}: Der gewählte Gewinnfreibetrag wirkt nicht, weil dafür kein Gewinn über ${formatCents(p.profitTiers[0].widthCents)} übrig ist. Der Investitionsfreibetrag wirkt auch darunter.`,
        );
  }
  if (chosen === "actual" && ctx) {
    for (const [method, label, lock] of [
      ["basis", PROFIT_METHOD_LABELS.basis, p.basis.lockYears],
      ["kleinunternehmer", PROFIT_METHOD_LABELS.kleinunternehmer, p.small.lockYears],
    ] as const)
      if (ctx.earlierMethods.some((m) => m.year === year - 1 && m.method === method))
        warnings.push(`${year - 1} hattest du die ${label}. Wechselst du freiwillig zu den tatsächlichen Ausgaben, ist sie erst ab ${year + lock} wieder möglich.`);
  }
  if (result.form === "E1a-K") warnings.push("Die Kleinunternehmerpauschalierung braucht das Formular E 1a-K. nesev rechnet sie nur zum Vergleich und erstellt dieses Formular nicht.");
  if (a.waiveBasicAllowance) warnings.push("Du verzichtest auf den Grundfreibetrag. Das ist nur in seltenen Fällen sinnvoll.");

  // What the assets without an allowance could bring with actual costs
  const roomLeft = profitAllowance(p, actual.correctedProfitCents).investmentRoomCents - sum(actual.assetAllowances.filter((x) => x.allowance === "gfb"));
  const suggestions = acquired
    .filter((x) => x.allowance === "none" && !(x.disposalDate && Number(x.disposalDate.slice(0, 4)) === year))
    .map((x): AllowanceSuggestion => {
      const r = ifbRate(x.acquisitionDate, false);
      return {
        assetId: x.id,
        number: x.number,
        name: x.name,
        costCents: x.costCents,
        ifbCents: r && !allowanceProblems(x, "ifb").length ? ifbAmount(x.costCents, r.rateBp) : null,
        gfbCents: allowanceProblems(x, "gfb").length ? null : Math.min(x.costCents, Math.max(0, roomLeft)),
      };
    })
    .filter((s) => s.ifbCents !== null || s.gfbCents !== null);

  return {
    supported: true,
    year,
    method: chosen,
    methodIsDefault: a.profitMethod === undefined,
    businessMonths: period.months,
    businessFrom: period.from,
    businessTo: period.to,
    result,
    basicAllowanceWaived: a.waiveBasicAllowance ?? false,
    workplace,
    recaptures,
    suggestions,
    taxAdvice,
    previousTurnover: nesevTurnover,
    questions,
    blockers,
    complete: blockers.length === 0 && questions.every((q) => q.scope !== "e1a"),
    warnings,
    comparison,
  };
}

function assetAllowance(x: YearEndAsset, kz: string, rateBp: number | null, amountCents: number): AssetAllowance {
  return {
    assetId: x.id,
    number: x.number,
    name: x.name,
    allowance: x.allowance as Exclude<Allowance, "none">,
    kz,
    costCents: x.costCents,
    rateBp,
    amountCents,
    retentionEnd: retentionEnd(x.acquisitionDate),
  };
}

/** Answered, from nesev's data, or 0 for a business that only started this year; null = unknown. */
function previousTurnover(year: number, a: TaxYearAnswers, ctx: YearEndContext): number | null {
  const started = a.wholeYear === false && !!a.businessFrom && a.businessFrom > `${year}-01-01`;
  return a.previousTurnoverCents ?? ctx.previousTurnoverCents ?? (started ? 0 : null);
}

/** nesev's own figure, and from when its records are if they don't cover the whole previous year. */
function nesevPreviousTurnover(year: number, ctx: YearEndContext): YearEndReport["previousTurnover"] {
  if (ctx.previousTurnoverCents === null) return null;
  const partial = ctx.dataFrom !== null && ctx.dataFrom > `${year - 1}-01-01` && ctx.dataFrom <= `${year - 1}-12-31`;
  return { cents: ctx.previousTurnoverCents, partialFrom: partial ? ctx.dataFrom : null };
}

/** How the turnover of the previous year is known: "" when entered; `open` = nesev's figure may be only a part. */
function turnoverSource(year: number, a: TaxYearAnswers, ctx: YearEndContext): { hint: string; open: boolean } {
  if (a.previousTurnoverCents !== undefined) return { hint: "", open: false };
  const known = nesevPreviousTurnover(year, ctx);
  return { hint: known ? " laut nesev, falls vollständig" : "", open: !!known?.partialFrom };
}

type Eligibility = Pick<MethodOutcome, "eligible" | "reasons">;

/** § 17 Abs 2 Z 2 (turnover of the previous business year) and Abs 3 (five years after a voluntary exit). */
function basisEligibility(year: number, p: TaxYearParams, a: TaxYearAnswers, ctx: YearEndContext): Eligibility {
  const previous = previousTurnover(year, a, ctx);
  const again = lockedUntil(year, lastYearWith("basis", a.leftBasisYear, ctx, year), p.basis.lockYears);
  const limit = formatCents(p.basis.turnoverLimitCents);
  const reasons: string[] = [];
  const source = turnoverSource(year, a, ctx);
  let eligible: boolean | null = true;
  if (previous === null) {
    eligible = null;
    reasons.push(`Nur wenn der Umsatz ${year - 1} nicht über ${limit} lag; nesev kennt ihn nicht.`);
  } else if (previous > p.basis.turnoverLimitCents) {
    eligible = false;
    reasons.push(`Der Umsatz ${year - 1} (${formatCents(previous)}) liegt über ${limit}.`);
  } else {
    if (source.open) eligible = null;
    reasons.push(`Der Umsatz ${year - 1} (${formatCents(previous)}${source.hint}) liegt nicht über ${limit}.${source.open ? " Bitte bestätigen." : ""}`);
  }
  if (again) {
    eligible = false;
    reasons.push(`Nach dem freiwilligen Ausstieg erst wieder ab ${again} möglich.`);
  }
  return { eligible, reasons };
}

/** § 17 Abs 3a Z 2 and 9; EStR 2000 Rz 4139ec (draft 2025). */
function smallEligibility(year: number, p: TaxYearParams, a: TaxYearAnswers, ctx: YearEndContext): Eligibility {
  const { currentCents, previousCents } = ctx.smallBusinessTurnover;
  const again = lockedUntil(year, lastYearWith("kleinunternehmer", a.leftSmallYear, ctx, year), p.small.lockYears);
  const known = previousTurnover(year, a, ctx) !== null || previousCents > 0;
  const previous = a.previousTurnoverCents ?? previousCents;
  const reasons: string[] = [];
  let eligible: boolean | null = true;
  const no = (reason: string) => {
    eligible = false;
    reasons.push(reason);
  };
  if (previous > p.small.turnoverLimitCents) no(`Der Umsatz ${year - 1} (${formatCents(previous)}) liegt über der Kleinunternehmergrenze von ${formatCents(p.small.turnoverLimitCents)}.`);
  if (currentCents > p.small.toleranceCents) no(`Der Umsatz ${year} (${formatCents(currentCents)}) liegt über ${formatCents(p.small.toleranceCents)}.`);
  if (again) no(`Nach dem freiwilligen Ausstieg erst wieder ab ${again} möglich.`);
  if (eligible && !known) {
    eligible = null;
    reasons.push(`Nur wenn der Umsatz ${year - 1} nicht über ${formatCents(p.small.turnoverLimitCents)} lag; nesev kennt ihn nicht.`);
  } else if (eligible) {
    const source = turnoverSource(year, a, ctx);
    if (source.open) eligible = null;
    reasons.push(currentCents > p.small.turnoverLimitCents
        ? `Der Umsatz ${year} (${formatCents(currentCents)}) liegt über der Kleinunternehmergrenze von ${formatCents(p.small.turnoverLimitCents)}, aber noch in der Toleranz bis ${formatCents(p.small.toleranceCents)}. Im Folgejahr ist die Pauschalierung damit nicht möglich.`
        : `Die Umsätze liegen innerhalb der Kleinunternehmergrenze von ${formatCents(p.small.turnoverLimitCents)}.`);
    if (source.hint) reasons.push(`Umsatz ${year - 1}: ${formatCents(previous)}${source.hint}.${source.open ? " Bitte bestätigen." : ""}`);
  }
  return { eligible, reasons };
}

/** Vorsteuerpauschale (§ 14 Abs 1 Z 1 UStG) next to the actual Vorsteuer: information only, nesev always uses the latter. */
export interface InputVatComparison {
  /** domestic turnover without asset sales */
  turnoverCents: number;
  flatCents: number;
  /** still deductible besides the flat rate: assets, goods, direct subcontractors (lit. a–c) */
  separateCents: number;
  actualCents: number;
  rateBp: number;
  capCents: number;
}

export function compareInputVat(p: TaxYearParams, v: { turnoverCents: number; actualCents: number; separateCents: number }): InputVatComparison {
  return { ...v, ...p.inputVat, flatCents: Math.min(rate(Math.max(0, v.turnoverCents), p.inputVat.rateBp), p.inputVat.capCents) };
}

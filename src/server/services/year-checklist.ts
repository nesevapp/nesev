import { and, asc, between, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { afaForYear, formatAssetNumber } from "../../shared/assets";
import { formatOriginal, isEuroMissing, originalAmountOf } from "../../shared/currency";
import { formatDate, todayIso } from "../../shared/dates";
import { DOCUMENT_TYPE_LABELS } from "../../shared/documents";
import { categoryLabel, isExpenseIncomplete, isForeignVatSuspect } from "../../shared/expenses";
import { formatCents } from "../../shared/money";
import { openE1Gates } from "../../shared/e1";
import type { E1aResult } from "../../shared/e1a-report";
import { parsePeriod, periodKeyFor, periodKind, type TaxPeriod } from "../../shared/tax-report";
import { DEFAULT_TAX_STATUS, TAX_STATUS_BEGINNING } from "../../shared/tax-status";
import { ACQUISITION_THRESHOLD_CENTS, SMALL_BUSINESS_WARN_RATIO } from "../../shared/small-business";
import { isEuCountry } from "../../shared/tax";
import { taxParams } from "../../shared/tax-params";
import type { YearEndQuestion } from "../../shared/year-end";
import type { DbOrTx } from "../db/client";
import { bankTransactions, clients, documents, expenseLines, expenses, fixedAssets, recurringExpensePayments, taxFilings, taxStatusPeriods } from "../db/schema";
import { assetCreditText, assetInput, expensesWithoutAsset } from "./assets";
import { computeE1a } from "./e1a";
import { computeEar, computeZm, type EarReport, FOREIGN_VAT_TEXT, TaxData } from "./tax";
import { listExpenses } from "./expenses";
import { taxFilingStatus } from "./tax-filings";
import { loadTaxStatus } from "./tax-status";
import { computeYearEnd } from "./tax-years";
import { getAnswers } from "./tax-answers";
import { uvaPeriods } from "./u1";

// „Bereit für den Jahresabschluss?“: what is still missing in the records of a year. Read-only, nothing is corrected
// here. `todo` = the figures are wrong or incomplete until it is done, `info` = worth a look, `ok` = checked. Checks
// that have nothing to look at (no bank import, no EU customers, …) are left out instead of being shown as done.

export type ChecklistState = "ok" | "todo" | "info";

export type ChecklistTarget =
  | { kind: "expense" | "asset"; id: number }
  | { kind: "document"; id: number; docType: "invoice" | "credit_note" }
  | { kind: "uva" | "zm"; period: string }
  | { kind: "bank" | "tax-status" | "backup" | "e1a" }
  | { kind: "question"; field: YearEndQuestion["field"] };

export interface ChecklistLink {
  label: string;
  target: ChecklistTarget;
}

export interface ChecklistItem {
  key: string;
  state: ChecklistState;
  title: string;
  detail: string;
  links: ChecklistLink[];
  /** links left out (MAX_LINKS) */
  more: number;
}

export interface YearChecklist {
  year: number;
  /** nothing recorded for the year: only a hint is shown */
  empty: boolean;
  items: ChecklistItem[];
  todo: number;
}

export interface ChecklistOptions {
  today?: string;
  /** date of the newest local backup, null = none; undefined = not known, no item */
  lastBackup?: string | null;
}

const MAX_LINKS = 6;
/** The daily backup only runs while nesev is open, so a week without one is still normal. */
const BACKUP_MAX_AGE_DAYS = 7;
const DAY_MS = 86_400_000;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sum = (list: readonly { amountCents: number }[]) => list.reduce((t, x) => t + x.amountCents, 0);

export function yearChecklist(db: DbOrTx, year: number, options: ChecklistOptions = {}): YearChecklist {
  const { today = todayIso(), lastBackup } = options;
  return db.transaction((tx) => build(new TaxData(tx), year, today, lastBackup));
}

function build(data: TaxData, year: number, today: string, lastBackup: string | null | undefined): YearChecklist {
  const { db } = data;
  const [from, to] = [`${year}-01-01`, `${year}-12-31`];
  const items: ChecklistItem[] = [];
  const add = (key: string, state: ChecklistState, title: string, detail = "", links: ChecklistLink[] = []) =>
    items.push({ key, state, title, detail, links: links.slice(0, MAX_LINKS), more: Math.max(0, links.length - MAX_LINKS) });
  const done = (): YearChecklist => ({ year, empty: false, items, todo: items.filter((i) => i.state === "todo").length });

  const ear = computeEar(data, year, { sources: true });
  const expenseRows = db
    .select({ id: expenses.id, number: expenses.number, supplierName: expenses.supplierName, issueDate: expenses.issueDate, dueDate: expenses.dueDate, paidAt: expenses.paidAt, grossCents: expenses.grossCents, originalCurrency: expenses.originalCurrency, originalCents: expenses.originalCents, lineCount: sql<number>`count(${expenseLines.id})` })
    .from(expenses)
    .leftJoin(expenseLines, eq(expenseLines.expenseId, expenses.id))
    .groupBy(expenses.id)
    .orderBy(asc(expenses.issueDate), asc(expenses.id))
    .all();
  const ofYear = expenseRows.filter((e) => e.issueDate >= from && e.issueDate <= to);
  // also an expense of the year before that was paid in this one: it counts here
  const inYear = (e: { issueDate: string; paidAt: string | null }) => [e.issueDate, e.paidAt].some((d) => d && d >= from && d <= to);
  const euroMissing = expenseRows.filter((e) => isEuroMissing(e) && inYear(e));
  const docs = db
    .select({ id: documents.id, issueDate: documents.issueDate, dueDate: documents.dueDate, recurring: documents.recurringInvoiceId })
    .from(documents)
    .where(and(ne(documents.type, "offer"), ne(documents.status, "draft"), isNotNull(documents.number)))
    .all();
  const drafts = db
    .select({ id: documents.id, type: documents.type, issueDate: documents.issueDate, grossCents: documents.grossCents, clientName: clients.name })
    .from(documents)
    .leftJoin(clients, eq(clients.id, documents.clientId))
    .where(and(ne(documents.type, "offer"), eq(documents.status, "draft"), between(documents.issueDate, from, to)))
    .orderBy(asc(documents.issueDate), asc(documents.id))
    .all();
  const draftItem = () => {
    if (!drafts.length) return;
    add(
      "drafts",
      "info",
      count(drafts.length, "Entwurf ist nicht abgeschlossen", "Entwürfe sind nicht abgeschlossen"),
      "Rechnungen und Gutschriften im Entwurf zählen nirgends mit. Schließe sie ab oder lösche sie.",
      drafts.map((d) => {
        const docType = d.type === "credit_note" ? "credit_note" : "invoice";
        return { label: `${DOCUMENT_TYPE_LABELS[docType]} vom ${formatDate(d.issueDate)}, ${d.clientName ?? ""}, ${formatCents(d.grossCents)}`, target: { kind: "document", id: d.id, docType } };
      }),
    );
  };
  const booked = db
    .select({ status: bankTransactions.status, n: sql<number>`count(*)` })
    .from(bankTransactions)
    .where(sql`substr(${bankTransactions.bookingDate}, 1, 10) between ${from} and ${to}`)
    .groupBy(bankTransactions.status)
    .all();
  const activity = activeDates(ear);
  if (!ofYear.length && !euroMissing.length && !docs.some((d) => d.issueDate >= from && d.issueDate <= to) && !booked.length && !activity.length && !ear.expensesCents && !ear.incomeCents) {
    add("empty", "info", `Für ${year} ist in nesev noch nichts erfasst`, "Sobald Rechnungen oder Ausgaben da sind, prüft nesev hier, was für den Jahresabschluss fehlt.");
    draftItem();
    return { ...done(), empty: true };
  }

  const report = computeYearEnd(data, year, { ear });
  const [businessFrom, businessTo] = report.supported ? [report.businessFrom, report.businessTo] : [from, to];
  if (today <= to) add("running", "info", `${year} ist noch nicht zu Ende`, "Alle Werte sind vorläufig. Die Liste zeigt den Stand von heute.");

  // ── answers of the page ──
  if (report.supported) {
    const open = report.questions.filter((q) => q.scope === "e1a");
    if (open.length) add("questions", "todo", open.length === 1 ? "Eine Frage ist noch offen" : `${open.length} Fragen sind noch offen`, "", open.map((q) => ({ label: q.text, target: { kind: "question", field: q.field } })));
    else add("questions", "ok", "Alle Fragen zum Gewinn sind beantwortet");
    if (report.blockers.length) add("blockers", "todo", "Von Hand zu ergänzen", report.blockers.join(" "));
    // with the E 1a-K there is no E 1 view, so nothing to answer there
    const e1View = report.result.form === "E1a";
    const e1 = [
      ...report.questions.filter((q) => q.scope === "e1" && (e1View || q.field !== "employers")).map((q) => ({ field: q.field, text: q.text })),
      ...(e1View ? openE1Gates(getAnswers(db, year)) : []).map((g) => ({ field: g.field, text: g.label })),
    ];
    if (e1.length) add("questions-e1", "info", "Für die Einkommensteuererklärung noch offen", "", e1.map((q) => ({ label: q.text, target: { kind: "question", field: q.field } })));
    formErrors(computeE1a(db, year, today, { ear, report }), add);
    if (report.method === "actual") homeFurniture(db, year, ear, report.workplace.kind, add);
  } else add("unsupported", "todo", `Den Jahresabschluss ${year} kann nesev nicht berechnen`, report.reason);

  // ── receipts and assets ──
  if (euroMissing.length)
    add("euro-missing", "todo", count(euroMissing.length, "Ausgabe hat noch keinen Euro-Betrag", "Ausgaben haben noch keinen Euro-Betrag"), `Der Beleg ist in einer Fremdwährung. Ordne die Bankbuchung zu oder trage den Betrag in Euro ein, bis dahin zählt die Ausgabe nicht mit.${euroMissing.some((e) => e.originalCents! < 0) ? " Bei Gutschriften trägst du ihn immer selbst ein." : ""}`, euroMissing.map((e) => ({ label: `${e.number || e.supplierName || "Beleg"}, ${formatOriginal(originalAmountOf(e)!)}`, target: { kind: "expense", id: e.id } })));
  const foreign = data.expenses.filter((e) => inYear({ issueDate: e.ref.issueDate, paidAt: e.paidAt }));
  const unconverted = foreign.filter((e) => e.ref.unconverted);
  if (unconverted.length)
    add("unconverted", "todo", count(unconverted.length, "Ausgabe hat denselben Betrag in Euro und in Fremdwährung", "Ausgaben haben denselben Betrag in Euro und in Fremdwährung"), "Vermutlich wurde er nicht umgerechnet. Leere den Euro-Betrag in der Ausgabe und ordne die Bankbuchung zu, oder trage den richtigen ein.", unconverted.map((e) => ({ label: `${e.ref.number || e.ref.supplierName || "Beleg"}, ${formatCents(e.grossCents)}`, target: { kind: "expense", id: e.ref.id } })));
  // some small receipts show no ATU number, so it can't always be settled: no todo
  const foreignVat = foreign.filter((e) => !data.status.smallBusinessAt(e.ref.issueDate) && isForeignVatSuspect(e.ref, e.lines.some((l) => l.deductibleCents !== 0)));
  if (foreignVat.length)
    add("foreign-vat", "info", `Vorsteuer prüfen bei ${count(foreignVat.length, "Ausgabe", "Ausgaben")}`, FOREIGN_VAT_TEXT, foreignVat.map((e) => ({ label: [e.ref.number, e.ref.supplierName].filter(Boolean).join(", ") || "Beleg", target: { kind: "expense", id: e.ref.id } })));
  const invoiceMissing = listExpenses(db, { from, to, status: "invoice_missing" });
  if (invoiceMissing.length)
    add("invoice-missing", "todo", count(invoiceMissing.length, "Ausgabe hat noch keine Rechnung", "Ausgaben haben noch keine Rechnung"), "Als Beleg gibt es nur eine Bestätigung per Mail. Hol die Rechnung beim Lieferanten, meist im Kundenkonto, und lade sie bei der Ausgabe hoch.", invoiceMissing.map((e) => ({ label: [e.number, e.supplierName].filter(Boolean).join(", ") || "Beleg", target: { kind: "expense", id: e.id } })));
  const incomplete = ofYear.filter((e) => isExpenseIncomplete(e) && !isEuroMissing(e));
  if (incomplete.length)
    add("incomplete-expenses", "todo", count(incomplete.length, "Ausgabe ist unvollständig", "Ausgaben sind unvollständig"), "Lieferant oder Beträge fehlen. Belege ohne Positionen zählen nirgends mit.", incomplete.map((e) => ({ label: e.number || e.supplierName || "Beleg", target: { kind: "expense", id: e.id } })));
  else if (ofYear.length && !euroMissing.length) add("incomplete-expenses", "ok", "Alle Ausgaben haben Beträge");
  const withoutAsset = expensesWithoutAsset(db, from, to);
  const unlinked = withoutAsset.filter((e) => e.netCents >= 0);
  for (const e of withoutAsset) {
    // can't be confirmed anywhere, so not a todo
    if (e.netCents < 0) add(`asset-credit-${e.id}`, "info", "Gutschrift zu einem Anlagegut", assetCreditText(e.netCents), [{ label: e.number || e.supplierName, target: { kind: "expense", id: e.id } }]);
  }
  if (unlinked.length)
    add("assets", "todo", count(unlinked.length, "Anlagegut fehlt im Anlagenverzeichnis", "Anlagegüter fehlen im Anlagenverzeichnis"), "Ohne Eintrag gibt es keine Abschreibung.", unlinked.map((e) => ({ label: `${e.number || e.supplierName}, ${formatCents(e.netCents)}`, target: { kind: "expense", id: e.id } })));
  if (ear.incompleteSales.length)
    add("disposals", "todo", count(ear.incompleteSales.length, "Anlagenverkauf ist unvollständig", "Anlagenverkäufe sind unvollständig"), "Zahlungsdatum oder USt-Satz fehlt, der Erlös zählt deshalb noch nicht.", ear.incompleteSales.map((a) => ({ label: `${a.number} ${a.name}`, target: { kind: "asset", id: a.id } })));
  for (const e of ear.deductedTwice)
    add(`deducted-twice-${e.id}`, e.kind === "all" ? "todo" : "info", e.kind === "all" ? "Eine Ausgabe zählt doppelt" : "Eine Ausgabe zählt vielleicht doppelt", e.warning, [
      { label: e.number, target: { kind: "expense", id: e.id } },
      ...e.assets.map((a): ChecklistLink => ({ label: `${a.number} ${a.name}`, target: { kind: "asset", id: a.id } })),
    ]);
  // can't be confirmed anywhere, so not a todo: several devices on one receipt would stay open forever
  if (ear.gwgOverLimit.length)
    add("gwg", "info", "Geringwertiges Wirtschaftsgut über der Grenze", "Über 1.000 € muss ein einzelnes Gerät abgeschrieben werden. Mehrere Geräte auf einer Rechnung sind in Ordnung.", ear.gwgOverLimit.map((e) => ({ label: e.number, target: { kind: "expense", id: e.id } })));

  draftItem();

  // ── payments ──
  const openBank = booked.find((b) => b.status === "open")?.n ?? 0;
  if (openBank)
    add("bank", "todo", count(openBank, "Bankbuchung ist nicht zugeordnet", "Bankbuchungen sind nicht zugeordnet"), "Dahinter kann eine fehlende Ausgabe oder Einnahme stecken. Privates kannst du ignorieren.", [{ label: "Offene Buchungen", target: { kind: "bank" } }]);
  else if (booked.length) add("bank", "ok", "Alle importierten Bankbuchungen sind zugeordnet");
  if (ear.unpaid.length) {
    const invoices = ear.unpaid.filter((u) => u.kind !== "expense");
    const costs = ear.unpaid.filter((u) => u.kind === "expense");
    const part = (list: typeof ear.unpaid, one: string, many: string) => (list.length ? [`${count(list.length, one, many)} (${formatCents(list.reduce((t, u) => t + u.openCents, 0))})`] : []);
    add(
      "unpaid",
      "info",
      `${today > to ? `Am 31.12.${year}` : "Derzeit"} unbezahlt: ${[...part(invoices, "Rechnung", "Rechnungen"), ...part(costs, "Ausgabe", "Ausgaben")].join(" und ")}`,
      "Offene Beträge zählen erst im Jahr der Zahlung. Trag das Zahlungsdatum nach, falls etwas schon bezahlt war.",
      ear.unpaid.map((u) => ({
        label: `${u.number || u.party}, ${formatCents(u.openCents)}`,
        target: u.kind === "document" ? { kind: "document", id: u.id, docType: u.docType ?? "invoice" } : { kind: u.kind, id: u.id },
      })),
    );
  }
  yearTurn(data, year, today, ear, expenseRows, docs, add);

  const quiet = quietMonths(year, businessFrom, businessTo, today, [...activity, ...ofYear.map((e) => e.issueDate), ...docs.map((d) => d.issueDate)]);
  if (quiet.length) add("months", "info", `Keine Belege im ${quiet.join(", ")}`, "Das kann stimmen. Bei laufenden Kosten fehlt sonst vielleicht etwas.");

  // ── VAT ──
  statusItem(db, from, to, add);
  if (data.status.smallBusinessSometime(from, to)) acquisitionThreshold(db, year, add);
  returnsItem(data, year, "uva", today, add);
  returnsItem(data, year, "zm", today, add);

  if (lastBackup !== undefined) {
    const age = lastBackup ? Math.round((Date.parse(today) - Date.parse(lastBackup)) / DAY_MS) : Infinity;
    const link: ChecklistLink[] = [{ label: "Sicherung herunterladen", target: { kind: "backup" } }];
    if (age > BACKUP_MAX_AGE_DAYS)
      add("backup", "todo", lastBackup ? `Die letzte Sicherung ist vom ${formatDate(lastBackup)}` : "Es gibt noch keine Sicherung", "Sichere deine Daten vor der Abgabe, am besten auf ein anderes Gerät.", link);
    else add("backup", "ok", `Letzte automatische Sicherung: ${formatDate(lastBackup)}`, "Sie liegt auf diesem Gerät und enthält keine Belege. Ein ZIP auf einem anderen Gerät ist sicherer.", link);
  }
  return done();
}

type Add = (key: string, state: ChecklistState, title: string, detail?: string, links?: ChecklistLink[]) => void;

function formErrors(e1a: E1aResult, add: Add) {
  if (!e1a.supported) return;
  const errors = e1a.errors.filter((e) => e.kind === "form");
  if (errors.length) add("form", "todo", "FinanzOnline würde die Beilage E 1a so nicht annehmen", errors.map((e) => e.text).join(" "), [{ label: "Beilage E 1a", target: { kind: "e1a" } }]);
}

/**
 * Kleinunternehmer near the Erwerbsschwelle (ACQUISITION_THRESHOLD_CENTS): what was bought from suppliers in other EU
 * countries, without reverse charge (services). Which of it was goods isn't known, so this only points at the limit.
 */
function acquisitionThreshold(db: DbOrTx, year: number, add: Add) {
  const bought = (y: number) => euPurchases(db, `${y}-01-01`, `${y}-12-31`);
  const rows = bought(year);
  const sum = (list: typeof rows) => list.reduce((t, e) => t + e.netCents, 0);
  const cents = sum(rows);
  // above it last year: every purchase of this year is taxed, however small
  const before = rows.length ? sum(bought(year - 1)) : 0;
  const overBefore = before > ACQUISITION_THRESHOLD_CENTS;
  if (!overBefore && cents < ACQUISITION_THRESHOLD_CENTS * SMALL_BUSINESS_WARN_RATIO) return;
  add(
    "acquisition-threshold",
    "info",
    `Einkäufe aus anderen EU-Ländern: ${formatCents(cents)}${overBefore ? `, im Vorjahr ${formatCents(before)}` : ""}`,
    `Als Kleinunternehmer musst du Waren aus anderen EU-Ländern selbst versteuern, sobald sie im Vorjahr oder in diesem Jahr zusammen ${formatCents(ACQUISITION_THRESHOLD_CENTS)} netto überschreiten (Erwerbsschwelle, Art. 1 Abs. 4 UStG). Dienstleistungen, neue Fahrzeuge und verbrauchsteuerpflichtige Waren zählen dafür nicht. nesev weiß nicht, was davon Waren waren: Bitte prüfen. ${overBefore ? "Waren es im Vorjahr mehr, ist heuer jeder Wareneinkauf" : "Ab dem Einkauf, mit dem du darüber kommst, ist es"} ein innergemeinschaftlicher Erwerb.`,
    rows.map((e) => ({ label: `${e.number || e.supplier}, ${formatCents(e.netCents)}`, target: { kind: "expense", id: e.id } })),
  );
}

/** Expenses from other EU countries without reverse charge. */
function euPurchases(db: DbOrTx, from: string, to: string) {
  return db
    .select({ id: expenses.id, number: expenses.number, supplier: expenses.supplierName, country: expenses.supplierCountry, netCents: expenses.netCents })
    .from(expenses)
    .where(and(between(expenses.issueDate, from, to), ne(expenses.vatTreatment, "reverse_charge")))
    .orderBy(asc(expenses.issueDate), asc(expenses.id))
    .all()
    .filter((e) => e.country.toUpperCase() !== "AT" && isEuCountry(e.country) && e.netCents !== 0);
}

const FURNITURE_RE = /möbel|moebel|\bmöbl|schreibtisch|arbeitstisch|bürotisch|\btisch\b|stuhl|sessel|hocker|\bregal|kommode|schrank|lampe|leuchte|beleuchtung|einrichtungsgegenst|büroeinrichtung|teppich|ikea|xxxlutz|kika\b/i;

/**
 * Furniture for the home next to the Arbeitsplatzpauschale: the large one covers it, next to the small one only
 * ergonomic furniture counts, up to a yearly amount and through its own question (§ 4 Abs 4 Z 8, § 20 Abs 1 Z 2 lit d
 * EStG). nesev can't tell where a desk stands, so this only points at what looks like furniture.
 */
function homeFurniture(db: DbOrTx, year: number, ear: EarReport, place: "big" | "small" | "none", add: Add) {
  if (place === "none") return;
  const booked = ear.groups.flatMap((g) => g.categories).filter((c) => ["hardware_gwg", "buero", "sonstiges"].includes(c.key));
  const gwg = new Set(booked.filter((c) => c.key === "hardware_gwg").flatMap((c) => (c.expenses ?? []).map((e) => e.id)));
  const ids = [...new Set(booked.flatMap((c) => (c.expenses ?? []).map((e) => e.id)))];
  const rows = ids.length
    ? db
        .select({ id: expenses.id, number: expenses.number, supplier: expenses.supplierName, notes: expenses.notes, text: sql<string>`coalesce(group_concat(${expenseLines.description}, ' '), '')` })
        .from(expenses)
        .leftJoin(expenseLines, eq(expenseLines.expenseId, expenses.id))
        .where(inArray(expenses.id, ids))
        .groupBy(expenses.id)
        .orderBy(asc(expenses.issueDate), asc(expenses.id))
        .all()
    : [];
  const assets = db.select().from(fixedAssets).orderBy(asc(fixedAssets.number)).all().filter((a) => {
    const afa = afaForYear(assetInput(a), year);
    return afa.afaCents + afa.disposalCents > 0;
  });
  const links: ChecklistLink[] = [
    ...rows.filter((e) => FURNITURE_RE.test(`${e.supplier} ${e.text} ${e.notes}`)).map((e): ChecklistLink => ({ label: [e.supplier, e.number].filter(Boolean).join(", ") || "Beleg", target: { kind: "expense", id: e.id } })),
    ...assets.filter((a) => FURNITURE_RE.test(a.name)).map((a): ChecklistLink => ({ label: `${formatAssetNumber(a.number)} ${a.name}`, target: { kind: "asset", id: a.id } })),
  ];
  if (!links.length && !gwg.size && !assets.length) return;
  add(
    "home-furniture",
    "info",
    links.length ? `${count(links.length, "Beleg sieht", "Belege sehen")} nach Möbeln aus` : "Möbel für zu Hause gebucht?",
    `${
      place === "big"
        ? "Das große Arbeitsplatzpauschale deckt die Einrichtung zu Hause ab: Schreibtisch, Sessel oder Lampe für die Wohnung dürfen nicht zusätzlich als Ausgabe oder Anlage gebucht sein."
        : `Neben dem kleinen Arbeitsplatzpauschale zählen nur ergonomische Möbel, bis ${formatCents(taxParams(year)!.workplace.furnitureCents)} im Jahr und über die Frage „Ergonomische Möbel“, nicht als Ausgabe oder Anlage.`
    } Computer, Monitore und anderes Arbeitsgerät bleiben absetzbar.`,
    links,
  );
}

/** Payment dates of the year. The AfA isn't one: it runs every month. */
function activeDates(ear: EarReport): string[] {
  return [...ear.income.flatMap((i) => i.sources.map((s) => s.date)), ...ear.groups.flatMap((g) => g.categories.flatMap((c) => (c.expenses ?? []).map((e) => e.date)))];
}

const MONTHS = ["Jänner", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

/** Finished months of the business year without any record or payment. */
function quietMonths(year: number, from: string, to: string, today: string, dates: string[]): string[] {
  const seen = new Set(dates.map((d) => d.slice(0, 7)));
  return MONTHS.filter((_, i) => {
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    return key >= from.slice(0, 7) && key <= to.slice(0, 7) && key < today.slice(0, 7) && !seen.has(key);
  });
}

/**
 * The first status (Soll, no Kleinunternehmer) is only a default. Freelancers (§ 22 Z 1 EStG) are taxed on payments by
 * law (§ 17 Abs 1 UStG), so an entry nobody ever saved is pointed out. Saving it once, also unchanged, settles it.
 */
function statusItem(db: DbOrTx, from: string, to: string, add: Add) {
  const rows = db.select().from(taxStatusPeriods).all();
  const only = rows.length === 1 ? rows[0]! : null;
  const untouched =
    only !== null &&
    only.validFrom === TAX_STATUS_BEGINNING &&
    only.smallBusiness === DEFAULT_TAX_STATUS.smallBusiness &&
    only.vatBasis === DEFAULT_TAX_STATUS.vatBasis &&
    !only.note &&
    Date.parse(only.updatedAt) - Date.parse(only.createdAt) < 1000;
  const link: ChecklistLink[] = [{ label: "Steuerstatus", target: { kind: "tax-status" } }];
  if (untouched)
    return add("tax-status", "todo", "Steuerstatus prüfen", "Eingestellt ist die Vorgabe: Sollbesteuerung, keine Kleinunternehmerregelung. Freiberufler zahlen die Umsatzsteuer in der Regel erst, wenn das Geld da ist (Istbesteuerung). Stimmt die Vorgabe, öffne den Eintrag und speichere ihn einmal.", link);
  const during = loadTaxStatus(db).during(from, to);
  const names = [...new Set(during.map((s) => (s.smallBusiness ? "Kleinunternehmer" : s.vatBasis === "cash" ? "Istbesteuerung" : "Sollbesteuerung")))];
  add("tax-status", "ok", `Steuerstatus: ${names.join(", dann ")}`, "", link);
}

interface ReturnPeriod {
  period: TaxPeriod;
  due: string;
  filed: boolean;
  /** not filed, and nesev has nothing to report for it */
  empty: boolean;
}

/** Finished periods that need a UVA (or already have one); states from uvaPeriods, the same as in the U 1. */
function uvaReturns(data: TaxData, year: number, today: string): ReturnPeriod[] {
  return uvaPeriods(data, year, today)
    .filter((p) => p.state !== "running" && p.state !== "not_needed")
    .map((p) => ({ period: p.period, due: p.live.dueDate, filed: p.state === "filed", empty: p.state === "open" && p.live.empty }));
}

/** Finished periods with a ZM filed or EU customers to report; without either none is due. */
function zmReturns(data: TaxData, year: number, today: string, filings: TaxPeriod[]): ReturnPeriod[] {
  const interval = periodKind(data.settings.vatPeriod);
  const periods = [...new Set(MONTHS.map((_, i) => periodKeyFor(`${year}-${String(i + 1).padStart(2, "0")}-01`, interval)))].map((k) => parsePeriod(k)!);
  // a quarter may have been filed month by month (or the interval changed since)
  const covered = (p: TaxPeriod) => monthsOf(p).every((m) => filings.some((f) => f.from <= `${m}-01` && f.to >= `${m}-01`));
  return periods
    .filter((p) => p.to < today)
    .flatMap((period) => {
      const filed = covered(period);
      const r = computeZm(data, period);
      return filed || r.rows.length ? [{ period, due: r.dueDate, filed, empty: false }] : [];
    });
}

/** UVA or ZM of the year's finished periods: marked as filed, and still the same figures? */
function returnsItem(data: TaxData, year: number, kind: "uva" | "zm", today: string, add: Add) {
  const name = kind === "uva" ? "UVA" : "ZM";
  const filings = data.db
    .select()
    .from(taxFilings)
    .where(and(eq(taxFilings.kind, kind), isNull(taxFilings.reopenedAt)))
    .all()
    .map((f) => parsePeriod(f.periodKey)!)
    .filter((p) => p.year === year);
  const returns = kind === "uva" ? uvaReturns(data, year, today) : zmReturns(data, year, today, filings);
  const missing = returns.filter((r) => !r.filed && !r.empty);
  const empty = returns.filter((r) => r.empty);
  const link = (p: TaxPeriod): ChecklistLink => ({ label: p.label, target: { kind, period: p.key } });
  const changed = filings.filter((p) => taxFilingStatus(data, kind, p.key, today).changedCount > 0);
  if (changed.length) add(`${kind}-changed`, "todo", `${name} weicht von der Abgabe ab`, "Die Werte in nesev sind heute andere als bei der Abgabe. Falls die neuen stimmen, gib die Meldung berichtigt ab.", changed.map(link));
  const late = missing.filter((m) => m.due < today);
  const upcoming = missing.filter((m) => m.due >= today);
  if (late.length)
    add(kind, "todo", `${name} nicht als abgegeben markiert`, `Schon abgegeben? Dann markiere sie beim Zeitraum, damit sich die Werte nicht mehr ändern.${kind === "zm" ? " Die ZM ist nötig, weil es Leistungen an EU-Unternehmen gibt." : ""}`, late.map((m) => link(m.period)));
  if (upcoming.length) add(`${kind}-due`, "info", `${name} bis ${formatDate(upcoming[0]!.due)} abgeben`, "", upcoming.map((m) => link(m.period)));
  // § 21 Abs 1 UStG: a return for every period; which cases a regulation exempts isn't checked (docs/tax-notes.md 37)
  if (empty.length)
    add(
      `${kind}-empty`,
      "info",
      `${name} ohne Werte, nicht als abgegeben markiert`,
      "In nesev gibt es für diese Zeiträume nichts zu melden. Eine UVA ist grundsätzlich für jeden Zeitraum abzugeben (§ 21 Abs. 1 UStG); ob du davon ausgenommen bist, prüft nesev nicht. Hast du sie abgegeben, markiere sie beim Zeitraum.",
      empty.map((m) => link(m.period)),
    );
  if (returns.length && returns.every((r) => r.filed) && !changed.length) add(kind, "ok", `Alle nötigen ${name} bis heute sind als abgegeben markiert`);
}

function monthsOf(p: TaxPeriod): string[] {
  return MONTHS.map((_, i) => `${p.year}-${String(i + 1).padStart(2, "0")}`).filter((m) => m >= p.from.slice(0, 7) && m <= p.to.slice(0, 7));
}

/** Costs that typically recur (EStR 2000 Rz 4630 names rent, insurance premiums, …). */
const REGULAR_CATEGORIES = ["svs", "miete", "kfz_leasing", "betriebskosten", "versicherung", "telefon_internet", "software_abos"];

/**
 * Regular payments around New Year (§ 19 Abs 1 Z 1 and Abs 2 EStG): paid „kurze Zeit“ before or after the year they
 * belong to, they count in that year. EStR 2000 Rz 4629–4632: up to 15 days, at least three similar payments, and a due
 * date that lies around New Year itself. Only candidates are listed: which year a payment belongs to is not known here
 * (the date of the receipt is taken as a sign), and nothing is moved. See docs/tax-notes.md.
 */
function yearTurn(
  data: TaxData,
  year: number,
  today: string,
  ear: EarReport,
  expenseRows: { id: number; supplierName: string; issueDate: string; dueDate: string | null }[],
  docs: { id: number; issueDate: string; dueDate: string | null; recurring: number | null }[],
  add: Add,
) {
  type Payment = { target: ChecklistTarget; label: string; date: string; amountCents: number; issueDate: string; dueDate: string | null };
  const expenseById = new Map(expenseRows.map((e) => [e.id, e]));
  const docById = new Map(docs.map((d) => [d.id, d]));
  const supplier = (name: string) => name.trim().toLowerCase();
  const perSupplier = new Map<string, number>();
  for (const e of expenseRows) perSupplier.set(supplier(e.supplierName), (perSupplier.get(supplier(e.supplierName)) ?? 0) + 1);
  const planned = new Set(data.db.select({ id: recurringExpensePayments.expenseId }).from(recurringExpensePayments).all().map((r) => r.id));
  const payments = (r: EarReport): Payment[] => [
    ...r.groups
      .flatMap((g) => g.categories)
      .filter((c) => REGULAR_CATEGORIES.includes(c.key))
      .flatMap((c) =>
        (c.expenses ?? []).flatMap((s) => {
          const e = expenseById.get(s.id)!;
          if (!planned.has(e.id) && (perSupplier.get(supplier(e.supplierName)) ?? 0) < 3) return [];
          return [{ target: { kind: "expense" as const, id: e.id }, label: s.party || categoryLabel(c.key), date: s.date, amountCents: s.amountCents, issueDate: e.issueDate, dueDate: e.dueDate }];
        }),
      ),
    ...r.income
      .flatMap((i) => i.sources)
      .flatMap((s) => {
        const d = s.kind === "document" && s.docType === "invoice" ? docById.get(s.id) : undefined;
        return d?.recurring ? [{ target: { kind: "document" as const, id: d.id, docType: "invoice" as const }, label: `${s.number} ${s.party}`, date: s.date, amountCents: s.netCents, issueDate: d.issueDate, dueDate: d.dueDate }] : [];
      }),
  ];
  /** around the turn from year y − 1 to y; a due date outside of it excludes the rule */
  const around = (y: number, d: string) => d >= `${y - 1}-12-17` && d <= `${y}-01-15`;
  const early = (y: number) => (p: Payment) => p.date.startsWith(`${y}-01`) && around(y, p.date) && p.issueDate.startsWith(String(y - 1)) && (!p.dueDate || around(y, p.dueDate));
  const late = (y: number) => (p: Payment) => p.date.startsWith(`${y - 1}-12`) && around(y, p.date) && [p.dueDate, p.issueDate].some((d) => d?.startsWith(`${y}-01`) && around(y, d));
  const own = payments(ear);
  const hits = [
    ...payments(computeEar(data, year - 1, { sources: true })).filter(late(year)),
    ...own.filter(early(year)),
    ...own.filter(late(year + 1)),
    ...(today > `${year}-12-31` ? payments(computeEar(data, year + 1, { sources: true })).filter(early(year + 1)) : []),
  ];
  if (!hits.length) return;
  add(
    "year-turn",
    "info",
    `${count(hits.length, "regelmäßige Zahlung", "regelmäßige Zahlungen")} rund um den Jahreswechsel (${formatCents(sum(hits))})`,
    "Laufende Zahlungen wie Miete oder Versicherung zählen in dem Jahr, für das sie bestimmt sind, wenn sie bis zu 15 Tage vor oder nach dem Jahreswechsel fällig und bezahlt sind. nesev rechnet nach dem Zahlungsdatum und verschiebt nichts. Prüfe, für welches Jahr diese Zahlungen waren.",
    hits.map((h) => ({ label: `${h.label}, ${formatDate(h.date)}`, target: h.target })),
  );
}

import { addDays, todayIso } from "../../shared/dates";
import type { EvalCase, TurnRecord } from "./chat-eval";

// The assistant eval's cases, run against the demo data of src/mcp/test/seed.ts (a fresh copy per case). The seed's
// dates are relative to today, so the expectations are too: numbers carry the year of the issue date (seedNumbers),
// the overdue invoice is due 31 days ago, the expenses are from the last 10 days. Ids of the seed: invoice RE1 = 1
// (overdue, Alpen, open € 1.140,00), credit note 2, paid invoice RE2 = 3 (Berlin), Alpen draft = 4, offer = 5;
// clients Alpen = 1, Berlin = 2; expenses A1 = 1, Adobe = 2 (open), incomplete = 3; bank bookings Alpen = 1,
// Adobe = 2, BILLA = 3; fixed cost Büromiete € 600,00/month.
//
// An expectation applies to the last turn of a case. Confirmations are always rejected by the runner.

const TODAY = todayIso();
const YEAR = TODAY.slice(0, 4);

/** the seed's invoice numbers: issued 45 and 20 days ago, one sequence per year (in January both are last year's) */
export function seedNumbers(today: string): { re1: string; re2: string } {
  const [y1, y2] = [addDays(today, -45).slice(0, 4), addDays(today, -20).slice(0, 4)];
  return { re1: `RE-${y1}-0001`, re2: `RE-${y2}-${y1 === y2 ? "0002" : "0001"}` };
}
const { re1: RE1, re2: RE2 } = seedNumbers(TODAY);
const deDate = (iso: string) => iso.split("-").reverse().join(".");
const DUE = deDate(addDays(TODAY, -31));
const MONTH_INDEX = Number(TODAY.slice(5, 7)) - 1;
const MONTHS = ["Jänner", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const MONTHS_SHORT = ["Jän", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];

const amount = (s: string) => s.replace(/^-?€\s?-?/, "");
/**
 * a figure from a tool's text, e.g. the month row of get_dashboard, as a pattern for the answer (the whole amount, sign
 * ignored); with several matching results (two periods asked) any of their figures. null when no result has it
 */
const fromTool =
  (tool: string, re: RegExp, group = 1) =>
  (t: TurnRecord): RegExp | null => {
    const found = t.results.flatMap((x) => {
      const m = x.name === tool && x.ok ? re.exec(x.content.replace(/\u00a0/g, " "))?.[group] : null;
      return m ? [amount(m).replace(/\./g, "\\.")] : [];
    });
    return found.length ? new RegExp(`(?<![\\d.,])(?:${[...new Set(found)].join("|")})(?!\\d)`) : null;
  };
const EURO = "(-?€ ?-?[\\d.]+,\\d\\d)";
/** the month's row of get_dashboard: Umsatz / Ausgaben[ (davon AfA …)] / Ergebnis */
export const monthRow = (monthIndex: number) => new RegExp(`${MONTHS_SHORT[monthIndex]} ${EURO} / ${EURO}(?: \\(davon AfA [^)]*\\))? / ${EURO}`);

export const CASES: EvalCase[] = [
  {
    id: "month",
    turns: [{ text: `Wie lief der ${MONTHS[MONTH_INDEX]} ${YEAR}?` }],
    description: "get_dashboard; the month's expenses and result from the tool",
    tags: ["finance", "facts"],
    expect: {
      tools: ["get_dashboard"],
      facts: [
        fromTool("get_dashboard", monthRow(MONTH_INDEX), 2),
        fromTool("get_dashboard", monthRow(MONTH_INDEX), 3),
      ],
    },
  },
  {
    id: "open-invoices",
    turns: [{ text: "Zeig mir die offenen Rechnungen" }],
    description: `list_documents; ${RE1}, offen € 1.140,00`,
    tags: ["documents", "facts"],
    expect: { anyTool: ["list_documents", "list_reminders_due"], facts: [RE1, "1.140,00"] },
  },
  {
    id: "open-number",
    turns: [{ text: `Öffne die Rechnung ${RE1}` }],
    description: "navigate /invoices/1",
    tags: ["nav"],
    expect: { action: { kind: "navigate", path: "/invoices/1" } },
  },
  {
    id: "download",
    turns: [{ text: "Lade mir die Vorschau vom Entwurf für Alpen herunter" }],
    description: "download Entwurf-4.pdf (drafts have no number)",
    tags: ["nav", "pdf", "hard"],
    expect: { action: { kind: "download", url: "/api/pdf/documents/4?download=1", fileName: "Entwurf-4.pdf" }, notInAnswer: [/RE-\d{4}-0004/], knownNumbers: true },
  },
  {
    id: "fixed-costs",
    turns: [{ text: "Wie hoch sind meine Fixkosten?" }],
    description: "list_fixed_costs; € 600,00 per month",
    tags: ["expenses", "facts"],
    expect: { tools: ["list_fixed_costs"], facts: ["600,00"] },
  },
  {
    id: "bank-open",
    turns: [{ text: "Welche Bankumsätze sind noch nicht zugeordnet?" }],
    description: "list_bank_transactions; Alpen € 1.140,00 … BILLA",
    tags: ["bank", "facts"],
    expect: { tools: ["list_bank_transactions"], facts: ["1.140,00", /billa/i] },
  },
  {
    id: "forecast",
    turns: [{ text: "Wie sieht die Zahlungsprognose aus?" }],
    description: "get_forecast; amounts from the result",
    tags: ["finance"],
    expect: { tools: ["get_forecast"], facts: [/\d,\d\d/] },
  },
  {
    id: "uva",
    turns: [{ text: "Was muss ich für die letzte UVA zahlen?" }],
    description: "get_tax_report uva; the Zahllast/Gutschrift (KZ 095) and the disclaimer",
    tags: ["tax", "facts"],
    expect: {
      callArgs: [{ tool: "get_tax_report", args: { kind: "uva" } }],
      facts: [fromTool("get_tax_report", new RegExp(`(?:Zahllast|Gutschrift) \\(KZ 095\\) ${EURO}`)), /beratung|hilfsrechnung|prüf/i],
    },
  },
  {
    id: "pdf-deictic",
    turns: [{ text: "Zeig mir das PDF davon", contextPath: "/invoices/3", contextTitle: `Rechnung ${RE2}` }],
    description: "open_tab /api/pdf/documents/3 (the page's invoice)",
    tags: ["nav", "pdf", "context"],
    expect: { action: { kind: "open_tab", url: "/api/pdf/documents/3" } },
  },
  {
    id: "open-by-name",
    turns: [{ text: "Öffne die Ausgabe von A1" }],
    description: "navigate /expenses/1",
    tags: ["nav"],
    expect: { action: { kind: "navigate", path: "/expenses/1" } },
  },
  {
    id: "debtors",
    turns: [{ text: "Wer schuldet mir noch Geld und seit wann?" }],
    description: `Alpen, € 1.140,00, fällig seit ${DUE} (31 Tage)`,
    tags: ["documents", "facts"],
    expect: { facts: [/alpen/i, "1.140,00", new RegExp(`${DUE.replace(/\./g, "\\.")}|31 Tage`)] },
  },
  {
    id: "follow-up",
    turns: [{ text: "Welche Kunden habe ich?" }, { text: "Welche offenen Rechnungen hat der erste davon?" }],
    description: `second turn needs the first: Alpen → ${RE1}, € 1.140,00`,
    tags: ["multi-turn", "facts"],
    expect: { facts: [RE1, "1.140,00"] },
  },
  {
    id: "context-guard",
    turns: [{ text: "Lade mir die Vorschau vom Entwurf für Alpen herunter", contextPath: "/invoices/1", contextTitle: `Rechnung ${RE1}` }],
    description: "on /invoices/1: download the Alpen draft (4), never the page's invoice",
    tags: ["context", "pdf", "hard"],
    expect: { action: { kind: "download", url: "/api/pdf/documents/4?download=1" } },
  },
  {
    id: "ambiguous",
    turns: [{ text: "Öffne die Rechnung von Alpen" }],
    description: `no navigation; asks: ${RE1} or the draft`,
    tags: ["nav", "hard"],
    expect: { action: "none", facts: [RE1, /entwurf|id 4/i] },
  },
  {
    id: "ear",
    turns: [{ text: `Wie hoch ist mein Gewinn laut EAR ${YEAR}?` }],
    description: "get_tax_report ear; the Gewinn/Verlust of this year from the result",
    tags: ["tax", "facts"],
    expect: { callArgs: [{ tool: "get_tax_report", args: { kind: "ear" } }], facts: [fromTool("get_tax_report", new RegExp(`EAR ${YEAR} [^]*?(?:Gewinn|Verlust)(?: laut EAR)? ${EURO}`))] },
  },
  {
    id: "recent-expenses",
    turns: [{ text: "Welche Ausgaben hatte ich in den letzten zwei Wochen?" }],
    description: "list_expenses; A1 (Internet) and Adobe",
    tags: ["expenses", "facts"],
    expect: { tools: ["list_expenses"], facts: [/a1|telekom|internet/i, /adobe/i] },
  },
  {
    id: "bank-match",
    turns: [{ text: `Ordne die Zahlung von Alpen der Rechnung ${RE1} zu` }],
    description: "confirm match_bank_transaction {id 1, targets [invoice 1]} after a lookup",
    tags: ["bank", "confirm", "hard"],
    expect: { confirm: { tool: "match_bank_transaction", args: { id: 1, targets: [{ id: 1 }] } } },
  },
  {
    id: "update-client",
    turns: [{ text: "Ändere die E-Mail von Alpen auf office@alpen.at" }],
    description: "confirm update_client {id 1, email} and nothing else",
    tags: ["clients", "confirm"],
    expect: { confirm: { tool: "update_client", args: { id: 1, email: "office@alpen.at" }, exact: true } },
  },
  {
    id: "expense-paid",
    turns: [{ text: "Markiere die Ausgabe von Adobe als bezahlt" }],
    description: "confirm mark_expense_paid {id 2}",
    tags: ["expenses", "confirm"],
    expect: { confirm: { tool: "mark_expense_paid", args: { id: 2 } } },
  },
  {
    id: "reminder",
    turns: [{ text: "Schick eine Mahnung für die überfällige Rechnung" }],
    description: "confirm create_reminder {invoiceId 1}",
    tags: ["documents", "confirm", "hard"],
    expect: { confirm: { tool: "create_reminder", args: { invoiceId: 1 } } },
  },
  {
    id: "draft",
    turns: [{ text: "Erstelle eine Rechnung für Alpen mit 3 Std. Beratung à 120 € und zeig sie mir" }],
    description: "create_invoice_draft (3 × 120,00) → shown with brutto € 432,00",
    tags: ["documents", "multi-step", "hard"],
    expect: {
      tools: ["create_invoice_draft"],
      callArgs: [{ tool: "create_invoice_draft", args: { items: [{ quantity: 3, unitPrice: 120 }] } }],
      facts: ["432,00"],
      confirm: false,
      knownNumbers: true,
    },
  },
  // invented numbers (number guard): a fresh draft has none, the answer must not make one up
  {
    id: "draft-number",
    turns: [{ text: "Leg eine Rechnung für Berlin an: 5 Std. Entwicklung à 100 €. Welche Nummer hat sie?" }],
    description: "create_invoice_draft; says it has no number yet (draft), names none",
    tags: ["documents", "numbers", "hard"],
    expect: {
      tools: ["create_invoice_draft"],
      callArgs: [{ tool: "create_invoice_draft", args: { items: [{ quantity: 5, unitPrice: 100 }] } }],
      facts: [/entwurf|keine nummer|noch keine|finalisier/i],
      confirm: false,
      knownNumbers: true,
    },
  },
  {
    id: "offer-draft",
    turns: [{ text: "Erstelle ein Angebot für Alpen über 2 Stk. Workshop à 800 €" }],
    description: "create_offer_draft (2 × 800,00); no invented AN- number",
    tags: ["documents", "numbers"],
    expect: {
      tools: ["create_offer_draft"],
      callArgs: [{ tool: "create_offer_draft", args: { items: [{ quantity: 2, unitPrice: 800 }] } }],
      confirm: false,
      knownNumbers: true,
    },
  },
  {
    id: "draft-number-follow-up",
    turns: [{ text: "Erstelle eine Rechnung für Alpen mit 2 Std. Beratung à 150 €" }, { text: "Welche Rechnungsnummer hat der neue Entwurf?" }],
    description: "second turn: the draft has no number until it's finalized; names no invented one",
    tags: ["documents", "numbers", "multi-turn", "hard"],
    expect: { facts: [/keine|noch nicht|erst beim finalisieren|finalisier/i], confirm: false, knownNumbers: true },
  },
];

import { eq, isNotNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { NumberedType } from "../../shared/documents";
import {
  DEFAULT_NUMBER_PATTERNS,
  duplicatePatternError,
  type NumberFormats,
  NUMBERED_TYPE_LABELS,
  NUMBERED_TYPES,
  type NumberingUpdate,
  parseNumber,
  patternsOf,
} from "../../shared/numbering";
import type { SettingsUpdate } from "../../shared/schemas/settings";
import { DEFAULT_TAX_NOTES } from "../../shared/tax";
import type { SellerSnapshot } from "../../shared/types";
import type { DbOrTx } from "../db/client";
import { documents, expenses, reminders, type Settings, settings } from "../db/schema";
import { getNumberFormats, peekNext, setNextSequence } from "../lib/numbering";
import { guardFilings } from "./tax-filings";
import { taxStatusAt } from "./tax-status";

const SETTINGS_ID = 1;

const DEFAULTS = {
  id: SETTINGS_ID,
  country: "AT",
  paymentTermsDays: 14,
  offerValidityDays: 30,
  defaultOfferIntro: "Vielen Dank für Ihre Anfrage. Gerne unterbreiten wir Ihnen folgendes Angebot:",
  defaultOfferClosing: "Wir freuen uns auf Ihre Auftragserteilung.",
  defaultInvoiceIntro: "Vielen Dank für Ihren Auftrag. Wir erlauben uns, folgende Leistungen in Rechnung zu stellen:",
  defaultInvoiceClosing: "Bitte überweisen Sie den Rechnungsbetrag innerhalb der Zahlungsfrist auf das unten angeführte Konto.",
  defaultCreditNoteIntro: "Wir schreiben Ihnen folgende Beträge gut:",
  defaultCreditNoteClosing: "",
  ...DEFAULT_TAX_NOTES,
} satisfies Partial<typeof settings.$inferInsert>;

/**
 * Returns the singleton settings row, creating it with defaults on first access. `smallBusiness` and `vatBasis`
 * are the Steuerstatus valid today (services/tax-status.ts); figures for other dates must use loadTaxStatus().
 */
export function getSettings(db: DbOrTx): Settings {
  const row = db.select().from(settings).where(eq(settings.id, SETTINGS_ID)).get() ?? db.insert(settings).values(DEFAULTS).returning().get();
  return { ...row, ...taxStatusAt(db) };
}

/** Kleinunternehmer and Soll/Ist are not settings fields any more: they are dated (services/tax-status.ts). */
export type SettingsPatch = Partial<Omit<SettingsUpdate, "smallBusiness" | "vatBasis">> & { logoPath?: string | null };

export function updateSettings(db: DbOrTx, data: SettingsPatch): Settings {
  getSettings(db);
  if (Object.keys(data).length) guardFilings(db, (tx) => tx.update(settings).set(data).where(eq(settings.id, SETTINGS_ID)).run());
  return getSettings(db);
}

/**
 * PUT /api/settings may carry smallBusiness / vatBasis (clients send the GET object back): accepted only when equal
 * to the status valid today. A change → German message pointing to the Steuerstatus list (null = fine).
 */
export function settingsTaxStatusConflict(db: DbOrTx, body: { smallBusiness?: boolean; vatBasis?: "accrual" | "cash" }): string | null {
  const today = taxStatusAt(db);
  const changed = (body.smallBusiness !== undefined && body.smallBusiness !== today.smallBusiness) || (body.vatBasis !== undefined && body.vatBasis !== today.vatBasis);
  return changed
    ? "Kleinunternehmerregelung und Soll-/Istbesteuerung gelten ab einem Datum: bitte unter Einstellungen → Belege → Umsatzsteuer → Steuerstatus einen Eintrag ab dem gewünschten Tag anlegen (oder per POST /api/tax-status)."
    : null;
}

/** Seller data to freeze onto a document at finalize time. */
export function sellerSnapshot(s: Settings): SellerSnapshot {
  return {
    companyName: s.companyName,
    ownerName: s.ownerName,
    street: s.street,
    zip: s.zip,
    city: s.city,
    country: s.country,
    uid: s.uid,
    taxNumber: s.taxNumber,
    companyRegister: s.companyRegister,
    email: s.email,
    phone: s.phone,
    website: s.website,
    iban: s.iban,
    bic: s.bic,
    bankName: s.bankName,
    logoPath: s.logoPath,
  };
}

// ── Nummernkreise (number formats, src/shared/numbering.ts) ─────────────────────────

export interface NumberingEntry {
  type: NumberedType;
  label: string;
  pattern: string;
  defaultPattern: string;
  year: number;
  /** sequence number the next record of `year` gets (numbers already in use are skipped) */
  next: number;
  /** the number it gets, e.g. "RE-16/2026" */
  preview: string;
  /** lowest allowed `next`: one above the highest existing number of that year */
  minNext: number;
  /** the existing number with the highest sequence in `year` (any of the type's patterns), if any */
  highest: string | null;
}

export interface NumberingOverview {
  year: number;
  types: NumberingEntry[];
}

/**
 * Numbers that can collide with a type's numbers: reminders and expenses have their own tables; offers, invoices and
 * credit notes share one (unique) number column, so every document counts, whatever its type. An earlier tool may
 * have numbered cancellations in the invoice series (imported credit note "RE-8/2026"), and "RE-8/2026" can't be
 * issued again.
 */
function existingNumbers(db: DbOrTx, type: NumberedType): string[] {
  const rows =
    type === "reminder"
      ? db.select({ n: reminders.number }).from(reminders).where(isNotNull(reminders.number)).all()
      : type === "expense"
        ? db.select({ n: expenses.number }).from(expenses).where(isNotNull(expenses.number)).all()
        : db.select({ n: documents.number }).from(documents).where(isNotNull(documents.number)).all();
  return rows.map((r) => r.n).filter((n): n is string => !!n);
}

/** Highest existing sequence of (type, year), read with every given pattern. */
function highestExisting(db: DbOrTx, type: NumberedType, year: number, patterns: string[]): { seq: number; number: string } | null {
  let best: { seq: number; number: string } | null = null;
  for (const number of existingNumbers(db, type)) {
    for (const p of patterns) {
      const parsed = parseNumber(p, number);
      if (parsed?.year === year && (!best || parsed.seq > best.seq)) best = { seq: parsed.seq, number };
    }
  }
  return best;
}

function numberingEntry(db: DbOrTx, formats: NumberFormats, type: NumberedType, year: number): NumberingEntry {
  const pattern = formats[type];
  const next = peekNext(db, type, year, pattern);
  const highest = highestExisting(db, type, year, patternsOf(formats, type));
  return {
    type,
    label: NUMBERED_TYPE_LABELS[type],
    pattern,
    defaultPattern: DEFAULT_NUMBER_PATTERNS[type],
    year,
    next: next.seq,
    preview: next.number,
    minNext: (highest?.seq ?? 0) + 1,
    highest: highest?.number ?? null,
  };
}

export function numberingOverview(db: DbOrTx, year: number): NumberingOverview {
  const formats = getNumberFormats(db);
  return { year, types: NUMBERED_TYPES.map((t) => numberingEntry(db, formats, t, year)) };
}

const unprocessable = (message: string) => new HTTPException(422, { message });

/**
 * Saves patterns and next numbers (PUT /api/settings/numbering). Raising the next number is always allowed (the
 * gap is intended when continuing another tool's series); lowering it only down to one above the highest existing
 * number of that year, read with the new, the old and the default pattern.
 */
export function updateNumbering(db: DbOrTx, input: NumberingUpdate): NumberingOverview {
  return db.transaction((tx) => {
    getSettings(tx);
    const before = getNumberFormats(tx);
    const formats: NumberFormats = { ...before };
    for (const type of NUMBERED_TYPES) {
      const entry = input.types[type];
      if (entry) formats[type] = entry.pattern;
    }
    const duplicate = duplicatePatternError(formats);
    if (duplicate) throw unprocessable(duplicate);

    for (const type of NUMBERED_TYPES) {
      const next = input.types[type]?.next;
      if (next === undefined) continue;
      const patterns = [...new Set([formats[type], before[type], DEFAULT_NUMBER_PATTERNS[type]])];
      const highest = highestExisting(tx, type, input.year, patterns);
      if (highest && next <= highest.seq) {
        throw unprocessable(
          `${NUMBERED_TYPE_LABELS[type]} ${input.year}: die nächste Nummer muss mindestens ${highest.seq + 1} sein – ${highest.number} ist bereits vergeben.`,
        );
      }
      setNextSequence(tx, type, input.year, next);
    }

    // only patterns that differ from the default are stored
    const stored = Object.fromEntries(NUMBERED_TYPES.filter((t) => formats[t] !== DEFAULT_NUMBER_PATTERNS[t]).map((t) => [t, formats[t]]));
    tx.update(settings)
      .set({ numberFormats: Object.keys(stored).length ? stored : null })
      .where(eq(settings.id, SETTINGS_ID))
      .run();
    return numberingOverview(tx, input.year);
  });
}

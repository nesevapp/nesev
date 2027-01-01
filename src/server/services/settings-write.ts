import { eq } from "drizzle-orm";
import type { SettingsUpdate } from "../../shared/schemas/settings";
import type { DbOrTx } from "../db/client";
import { type Settings, settings } from "../db/schema";
import { getSettings, SETTINGS_ID } from "./settings";
import { guardFilings } from "./tax-filings";

// Apart from services/settings.ts, because the lock (tax-filings.ts) computes figures that read the settings.

/** Kleinunternehmer and Soll/Ist are not settings fields any more: they are dated (services/tax-status.ts). */
export type SettingsPatch = Partial<Omit<SettingsUpdate, "smallBusiness" | "vatBasis">> & { logoPath?: string | null };

export function updateSettings(db: DbOrTx, data: SettingsPatch): Settings {
  getSettings(db);
  if (Object.keys(data).length) guardFilings(db, (tx) => tx.update(settings).set(data).where(eq(settings.id, SETTINGS_ID)).run());
  return getSettings(db);
}

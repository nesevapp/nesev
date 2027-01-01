import { eq } from "drizzle-orm";
import type { ClientUpdate } from "../../shared/schemas/client";
import type { DbOrTx } from "../db/client";
import { type Client, clients } from "../db/schema";
import { assertClientNumberFree, requireClient } from "./clients";
import { guardFilings } from "./tax-filings";

// Apart from services/clients.ts, because the lock (tax-filings.ts) computes figures that read the clients.

export function updateClient(db: DbOrTx, id: number, data: ClientUpdate): Client {
  return guardFilings(db, (tx) => {
    requireClient(tx, id);
    if (data.number !== undefined) assertClientNumberFree(tx, data.number, id);
    if (Object.keys(data).length === 0) return requireClient(tx, id);
    return tx.update(clients).set(data).where(eq(clients.id, id)).returning().get();
  });
}

import { HTTPException } from "hono/http-exception";
import type { DbOrTx } from "../db/client";
import { DATA_DIR } from "../lib/paths";
import type { ExpenseWithLines } from "./expenses";

/** Turns an open review entry into an expense draft that has the mail copy as its receipt. */
export async function createExpenseFromReview(_db: DbOrTx, _reviewId: number, _dataDir = DATA_DIR): Promise<ExpenseWithLines> {
  throw new HTTPException(501, { message: "Noch nicht verfügbar" });
}

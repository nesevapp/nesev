import { HTTPException } from "hono/http-exception";
import type { MailView } from "../../shared/mail-inbox";
import type { DbOrTx } from "../db/client";
import { DATA_DIR } from "../lib/paths";

// Showing a stored mail.

const notYet = () => new HTTPException(501, { message: "Noch nicht verfügbar" });

export async function viewMail(_db: DbOrTx, _id: number, _dataDir = DATA_DIR): Promise<MailView> {
  throw notYet();
}

export async function mailHtmlResponse(_db: DbOrTx, _id: number, _dataDir = DATA_DIR): Promise<Response> {
  throw notYet();
}

export async function mailEmlResponse(_db: DbOrTx, _id: number, _dataDir = DATA_DIR): Promise<Response> {
  throw notYet();
}

import { isAbsolute, relative, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { Attachment, Email } from "postal-mime";
import type { MailView } from "../../shared/mail-inbox";
import type { DbOrTx } from "../db/client";
import { mails } from "../db/schema";
import { cleanFileName, cleanText, MESSAGE_MIME, normalizeCid, readMail, recipientsOf, senderOf, sentAtOf } from "../lib/mail-attachments";
import { inlineImages, MAIL_CSP, mailHtmlDocument } from "../lib/mail-html";
import { DATA_DIR } from "../lib/paths";

// Showing a stored mail (receipts/mails/*.eml): the parsed view, its HTML version and the original as a download.

const MAX_TEXT_CHARS = 200_000;

type Mail = typeof mails.$inferSelect;

async function loadMail(db: DbOrTx, id: number, dataDir: string): Promise<{ mail: Mail; bytes: Uint8Array<ArrayBuffer> }> {
  const mail = db.select().from(mails).where(eq(mails.id, id)).get();
  if (!mail) throw new HTTPException(404, { message: "Mail nicht gefunden" });
  const abs = resolve(dataDir, mail.storedPath);
  const rel = relative(dataDir, abs);
  // a restored backup may hold any path
  const file = rel.startsWith("..") || isAbsolute(rel) ? null : Bun.file(abs);
  const bytes = await file?.bytes().catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!bytes) throw new HTTPException(404, { message: "Die gespeicherte Mail fehlt im Datenordner" });
  return { mail, bytes };
}

/** null = can't be parsed */
const parse = (bytes: Uint8Array): Promise<Email | null> =>
  readMail(bytes).then(
    ({ email }) => email,
    () => null,
  );

/** Several lines, without control and bidi characters. */
function bodyText(raw: string): string {
  const text = raw
    .slice(0, MAX_TEXT_CHARS)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]|\p{Cs}|[\u202a-\u202e\u2066-\u2069]/gu, "")
    .trim();
  return raw.length > MAX_TEXT_CHARS ? `${text}\n\n… (gekürzt)` : text;
}

function attachmentName(att: Attachment): string {
  const name = cleanFileName(att.filename ?? "");
  if (name) return name.length <= 150 ? name : `${cleanText(name, 140)}….${/\.(\w{1,8})$/.exec(name)?.[1] ?? "?"}`;
  return MESSAGE_MIME.has(att.mimeType) ? "Weitergeleitete Mail" : "Ohne Namen";
}

/** A mail that can't be parsed still shows what the row knows about it. */
export async function viewMail(db: DbOrTx, id: number, dataDir = DATA_DIR): Promise<MailView> {
  const { mail, bytes } = await loadMail(db, id, dataDir);
  const email = await parse(bytes);
  const inline = email && inlineImages(email);
  const isInline = (att: Attachment) => att.disposition !== "attachment" && !!att.contentId && inline!.has(normalizeCid(att.contentId));
  return {
    id: mail.id,
    sender: mail.sender || (email ? senderOf(email) : ""),
    subject: mail.subject || cleanText(email?.subject ?? "", 300),
    sentAt: mail.sentAt ?? (email && sentAtOf(email)),
    invoiceMissing: mail.invoiceState === "missing",
    to: email ? recipientsOf(email) : "",
    text: bodyText(email?.text ?? ""),
    hasHtml: !!email?.html?.trim(),
    // images shown in the HTML text are part of it
    attachments: (email?.attachments ?? [])
      .filter((att) => !isInline(att))
      .map((att) => ({
        name: attachmentName(att),
        mimeType: cleanText(att.mimeType, 100),
        sizeBytes: (att.content as ArrayBuffer).byteLength,
      })),
    sizeBytes: bytes.byteLength,
  };
}

export async function mailHtmlResponse(db: DbOrTx, id: number, dataDir = DATA_DIR): Promise<Response> {
  const { bytes } = await loadMail(db, id, dataDir);
  const email = await parse(bytes);
  if (!email?.html?.trim()) throw new HTTPException(404, { message: "Diese Mail hat keine HTML-Version" });
  return new Response(mailHtmlDocument(email.html, inlineImages(email)), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": MAIL_CSP,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

/** `attachment` with the subject as file name: ASCII for old clients, the full name in filename* (RFC 5987). */
function emlDisposition(mail: Mail): string {
  // cleaned again after the characters Windows refuses: they may have hidden a leading dot
  const stem = cleanFileName(cleanText(mail.subject, 80).replace(/[<>:"|?*]+/g, " ")) || `Mail-${mail.id}`;
  const ascii = stem.normalize("NFD").replace(/\p{M}+/gu, "").replace(/ß/g, "ss").replace(/[^\w.-]+/g, "_");
  const utf8 = encodeURIComponent(stem).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}.eml"; filename*=UTF-8''${utf8}.eml`;
}

export async function mailEmlResponse(db: DbOrTx, id: number, dataDir = DATA_DIR): Promise<Response> {
  const { mail, bytes } = await loadMail(db, id, dataDir);
  return new Response(bytes, {
    headers: {
      "Content-Type": "message/rfc822",
      "Content-Disposition": emlDisposition(mail),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

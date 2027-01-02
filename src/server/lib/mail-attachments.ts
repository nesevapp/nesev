// Taking a mail apart: receipts, what is left over, sender/subject. The only module that knows postal-mime.

import PostalMime, { type Address, type Attachment, decodeWords, type Email, type PostalMimeOptions } from "postal-mime";
import { RECEIPT_MAX_BYTES } from "../../shared/expenses";
import { MAIL_MAX_RECEIPTS } from "../../shared/mail-inbox";
import { type ReceiptType, sniffReceiptType } from "./receipt-type";

export interface MailReceipt {
  /** cleaned file name; the extension matches the content (addInboxFile goes by the extension) */
  name: string;
  bytes: Uint8Array;
}

export interface ParsedMail {
  messageId: string;
  /** "Name <address>", cleaned and capped, "" if missing */
  sender: string;
  subject: string;
  /** ISO timestamp of the Date header, null if missing or invalid */
  sentAt: string | null;
  receipts: MailReceipt[];
  /** German reasons why the user should look at the mail (attachments not taken, incomplete mail); empty = nothing left over */
  leftovers: string[];
}

/** a mail in a mail in a mail in the fetched mail is still read */
const MAX_FORWARD_DEPTH = 3;
/** forwarded mails read per mail, all levels together: the parser's limits below count per mail */
const MAX_FORWARDS = 50;
const MAX_LEFTOVERS = 30;
const PARSER_LIMITS: PostalMimeOptions = { maxPartCount: 1000, maxNestingDepth: 50 };

const INCOMPLETE = "Mail ist möglicherweise unvollständig";

// --- postal-mime ---------------------------------------------------------------------------------

/** The part of postal-mime's internals used below (missing in its types; the version is pinned, the tests cover it). */
interface MimeNode {
  state: "header" | "body" | "finished";
  /** value: as sent; multipart: the subtype, false also when the boundary is missing */
  contentType: { value: string; parsed: { value: string; params: Record<string, string> }; multipart: string | false };
  contentDisposition: { parsed: { params: Record<string, string> } };
  childNodes: MimeNode[];
  content: ArrayBuffer | null;
}
interface ParserInternals {
  root: MimeNode;
  parse(source: ArrayBufferLike | Uint8Array): Promise<Email>;
  finalize(): Promise<void>;
  collectNode(node: MimeNode, alternative: MimeNode | false, related: boolean): Promise<void>;
}
const ParserBase = PostalMime as unknown as new (options: PostalMimeOptions) => ParserInternals;

/** the types postal-mime decodes as text, which would destroy a file sent under them */
const TEXT_TYPES = new Set(["text/plain", "text/html", "text/calendar", "application/ics"]);
const TEXT_EXT = new Set(["", "txt", "text", "htm", "html"]);
/** names mail servers and programs give to pieces of the mail text */
const TEXT_PIECE = /^(?:att\d+|part[\d.]*|text|body|message|mail)\.(?:txt|html?)$/i;

/** The mail's own text: its first part, or one of the versions (plain, HTML) of a multipart/alternative. */
function isMailText(root: MimeNode, node: MimeNode, alternative: MimeNode | false): boolean {
  let first = root;
  while (first.childNodes[0]) first = first.childNodes[0];
  return node === first || !!alternative;
}

/** a file sent as text: a PDF as text/plain, a text part named daten.xml, or Rechnung.html next to the mail text */
function isFileSentAsText(node: MimeNode, mailText: boolean): boolean {
  const type = node.contentType.parsed;
  if (!node.content || !TEXT_TYPES.has(type.value)) return false;
  const name = node.contentDisposition.parsed.params.filename || type.params.name || "";
  const file = cleanFileName(decodeWords(name));
  if (sniffReceiptType(new Uint8Array(node.content)) || !TEXT_EXT.has(extOf(file))) return true;
  return !mailText && !!file && !TEXT_PIECE.test(file);
}

/** a line that starts a PDF (as is or in base64) or a uuencoded file: broken headers made it part of the text */
function holdsFile(node: MimeNode): boolean {
  if (!node.content || !TEXT_TYPES.has(node.contentType.parsed.value)) return false;
  const text = Buffer.from(node.content);
  return ["JVBERi0", "%PDF-", "begin 644 ", "begin 666 ", "begin 600 "].some((mark) => text.indexOf(mark) === 0 || text.includes(`\n${mark}`));
}

/** a multipart in which no part was found: missing or wrong boundary */
const hasUnreadableMultipart = (node: MimeNode): boolean =>
  (/^\s*multipart\//i.test(node.contentType.value) && node.childNodes.length === 0) || node.childNodes.some(hasUnreadableMultipart);

class MailParser extends ParserBase {
  /** the closing boundary is missing, or a multipart could not be read */
  incomplete = false;
  fileInText = false;

  constructor() {
    // forwarded mails are read by takeApart(): postal-mime would unpack only those not sent as an attachment, and
    // text parts holding a PDF would be lost in them
    super({ ...PARSER_LIMITS, forceRfc822Attachments: true });
  }

  // called at the end of the source; the closing boundary has finished the root part before
  override async finalize() {
    const open = this.root.state !== "finished";
    await super.finalize();
    this.incomplete = (open && this.root.contentType.multipart !== false) || hasUnreadableMultipart(this.root);
  }

  // without "attachment" such a file counts as mail text and never shows up: relabel it, which also keeps its bytes
  override async collectNode(node: MimeNode, alternative: MimeNode | false, related: boolean) {
    if (isFileSentAsText(node, isMailText(this.root, node, alternative))) node.contentType.parsed.value = "application/octet-stream";
    else if (holdsFile(node)) this.fileInText = true;
    return super.collectNode(node, alternative, related);
  }
}

// --- text from strangers -------------------------------------------------------------------------

const cap = (text: string, max: number) => (text.length <= max ? text : [...text].slice(0, max).join("").trim());

/** read of a header at most; far more than any cap below leaves of it */
const MAX_RAW_CHARS = 20_000;

/** One line without control, bidi or zero-width characters. */
export function cleanText(text: string, max: number): string {
  const clean = text
    .slice(0, MAX_RAW_CHARS)
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "") // Cs: half of a surrogate pair
    .replace(/(\p{M}{30})\p{M}+/gu, "$1") // normalize() takes quadratic time on them; no script stacks that many
    .normalize("NFC")
    .replace(/ {2,}/g, " ")
    .trim();
  return cap(clean, max);
}

/** File name without path; "" if nothing usable is left. "10/2026.pdf" is no path, its slash becomes a dash. */
export function cleanFileName(raw: string): string {
  const name = cleanText(raw, 1000);
  const isPath = /^([a-z]:)?[\\/]|^\.{1,2}[\\/]/i.test(name);
  return (isPath ? name.replace(/^.*[\\/]/, "") : name.replace(/[\\/]+/g, "-")).replace(/^[.\s-]+|[.\s]+$/g, "");
}

const extOf = (name: string) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]!.toLowerCase() ?? "";

function receiptName(raw: string | null, type: ReceiptType): string {
  // cleaned without the extension first, or ".pdf" would become "pdf.pdf"
  const stem = cleanFileName(cleanText(raw ?? "", 1000).replace(/\.(pdf|jpe?g|png|webp|hei[cf])$/i, ""));
  return `${cap(stem, 120) || "Beleg"}.${type}`;
}

/** For the leftover texts: „name“, or the MIME type if there is no name. */
function label(att: Attachment): string {
  const name = cleanFileName(att.filename ?? "");
  if (name) return `„${name.length <= 80 ? name : `${cap(name, 70)}….${extOf(name) || "?"}`}“`;
  const mime = cleanText(att.mimeType, 60);
  return mime ? `Anhang ohne Namen (${mime})` : "Anhang ohne Namen";
}

/** "Name <address>", "" if there is neither */
function mailboxText(box: { name?: string; address?: string } | undefined): string {
  // capped separately, so that a long name can't push the address out
  const name = cleanText(box?.name ?? "", 100);
  const address = cleanText(box?.address ?? "", 200);
  if (!address) return name;
  return name && name !== address ? `${name} <${address}>` : address;
}

export function senderOf(email: Email): string {
  const from = email.from ?? email.sender;
  return mailboxText(from?.group ? (from.group[0] ?? { name: from.name, address: "" }) : from);
}

const MAX_RECIPIENTS = 50;

/** The To header, comma-separated; a group gives its members, or its name if it is empty ("undisclosed-recipients"). */
export function recipientsOf(email: Email): string {
  const boxes = (email.to ?? []).flatMap((to: Address) => (to.group ? (to.group.length ? to.group : [{ name: to.name }]) : [to]));
  const texts = boxes.slice(0, MAX_RECIPIENTS).map(mailboxText).filter(Boolean);
  const more = boxes.length - MAX_RECIPIENTS;
  return [...texts, ...(more > 0 ? [`… und ${more} weitere`] : [])].join(", ");
}

/** postal-mime gives an ISO timestamp, or the header as sent if it is no date */
export function sentAtOf(email: Email): string | null {
  const date = email.date ?? "";
  return /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(date) && !Number.isNaN(Date.parse(date)) ? date : null;
}

// --- attachments ---------------------------------------------------------------------------------

const IGNORED_EXT = new Set(["ics", "vcf", "p7s", "asc"]);
const IGNORED_MIME = new Set([
  "text/calendar",
  "application/ics",
  "text/vcard",
  "text/x-vcard",
  "text/directory",
  "application/pkcs7-signature",
  "application/x-pkcs7-signature",
  "application/pgp-signature",
  "application/pgp-keys",
]);
/** calendar entries, contacts and signatures hold no receipt, unless something else hides behind the name */
const holdsReceipt = (bytes: Uint8Array) => {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return file.includes("%PDF-") || file.indexOf("PK\x03\x04") === 0;
};
const ENCRYPTED_EXT = new Set(["p7m", "pgp", "gpg"]);
const ENCRYPTED_MIME = new Set(["application/pgp-encrypted", "application/pkcs7-mime", "application/x-pkcs7-mime"]);
export const MESSAGE_MIME = new Set(["message/rfc822", "message/global"]);
const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "gif", "bmp", "svg", "tif", "tiff", "avif"]);
/** what a file claims to be, by its extension or MIME subtype */
const CLAIMED_TYPE: Record<string, string> = { pdf: "PDF", jpg: "JPG", jpeg: "JPG", png: "PNG", webp: "WebP", heic: "HEIC", heif: "HEIC" };
/** at least one of these makes an attached message a mail */
const MAIL_HEADERS = new Set(["from", "to", "subject", "date", "message-id", "content-type", "received"]);

/** Content-IDs the HTML text refers to (<img src="cid:…">, url(cid:…)). */
export function referencedCids(html: string | undefined): Set<string> {
  const cids = new Set<string>();
  for (const [, ref] of (html ?? "").matchAll(/\bcid:([^"'<>\s]+)/gi)) {
    let cid = ref!.replace(/&(quot|apos|#34|#39);.*$/i, "").replace(/&amp;/gi, "&");
    try {
      cid = decodeURIComponent(cid);
    } catch {
      // a plain "%" in the ID
    }
    cids.add(cid.toLowerCase());
    cids.add(cid.replace(/\).*$/s, "").toLowerCase());
  }
  return cids;
}

export const normalizeCid = (id: string) => id.trim().replace(/^<|>$/g, "").trim().toLowerCase();

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;

/** collected over the mail and the mails forwarded in it */
interface Collected {
  receipts: MailReceipt[];
  leftovers: Set<string>;
  incomplete: boolean;
  forwards: number;
}

/** Why a file that isn't a receipt was left over. */
function leftoverReason(att: Attachment, bytes: Uint8Array, ext: string): string {
  const what = label(att);
  if (bytes.byteLength === 0) return `${what} ist leer`;
  if (isEncrypted(att, bytes, ext)) return `${what} ist verschlüsselt oder signiert und kann nicht gelesen werden`;
  if (/^winmail\.dat$/i.test(att.filename ?? "") || att.mimeType.endsWith("/ms-tnef")) {
    return `${what} (Outlook-Format) kann nicht gelesen werden`;
  }
  const claimed = CLAIMED_TYPE[ext] ?? CLAIMED_TYPE[/^(?:application|image)\/(?:x-)?(\w+)$/.exec(att.mimeType)?.[1] ?? ""];
  return claimed ? `${what} ist kein gültiges ${claimed}` : `${what}: Dateityp nicht unterstützt`;
}

function isEncrypted(att: Attachment, bytes: Uint8Array, ext: string): boolean {
  if (ENCRYPTED_MIME.has(att.mimeType) || ENCRYPTED_EXT.has(ext)) return true;
  // encrypted.asc: the extension alone would pass for a signature
  return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 200)).includes("-----BEGIN PGP MESSAGE");
}

/** A PDF ends with "%%EOF"; some programs append a few bytes. Missing in one that was cut off or damaged on the way. */
function hasPdfEnd(bytes: Uint8Array): boolean {
  const tail = bytes.subarray(-2048);
  return Buffer.from(tail.buffer, tail.byteOffset, tail.byteLength).includes("%%EOF");
}

async function takeAttachment(att: Attachment, email: Email, cids: Set<string>, depth: number, out: Collected): Promise<void> {
  // a view, not a copy; strings only come with other parser options
  const bytes = new Uint8Array(att.content as ArrayBuffer);
  const ext = extOf(cleanFileName(att.filename ?? ""));
  let type = sniffReceiptType(bytes);

  // before the search for a late PDF start: a short forwarded mail may hold an unencoded PDF within its first bytes
  if (!type && (MESSAGE_MIME.has(att.mimeType) || ext === "eml")) return takeForward(att, bytes, depth, out);

  type ??= sniffReceiptType(bytes, { latePdfStart: true });
  const isImage = type ? type !== "pdf" : att.mimeType.startsWith("image/") || IMAGE_EXT.has(ext);
  // no or an unknown disposition: RFC 2183 reads unknown ones as "attachment"
  const attached = !!att.disposition && att.disposition !== "inline";
  if (isImage) {
    const referenced = !!att.contentId && cids.has(normalizeCid(att.contentId));
    // some programs put real attachments into multipart/related too, hence !attached
    const inText = referenced || (!!att.related && !!email.html && !attached);
    if (inText || !att.filename) return;
  }

  if (!type) {
    if (!isEncrypted(att, bytes, ext) && !holdsReceipt(bytes) && (IGNORED_EXT.has(ext) || IGNORED_MIME.has(att.mimeType))) return;
    out.leftovers.add(leftoverReason(att, bytes, ext));
  } else if (isImage && !attached) {
    out.leftovers.add(`${label(att)} ist ein Bild im Mailtext und wurde nicht übernommen`);
  } else if (bytes.byteLength > RECEIPT_MAX_BYTES) {
    out.leftovers.add(`${label(att)} ist zu groß (max. 20 MB)`);
  } else if (out.receipts.some((r) => sameBytes(r.bytes, bytes))) {
    return;
  } else if (out.receipts.length >= MAIL_MAX_RECEIPTS) {
    out.leftovers.add(`${label(att)} nicht übernommen (max. ${MAIL_MAX_RECEIPTS} Belege pro Mail)`);
  } else {
    out.receipts.push({ name: receiptName(att.filename, type), bytes });
    if (type === "pdf" && !hasPdfEnd(bytes)) out.leftovers.add(`${label(att)} wurde übernommen, ist aber möglicherweise unvollständig`);
  }
}

/** A forwarded mail that can't be read is a leftover: the receipts next to it still count. */
async function takeForward(att: Attachment, bytes: Uint8Array, depth: number, out: Collected): Promise<void> {
  const what = `Weitergeleitete Mail${att.filename ? ` ${label(att)}` : ""}`;
  if (bytes.byteLength === 0) {
    out.leftovers.add(`${what} ist leer`);
  } else if (depth >= MAX_FORWARD_DEPTH) {
    out.leftovers.add(`${what} ist zu tief verschachtelt`);
  } else if (out.forwards >= MAX_FORWARDS) {
    out.leftovers.add(`${what} nicht gelesen (max. ${MAX_FORWARDS} weitergeleitete Mails)`);
  } else {
    out.forwards++;
    const inner = await takeApart(bytes, depth + 1, out).catch(() => null);
    if (!inner?.headers.some((h) => MAIL_HEADERS.has(h.key))) out.leftovers.add(`${what} konnte nicht gelesen werden`);
  }
}

/** The mail as postal-mime reads it, except that files sent as text are attachments. Throws beyond the parser's limits. */
export async function readMail(source: Uint8Array): Promise<{ email: Email; incomplete: boolean; fileInText: boolean }> {
  const parser = new MailParser();
  // postal-mime copies a view but not a whole buffer, and it only reads it
  const whole = source.byteLength === source.buffer.byteLength;
  const email = await parser.parse(whole ? source.buffer : source);
  return { email, incomplete: parser.incomplete, fileInText: parser.fileInText };
}

async function takeApart(source: Uint8Array, depth: number, out: Collected): Promise<Email> {
  const { email, incomplete, fileInText } = await readMail(source);
  if (incomplete) out.incomplete = true;
  if (fileInText) out.leftovers.add("Im Mailtext steckt möglicherweise eine Datei");
  const cids = referencedCids(email.html);
  for (const att of email.attachments) await takeAttachment(att, email, cids, depth, out);
  return email;
}

/**
 * Takes a mail apart, including mails forwarded in it. The content decides what an attachment is, not its name or MIME
 * type. Throws if the source is empty or beyond the parser's limits (part count, nesting, header size); everything
 * else that can't be read ends up in `leftovers`. A mail without any receipt is not a leftover by itself.
 */
export async function parseMail(source: Uint8Array): Promise<ParsedMail> {
  if (source.byteLength === 0) throw new Error("Mail ist leer");
  const out: Collected = { receipts: [], leftovers: new Set(), incomplete: false, forwards: 0 };
  const email = await takeApart(source, 0, out);

  const reasons = [...(out.incomplete ? [INCOMPLETE] : []), ...out.leftovers];
  const more = reasons.length - MAX_LEFTOVERS;
  const leftovers = more > 0 ? [...reasons.slice(0, MAX_LEFTOVERS), `… und ${more} weitere`] : reasons;

  return {
    messageId: cleanText(email.messageId ?? "", 500),
    sender: senderOf(email),
    subject: cleanText(email.subject ?? "", 300),
    sentAt: sentAtOf(email),
    receipts: out.receipts,
    leftovers,
  };
}

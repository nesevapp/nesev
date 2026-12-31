import type { Email } from "postal-mime";
import { MESSAGE_MIME, readMail, senderOf, sentAtOf } from "./mail-attachments";

// The text of a stored mail for the Belegerkennung, when the mail itself is the receipt. Mails come from strangers and
// the whole server waits for this, so everything here takes one pass over an input of limited size.

const MAX_HTML_CHARS = 2_000_000;
const MAX_TEXT_CHARS = 50_000;
const MAX_FORWARD_DEPTH = 3;
const MAX_FORWARDS = 5;

/** Forwarded by hand: the sender is then whoever forwarded it, not the supplier. */
export const isForwarded = (subject: string) => /^(fwd?|wg|wtr)\s*:/i.test(subject.trim());

/** "Muster GmbH <rechnung@muster.example>" → "Muster GmbH"; "" if there is only an address. */
export function senderName(sender: string): string {
  const name = sender.replace(/\s*<[^<>]*>$/, "").trim();
  return /\S@\S/.test(name) ? "" : name;
}

/** left out with their content */
const SKIPPED = new Set(["script", "style", "title", "template", "noscript", "svg", "textarea"]);
const BLOCKS = new Set([
  ...["address", "article", "blockquote", "body", "br", "dd", "div", "dl", "dt", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr"],
  ...["li", "main", "ol", "p", "pre", "section", "table", "tbody", "tfoot", "thead", "tr", "ul"],
]);
const ENTITIES: Record<string, string> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "", zwnj: "", zwj: "" },
  ...{ euro: "€", pound: "£", cent: "¢", copy: "©", reg: "®", trade: "™", sect: "§", deg: "°", middot: "·", bull: "•", hellip: "…", times: "×" },
  ...{ ndash: "–", mdash: "—", minus: "−", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bdquo: "„", sbquo: "‚" },
  ...{ auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç" },
};

const decode = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? all;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });

/** Index of the ">" that ends the tag, -1 = none. A ">" in a quoted attribute value doesn't count. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === ">") return i;
    else if (c === '"' || c === "'") quote = c;
  }
  return -1;
}

/** Visible text of a mail's HTML: one line per block or table row, the cells of a row next to each other. */
export function htmlToText(source: string): string {
  const html = source.slice(0, MAX_HTML_CHARS);
  let out = "";
  let at = 0;
  const text = (raw: string) => (out += decode(raw.replace(/\s+/g, " ")));
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    text(html.slice(at, lt === -1 ? html.length : lt));
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }
    const tag = /^<(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(lt, lt + 24));
    if (!tag && !/^<[/!?]/.test(html.slice(lt, lt + 2))) {
      out += "<";
      at = lt + 1;
      continue;
    }
    const gt = tagEnd(html, lt + 1);
    if (gt === -1) break; // the rest is one unfinished tag
    at = gt + 1;
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (BLOCKS.has(name)) out += "\n";
    else if (name === "td" || name === "th") out += "  ";
    else if (!tag[1] && SKIPPED.has(name)) {
      const close = new RegExp(`</${name}`, "gi");
      close.lastIndex = at;
      const end = close.exec(html);
      if (!end) break;
      at = end.index;
    }
  }
  return out;
}

const AMOUNT = /\d[.,]\d{2}(?!\d)/;
/** nothing but an amount with its currency */
const ONLY_AMOUNT = /^(?:[€$£]|[A-Z]{3})?\s?-?\d[\d.,\s]{0,15}[.,]\d{2}\s?(?:[€$£]|[A-Z]{3})?$/;

/**
 * Without links (long and full of digits), invisible characters and empty lines. An amount alone on its line goes to the
 * label before it: "Subtotal" / "€ 8,33" stand in two table cells or blocks.
 */
function tidy(text: string): string {
  const lines = text
    .slice(0, MAX_HTML_CHARS)
    .replace(/\bhttps?:\/\/[^\s<>"')\]]+/gi, "")
    .replace(/[^\P{Cc}\n\t]|\p{Cf}|\p{Cs}|\u034f/gu, "")
    .replace(/[^\S\n\t]/g, " ") // also no-break spaces
    .split("\n")
    .map((line) => line.replace(/[^\S\n]*\t[^\S\n]*/g, "  ").replace(/[^\S\n]{2,}/g, "  ").trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
  const out: string[] = [];
  for (const line of lines) {
    if (out.length && ONLY_AMOUNT.test(line) && !AMOUNT.test(out.at(-1)!)) out[out.length - 1] += `  ${line}`;
    else out.push(line);
  }
  return out.join("\n").slice(0, MAX_TEXT_CHARS);
}

/** What the reader sees: the HTML version, unless only the plain text has the amounts (or there is nothing else). */
function bodyOf(email: Email): string {
  const html = email.html?.trim() ? tidy(htmlToText(email.html)) : "";
  if (AMOUNT.test(html)) return html;
  const plain = tidy(email.text ?? "");
  return AMOUNT.test(plain) || !html ? plain : html;
}

async function collect(source: Uint8Array, depth: number, parts: string[]): Promise<Email> {
  const { email } = await readMail(source);
  const subject = tidy(email.subject ?? "");
  const day = sentAtOf(email)?.slice(0, 10);
  parts.push(
    [
      !isForwarded(subject) && senderOf(email) && `Von: ${senderOf(email)}`,
      subject && `Betreff: ${subject}`,
      day && `Mail vom: ${day.split("-").reverse().join(".")}`,
      bodyOf(email),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  if (depth >= MAX_FORWARD_DEPTH) return email;
  for (const att of email.attachments) {
    if (parts.length > MAX_FORWARDS) break;
    // a damaged attachment doesn't make the mail unreadable
    if (MESSAGE_MIME.has(att.mimeType)) await collect(new Uint8Array(att.content as ArrayBuffer), depth + 1, parts).catch(() => {});
  }
  return email;
}

/**
 * Sender, subject, date and text, then those of mails forwarded in it. `supplier`: the sender's name, "" if it is
 * missing or the mail was forwarded. Throws if the mail can't be read.
 */
export async function mailReceiptText(source: Uint8Array): Promise<{ text: string; supplier: string }> {
  const parts: string[] = [];
  const email = await collect(source, 0, parts);
  const supplier = isForwarded(email.subject ?? "") ? "" : senderName(senderOf(email));
  return { text: parts.join("\n\n").slice(0, MAX_TEXT_CHARS), supplier };
}

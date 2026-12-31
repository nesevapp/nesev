import type { Email } from "postal-mime";
import { normalizeCid, referencedCids } from "./mail-attachments";
import { sniffReceiptType } from "./receipt-type";
import { SANDBOX_CSP } from "./static";

// The HTML version of a mail as a document for a sandboxed iframe. It comes from strangers: MAIL_CSP is the wall (no
// scripts, no requests, opaque origin), the rewriting below a second layer. Only attributes known to be harmless stay,
// so whatever could load, link or run something is gone without having to be listed.

export const MAIL_CSP = `${SANDBOX_CSP}; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;

const MAX_HTML_CHARS = 10_000_000;
/** HTMLRewriter takes quadratic time on nested or unmatched tags, and the whole server waits for it */
const MAX_TAGS = 20_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** more is no real mail, and removing them one by one would take very long */
const MAX_ATTRIBUTES = 200;
/** all embedded images together, each use counted: a mail can show the same one a thousand times */
const MAX_EMBEDDED_BYTES = 25 * 1024 * 1024;

/**
 * Removed with their content. Includes every element whose content is text for the parser: keeping that content without
 * its tag would turn the text into markup. Also SVG and MathML, which have parsing rules and link attributes of their own.
 */
const REMOVED = new Set([
  ...["script", "noscript", "template", "iframe", "noembed", "noframes", "xmp", "plaintext", "textarea", "title", "svg", "math"],
  // void elements
  ...["embed", "base", "link", "meta", "input", "source", "track", "area"],
]);
/** Only the tag goes: the content may be mail text or the fallback for a missing video. */
const UNWRAPPED = new Set([
  ...["form", "button", "select", "datalist", "object", "applet", "video", "audio", "picture", "map", "frameset", "dialog"],
]);
const KEPT_ATTRIBUTES = new Set([
  ...["style", "class", "id", "dir", "lang", "title", "alt", "width", "height", "align", "valign", "bgcolor", "color", "face", "size"],
  ...["border", "cellpadding", "cellspacing", "colspan", "rowspan", "nowrap", "hspace", "vspace", "start", "type", "value", "media", "open"],
]);

const BASE_STYLE =
  "html{background:#fff;color:#000;color-scheme:light}" +
  "body{margin:12px;font:14px/1.45 system-ui,sans-serif;overflow-wrap:break-word}" +
  "img{max-width:100%}pre{white-space:pre-wrap}";

const page = (body: string) => `<!doctype html><meta charset="utf-8"><style>${BASE_STYLE}</style>${body}`;

// --- images --------------------------------------------------------------------------------------

export interface InlineImage {
  mimeType: string;
  bytes: Uint8Array;
}

/** by content, not by the claimed type; no SVG, and no HEIC (most browsers can't show it) */
function imageMime(bytes: Uint8Array): string | null {
  if (/^GIF8[79]a$/.test(String.fromCharCode(...bytes.subarray(0, 6)))) return "image/gif";
  const type = sniffReceiptType(bytes);
  return type === "png" || type === "webp" ? `image/${type}` : type === "jpg" ? "image/jpeg" : null;
}

/** The attached images the HTML text shows, by Content-ID. */
export function inlineImages(email: Email): Map<string, InlineImage> {
  const images = new Map<string, InlineImage>();
  const cids = referencedCids(email.html);
  for (const att of email.attachments) {
    const cid = att.contentId && normalizeCid(att.contentId);
    if (!cid || !cids.has(cid) || images.has(cid)) continue;
    const bytes = new Uint8Array(att.content as ArrayBuffer);
    const mimeType = bytes.byteLength <= MAX_IMAGE_BYTES ? imageMime(bytes) : null;
    if (mimeType) images.set(cid, { mimeType, bytes });
  }
  return images;
}

/** An image already embedded by the sender. */
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]*$/i;

/** Turns "cid:…" into a data: URI; null for everything that isn't an image of this mail. */
function imageEmbedder(images: Map<string, InlineImage>): (url: string) => string | null {
  let left = MAX_EMBEDDED_BYTES;
  return (url) => {
    const ref = /^\s*cid:(.*)$/is.exec(url)?.[1];
    if (ref === undefined) return DATA_IMAGE.test(url.trim()) ? url.trim() : null;
    let decoded = ref;
    try {
      decoded = decodeURIComponent(ref);
    } catch {
      // a plain "%" in the ID
    }
    const image = images.get(normalizeCid(decoded)) ?? images.get(normalizeCid(ref));
    if (!image || image.bytes.byteLength > left) return null;
    left -= image.bytes.byteLength;
    const { buffer, byteOffset, byteLength } = image.bytes;
    return `data:${image.mimeType};base64,${Buffer.from(buffer, byteOffset, byteLength).toString("base64")}`;
  };
}

// --- attributes and CSS ----------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'" };

/** Attribute values come as written. An entity not decoded here stays literal text, as escapeAmp() escapes its "&". */
const decodeEntities = (value: string) =>
  value.replace(/&(?:#x([0-9a-f]{1,8})|#(\d{1,8})|(amp|quot|apos));?/gi, (_, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES[name.toLowerCase()]!;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
/** setAttribute only escapes the quotes */
const escapeAmp = (value: string) => value.replace(/&/g, "&amp;");

/** Lengths are limited to keep it fast on hostile CSS; a longer url() only loses its name. */
const CSS_LOADERS =
  /\burl\((?:\s{0,20}"([^"]{0,500})"\s{0,20}|\s{0,20}'([^']{0,500})'\s{0,20}|([^)"']{0,500}))\)|\b(?:url|src|image|image-set)\s*\(/gi;

/** CSS that can't load anything. Replacements are never empty, so nothing new can form around them. */
function cleanCss(css: string, embed: (url: string) => string | null): string {
  return css
    .replace(/\\/g, " ") // escapes could hide the names below
    .replace(/@import/gi, "@x")
    .replace(/prefers-color-scheme/gi, "x-scheme") // the page is always white
    .replace(CSS_LOADERS, (_, ...groups: (string | undefined)[]) => {
      const url = groups.slice(0, 3).find((g) => typeof g === "string");
      if (url === undefined) return "x(";
      const data = embed(url);
      return data ? `url("${data}")` : "none";
    })
    .replace(/</g, " "); // no "</style>"
}

// --- the document --------------------------------------------------------------------------------

function hasTooManyTags(html: string): boolean {
  let n = 0;
  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at + 1)) if (++n > MAX_TAGS) return true;
  return false;
}

/** Never throws: what can't be rewritten is replaced by a short German text. */
export function mailHtmlDocument(html: string, images: Map<string, InlineImage>): string {
  const embed = imageEmbedder(images);
  let css = "";
  try {
    if (hasTooManyTags(html)) throw new Error("too many tags");
    const body = new HTMLRewriter()
      .on("*", {
        element(el) {
          const tag = el.tagName.toLowerCase();
          const names = [...el.attributes].map(([name]) => name);
          if (REMOVED.has(tag) || names.length > MAX_ATTRIBUTES) return void el.remove();
          if (UNWRAPPED.has(tag)) return void el.removeAndKeepContent();
          const src = tag === "img" ? el.getAttribute("src") : null;
          const style = el.getAttribute("style");
          for (const name of names) if (!KEPT_ATTRIBUTES.has(name.toLowerCase())) el.removeAttribute(name);
          if (style) el.setAttribute("style", escapeAmp(cleanCss(decodeEntities(style), embed)));
          const image = src && embed(decodeEntities(src));
          if (image) el.setAttribute("src", image);
        },
      })
      .on("style", {
        // comes in pieces
        text(chunk) {
          css += chunk.text;
          if (!chunk.lastInTextNode) return void chunk.remove();
          chunk.replace(cleanCss(css, embed), { html: true });
          css = "";
        },
      })
      .onDocument({
        comments(comment) {
          comment.remove();
        },
      })
      .transform(html.slice(0, MAX_HTML_CHARS));
    return page((html.length > MAX_HTML_CHARS ? "<p><em>Lange Mail, gekürzt angezeigt.</em></p>" : "") + body);
  } catch {
    return page("<p>Die HTML-Version dieser Mail kann nicht angezeigt werden.</p>");
  }
}

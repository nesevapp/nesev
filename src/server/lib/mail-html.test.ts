import { describe, expect, test } from "bun:test";
import type { Email } from "postal-mime";
import { type InlineImage, inlineImages, mailHtmlDocument } from "./mail-html";

const PNG = Buffer.from("\x89PNG\r\n\x1a\nabc", "latin1");
const PNG_URI = `data:image/png;base64,${PNG.toString("base64")}`;
const images = new Map<string, InlineImage>([["logo@example.com", { mimeType: "image/png", bytes: PNG }]]);

/** the mail's own part of the document, without the head nesev puts in front */
const rewrite = (html: string) => mailHtmlDocument(html, images).replace(/^<!doctype html>.*?<\/style>/s, "");

describe("mailHtmlDocument", () => {
  test("formatting stays", () => {
    const html = '<table width="600" bgcolor="#eee"><tr><td align="right" style="color:red;padding:4px">Grüße &amp; <b>€ 12,00</b></td></tr></table>';
    expect(rewrite(html)).toBe(html);
    expect(mailHtmlDocument(html, images)).toStartWith('<!doctype html><meta charset="utf-8"><style>html{background:#fff');
  });

  test("scripts, frames, embedded documents and head elements go", () => {
    const cases = [
      "<script>alert(1)</script>",
      '<SCRIPT SRC="https://example.com/x.js"></SCRIPT>',
      '<iframe src="https://example.com/">x</iframe>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<embed src="https://example.com/x">',
      '<base href="https://example.com/">',
      '<link rel="stylesheet" href="https://example.com/x.css">',
      '<link rel="dns-prefetch" href="//example.com">',
      '<meta http-equiv="refresh" content="0;url=https://example.com/">',
      '<svg><image href="https://example.com/x.png"/><a xlink:href="https://example.com/"><text>x</text></a><script>alert(1)</script></svg>',
      '<math><maction actiontype="statusline" xlink:href="javascript:alert(1)">x</maction></math>',
      "<title>x</title>",
      "<!--[if mso]><img src=https://example.com/x.png><![endif]-->",
      '<input type="image" src="https://example.com/x.png" formaction="https://example.com/">',
    ];
    for (const html of cases) expect({ html, out: rewrite(`<p>a</p>${html}<p>b</p>`) }).toEqual({ html, out: "<p>a</p><p>b</p>" });
  });

  test("event handlers and unknown attributes go, in every spelling", () => {
    expect(rewrite("<p onclick=alert(1)>a</p>")).toBe("<p>a</p>");
    expect(rewrite('<img src=x OnError="alert(1)" alt="Logo">')).toBe('<img alt="Logo">');
    expect(rewrite("<b/onmouseover=alert(1)/x=y>a</b>")).toBe("<b>a</b>");
    expect(rewrite('<body onload="alert(1)" background="https://example.com/x.png">a')).toBe("<body>a");
    expect(rewrite('<td background="https://example.com/x.png" ping=x srcset=y>a</td>')).toBe("<td>a</td>");
  });

  test("links are inert, their text stays", () => {
    expect(rewrite('<a href="https://example.com/" target="_blank" ping="https://example.com/p" class="btn">Zur Rechnung</a>')).toBe('<a class="btn">Zur Rechnung</a>');
    expect(rewrite("<a href='java&#115;cript:alert(1)'>x</a>")).toBe("<a>x</a>");
    expect(rewrite('<map name=m><area href="https://example.com/" shape=default></map>')).toBe("");
  });

  test("forms can't be submitted", () => {
    expect(rewrite('<form action="https://example.com/"><p>Zahlen</p><button formaction="https://example.com/">Jetzt</button><textarea><img src=x></textarea></form>')).toBe("<p>Zahlen</p>Jetzt");
  });

  test("only images of the mail are shown", () => {
    expect(rewrite('<img src="https://example.com/pixel.gif" width="1">')).toBe('<img width="1">');
    expect(rewrite('<img src="//example.com/x.png" srcset="https://example.com/2x.png 2x">')).toBe("<img>");
    expect(rewrite('<img alt="Logo" src="cid:logo@example.com">')).toBe(`<img alt="Logo" src="${PNG_URI}">`);
    expect(rewrite("<img src='CID:logo%40example.com'>")).toBe(`<img src="${PNG_URI}">`);
    expect(rewrite("<img src=cid:logo&#64;example.com>")).toBe(`<img src="${PNG_URI}">`);
    expect(rewrite('<img src="cid:other@example.com">')).toBe("<img>");
    // already embedded by the sender: real image types only
    expect(rewrite(`<img src="${PNG_URI}">`)).toBe(`<img src="${PNG_URI}">`);
    expect(rewrite('<img src="data:image/svg+xml;base64,PHN2Zz4=">')).toBe("<img>");
    expect(rewrite('<img src="data:text/html,<script>alert(1)</script>">')).toBe("<img>");
    // the second src would count if only the first were replaced
    expect(rewrite('<img src="a" src="https://example.com/x.png">')).toBe("<img>");
  });

  test("video, audio, picture and object leave only their fallback", () => {
    expect(rewrite('<video src="https://example.com/x.mp4" poster="https://example.com/x.png"><source src="https://example.com/x"><p>Kein Video</p></video>')).toBe("<p>Kein Video</p>");
    expect(rewrite('<picture><source srcset="https://example.com/x.webp"><img src="https://example.com/x.png"></picture>')).toBe("<img>");
    expect(rewrite('<audio src="https://example.com/x.mp3"></audio><object data="https://example.com/x"><b>x</b></object>')).toBe("<b>x</b>");
  });

  test("CSS loads nothing, in style elements and attributes", () => {
    const css = (rule: string) => /<style>(.*)<\/style>/s.exec(rewrite(`<style>${rule}</style>`))![1]!;
    expect(css("p{color:red}@media (max-width:600px){p{color:blue}}")).toBe("p{color:red}@media (max-width:600px){p{color:blue}}");
    expect(css("p{background:#fff url(https://example.com/x.png) no-repeat}")).toBe("p{background:#fff none no-repeat}");
    expect(css("p{background:URL( 'https://example.com/x.png' )}")).toBe("p{background:none}");
    expect(css('p{background:url("cid:logo@example.com")}')).toBe(`p{background:url("${PNG_URI}")}`);
    for (const rule of [
      '@import "https://example.com/x.css";',
      "@import url(https://example.com/x.css);",
      "@\\69mport 'https://example.com/x.css';",
      "p{background:u\\72l(https://example.com/x.png)}",
      "p{background:\\75\\72\\6c(https://example.com/x.png)}",
      'p{background:-webkit-image-set("https://example.com/x.png" 1x)}',
      'p{background:image-set("https://example.com/x.png" 1x)}',
      "p{background:url(https://example.com/x.png",
      `p{background:url(https://example.com/${"x".repeat(5000)})}`,
      '@font-face{src:url("https://example.com/x.woff")}',
    ]) {
      expect({ rule, out: css(rule) }).toEqual({ rule, out: expect.not.stringMatching(/\\|@import|(?:url|src|image|image-set)\s*\(/i) });
    }
    // nothing the cleaning removes may leave a closing tag behind
    expect(css("<\\/style><img src=x>")).not.toContain("<");

    expect(rewrite('<p style="background:url(https://example.com/x.png);color:red">a</p>')).toBe('<p style="background:none;color:red">a</p>');
    expect(rewrite('<p style="background:&#117;rl(&quot;https://example.com/x.png&quot;)">a</p>')).toBe('<p style="background:none">a</p>');
    expect(rewrite('<p style="background:url&lpar;https://example.com/x.png&rpar;">a</p>')).toBe('<p style="background:url&amp;lpar;https://example.com/x.png&amp;rpar;">a</p>');
    expect(rewrite('<p style="font-family:&quot;A&quot;">a</p>')).toBe('<p style="font-family:&quot;A&quot;">a</p>');
  });

  test("broken and nested markup", () => {
    // one element named "scr<script", for browsers too
    expect(rewrite("<scr<script src=x>ipt>alert(1)</script>")).toBe("<scr<script>ipt>alert(1)</script>");
    // the content of these is text for the parser and must not become markup
    for (const tag of ["noscript", "xmp", "noembed", "noframes", "textarea", "title", "plaintext"]) {
      expect({ tag, out: rewrite(`<p>a</p><${tag}><img src=x onerror=alert(1)></${tag}>`) }).toEqual({ tag, out: "<p>a</p>" });
    }
    expect(rewrite('<noscript><p title="</noscript><img src=x onerror=alert(1)>">')).toBe('<img>">');
    expect(rewrite("<select><style><img src=x onerror=alert(1)></style></select>")).not.toContain("<img");
    expect(rewrite("<svg><style><img src=x onerror=alert(1)></style></svg>")).toBe("");
    expect(rewrite("<p>a<img src=x\n<img src=y onerror=alert(1)>b")).toBe("<p>a<img>b");
    expect(rewrite("<image src=https://example.com/x.png>b")).toBe("<image>b");
  });

  test("more tags than any real mail has: not shown instead of blocking the server", () => {
    const start = performance.now();
    expect(mailHtmlDocument("<b>".repeat(100_000) + "</i>".repeat(100_000), new Map())).toContain("kann nicht angezeigt werden");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("hostile input stays fast", () => {
    const n = 2_000_000;
    const started = performance.now();
    rewrite(`<style>${`url(${" ".repeat(20)}`.repeat(n / 24)}</style>`);
    rewrite(`<p style="${"url(".repeat(n / 4)}">`);
    expect(rewrite(`<p ${Array.from({ length: 100_000 }, (_, i) => `a${i}`).join(" ")}>x</p>b`)).toBe("b");
    // seconds to minutes if a step were quadratic
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("embedded images are limited in total, long mails are cut", () => {
    const big = new Map([["a", { mimeType: "image/png", bytes: new Uint8Array(4 * 1024 * 1024) }]]);
    const out = mailHtmlDocument('<img src="cid:a">'.repeat(50), big);
    expect(out.match(/data:image/g)).toHaveLength(6);
    const long = mailHtmlDocument(`<p>${"x".repeat(80_000)}</p>`.repeat(130), images);
    expect(long.length).toBeLessThan(10_001_000);
    expect(long).toContain("gekürzt");
  });
});

test("inlineImages: referenced images by content; no SVG, nothing unreferenced or renamed", () => {
  const att = (contentId: string, bytes: Uint8Array, mimeType = "image/png") => ({ filename: null, mimeType, disposition: "inline" as const, contentId, content: bytes });
  const email = {
    headers: [],
    headerLines: [],
    html: '<img src="cid:a@example.com"><img src="cid:b"><img src="cid:c">',
    attachments: [
      att("<A@example.com>", PNG, "application/octet-stream"),
      att("<b>", Buffer.from("<svg onload=alert(1)>"), "image/png"),
      att("<c>", Buffer.from("GIF89a..")),
      att("<d>", PNG),
    ],
  } satisfies Email;
  expect([...inlineImages(email)].map(([cid, i]) => [cid, i.mimeType])).toEqual([["a@example.com", "image/png"], ["c", "image/gif"]]);
});

import { describe, expect, test } from "bun:test";
import { extractWithRules } from "../services/receipt-heuristics";
import { htmlToText, mailReceiptText } from "./mail-text";

const bytes = (raw: string) => new TextEncoder().encode(raw.replace(/\n/g, "\r\n"));
const HEAD = `From: "Muster Musik" <no-reply@musik.example>
To: eva@example.com
Subject: Deine Rechnung
Date: Mon, 05 Oct 2026 10:00:00 +0200
MIME-Version: 1.0
`;
const html = (body: string) => `Content-Type: text/html; charset=utf-8\n\n${body}\n`;
const both = (text: string, body: string) =>
  `Content-Type: multipart/alternative; boundary="b"\n\n--b\nContent-Type: text/plain; charset=utf-8\n\n${text}\n--b\n${html(body)}--b--\n`;

const INVOICE = `<html><head><title>x</title><style>td{width:99,99px}</style></head><body>
  <!-- 77,77 --><table><tr><td>Abo Premium</td></tr></table>
  <table><tr><td><p>Zwischensumme</p></td><td><p>&euro;&nbsp;8,33</p></td></tr>
  <tr><td>20&#160;% USt</td><td>€ 1,66</td></tr><tr><td><b>Gesamt</b></td><td><b>€ 9,99</b></td></tr></table>
  <a href="https://musik.example/r/12,34">Rechnung ansehen</a><script>"55,55"</script></body></html>`;

describe("mailReceiptText", () => {
  test("HTML invoice: sender, subject, date, and each amount next to its label", async () => {
    const { text, supplier } = await mailReceiptText(bytes(HEAD + html(INVOICE)));
    expect(supplier).toBe("Muster Musik");
    expect(text.split("\n")).toEqual([
      "Von: Muster Musik <no-reply@musik.example>",
      "Betreff: Deine Rechnung",
      "Mail vom: 05.10.2026",
      "Abo Premium",
      "Zwischensumme  € 8,33",
      "20 % USt  € 1,66",
      "Gesamt  € 9,99",
      "Rechnung ansehen",
    ]);
    const { fields } = extractWithRules(text, {});
    expect(fields.taxLines?.value).toEqual([{ taxRateBp: 2000, netCents: 833, taxCents: 166, grossCents: 999 }]);
    expect(fields).toMatchObject({ grossCents: { value: 999 }, issueDate: { value: "2026-10-05" } });
  });

  test("the version with the amounts wins, the HTML one if both have them", async () => {
    const body = async (raw: string) => (await mailReceiptText(bytes(HEAD + raw))).text.split("\n").slice(3).join("\n");
    expect(await body(both("Bitte HTML einschalten.", "<p>Summe 9,99 EUR</p>"))).toBe("Summe 9,99 EUR");
    expect(await body(both("Summe 9,99 EUR", "<p>Siehe Text.</p>"))).toBe("Summe 9,99 EUR");
    expect(await body(both("Summe 9,99 EUR gesamt", "<p>Summe</p><p>9,99 EUR</p>"))).toBe("Summe  9,99 EUR");
    expect(await body(both("Nur Text", "<p></p>"))).toBe("Nur Text");
  });

  test("forwarded: the forwarder is not the supplier; mails forwarded as attachments are read too", async () => {
    const fwd = HEAD.replace("Deine Rechnung", "WG: Deine Rechnung").replace("Muster Musik", "Eva Muster");
    const raw = `${fwd}Content-Type: multipart/mixed; boundary="m"\n\n--m\nContent-Type: text/plain\n\nzur Ablage\n--m\nContent-Type: message/rfc822\nContent-Disposition: attachment\n\n${HEAD}${html("<p>Summe 9,99 EUR</p>")}\n--m--\n`;
    const { text, supplier } = await mailReceiptText(bytes(raw));
    expect(supplier).toBe("");
    expect(text).not.toContain("Eva Muster");
    expect(text).toContain("Von: Muster Musik");
    expect(text).toContain("Summe 9,99 EUR");
  });
});

test("long runs of spaces don't block the server, in text, HTML and subject", async () => {
  const gaps = [" ", " \t", "\u00a0"].map((gap) => gap.repeat(200_000));
  const mails = gaps.flatMap((gap) => [
    `${HEAD}Content-Type: text/plain; charset=utf-8\n\na${gap}b 1,00\n`,
    HEAD + html(`<p>a${gap}b${gap.replace(/[^ ]/g, "&nbsp;")}c 1,00</p>`),
    `From: a@musik.example\nSubject: a${gap}b\n\nx 1,00\n`,
  ]);
  const start = performance.now();
  for (const mail of mails) expect((await mailReceiptText(bytes(mail))).text).toMatch(/a {1,2}b/);
  expect(performance.now() - start).toBeLessThan(5000); // was minutes
});

test("gaps in a line: one space stays, a tab or several spaces become two", async () => {
  const body = "a b\tc \t d  e   f\u00a0g\u00a0\u00a0h \n\t 1,00";
  const { text } = await mailReceiptText(bytes(`Subject: x\nContent-Type: text/plain; charset=utf-8\n\n${body}\n`));
  expect(text).toBe("Betreff: x\na b  c  d  e  f g  h  1,00");
});

describe("htmlToText", () => {
  test("keeps text that only looks like markup, decodes entities once", () => {
    expect(htmlToText("a < b &amp;lt; c &uuml; &#8364; &unknown; <img alt='x > y'>z").trim()).toBe("a < b &lt; c ü € &unknown; z");
  });

  test("hostile markup of full size is handled in one pass", () => {
    const pieces = ["<", "<a ", "<!--", "<a b='", "<script>", "<svg></svg ", "&", "<div>", "</"];
    const start = performance.now();
    for (const p of pieces) htmlToText(p.repeat(2_000_000 / p.length));
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

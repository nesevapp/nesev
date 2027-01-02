import { describe, expect, test } from "bun:test";
import { RECEIPT_MAX_BYTES } from "../../shared/expenses";
import { MAIL_MAX_RECEIPTS } from "../../shared/mail-inbox";
import { cleanText, parseMail, recipientsOf, readMail, referencedCids } from "./mail-attachments";

// Mails are built here instead of kept as .eml files: line ends and binary bytes stay exact, and each test shows what
// is special about its mail. All data invented.

const latin1 = (s: string) => Buffer.from(s, "latin1");
/** all byte values and every kind of line end: any text decoding on the way would show */
const ALL_BYTES = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), latin1("\r\n\n\r \t\r\n")]);
const pdf = (id = "1") => Buffer.concat([latin1(`%PDF-1.4\n% ${id}\n`), ALL_BYTES, latin1("%%EOF\n")]);
const JPG = Buffer.concat([latin1("\xff\xd8\xff\xe0"), ALL_BYTES]);
const PNG = Buffer.concat([latin1("\x89PNG\r\n\x1a\n"), ALL_BYTES]);
const WEBP = latin1("RIFF\0\0\0\0WEBPVP8 ");
const HEIC = latin1("\0\0\0\x18ftypheic\0\0\0\0mif1heic");
const GIF = latin1("GIF89a\0\0");
const ZIP = latin1("PK\x03\x04\x14\0\0\0");

type Body = string | Buffer;
const join = (...parts: Body[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/.{76}/g, "$&\r\n");

/** one part: header lines and body */
const part = (headers: string[], body: Body) => join(`${headers.join("\r\n")}\r\n\r\n`, body);
const text = (body = "Guten Tag,\r\nanbei die Rechnung.") => part(["Content-Type: text/plain; charset=utf-8"], body);
const html = (body: string) => part(["Content-Type: text/html; charset=utf-8"], body);
/** base64 file part; `disposition` null = no Content-Disposition */
const file = (
  name: string | null,
  bytes: Uint8Array,
  { type = "application/octet-stream", disposition = "attachment" as string | null, cid = "" } = {},
) =>
  part(
    [
      `Content-Type: ${type}${name !== null && disposition === null ? `; name="${name}"` : ""}`,
      ...(disposition === null ? [] : [`Content-Disposition: ${disposition}${name === null ? "" : `; filename="${name}"`}`]),
      ...(cid ? [`Content-ID: <${cid}>`] : []),
      "Content-Transfer-Encoding: base64",
    ],
    b64(bytes),
  );

let boundaries = 0;
const multipart = (subtype: string, parts: Buffer[], { close = true } = {}) => {
  const b = `=_grenze${++boundaries}`;
  return part(
    [`Content-Type: multipart/${subtype}; boundary="${b}"`],
    join(...parts.flatMap((p) => [`--${b}\r\n`, p, "\r\n"]), close ? `--${b}--\r\n` : ""),
  );
};
const HEADERS = [
  "From: Muster GmbH <rechnung@example.com>",
  "To: empfang@example.com",
  "Subject: Rechnung 17",
  "Date: Mon, 5 Oct 2026 10:00:00 +0200",
  "Message-ID: <a17@example.com>",
];
/** `body` is a part: its headers continue the mail's */
const mail = (body: Buffer, headers = HEADERS) => join(`${headers.join("\r\n")}\r\nMIME-Version: 1.0\r\n`, body);
const mixed = (...parts: Buffer[]) => mail(multipart("mixed", [text(), ...parts]));
const forward = (inner: Buffer, disposition: string | null = null, name = "Fwd.eml") =>
  part(
    ["Content-Type: message/rfc822", ...(disposition ? [`Content-Disposition: ${disposition}; filename="${name}"`] : [])],
    inner,
  );

const parse = async (source: Buffer) => {
  const mail = await parseMail(source);
  return { ...mail, names: mail.receipts.map((r) => r.name) };
};
/** nothing taken, nothing left over */
const expectIgnored = async (source: Buffer) => {
  const { names, leftovers } = await parse(source);
  expect({ names, leftovers }).toEqual({ names: [], leftovers: [] });
};
const expectLeftover = async (source: Buffer, ...leftovers: string[]) => {
  const got = await parse(source);
  expect({ names: got.names, leftovers: got.leftovers }).toEqual({ names: [], leftovers });
};
const expectReceipt = async (source: Buffer, name: string, bytes: Uint8Array) => {
  const got = await parse(source);
  expect({ names: got.names, leftovers: got.leftovers }).toEqual({ names: [name], leftovers: [] });
  expect(Buffer.compare(got.receipts[0]!.bytes, bytes)).toBe(0);
};

describe("headers", () => {
  test("sender, subject, date, Message-ID", async () => {
    const got = await parse(mixed(file("r.pdf", pdf())));
    expect(got.sender).toBe("Muster GmbH <rechnung@example.com>");
    expect(got.subject).toBe("Rechnung 17");
    expect(got.sentAt).toBe("2026-10-05T08:00:00.000Z");
    expect(got.messageId).toBe("<a17@example.com>");
  });

  test("missing headers, invalid date", async () => {
    const none = await parse(mail(text(), ["X-Test: 1"]));
    expect(none).toMatchObject({ messageId: "", sender: "", subject: "", sentAt: null });
    for (const date of ["gestern", "", "2026-13-45T00:00:00Z"]) {
      expect((await parse(mail(text(), [`Date: ${date}`]))).sentAt).toBeNull();
    }
    expect((await parse(mail(text(), ["From: rechnung@example.com"]))).sender).toBe("rechnung@example.com");
  });

  test("decoded, NFC, without control and bidi characters, capped", async () => {
    const word = (s: string) => `=?utf-8?B?${Buffer.from(s).toString("base64")}?=`;
    const got = await parse(
      mail(text(), [
        `From: ${word("Mu\u0308ller\u202e & \u0007So\u0308hne")} <rechnung@example.com>`,
        `Subject: ${word("  Rechnung\r\n\tfu\u0308r\u2066 Oktober\u200b ")}`,
      ]),
    );
    expect(got.sender).toBe("Müller & Söhne <rechnung@example.com>");
    expect(got.subject).toBe("Rechnung für Oktober");

    const long = await parse(
      mail(text(), [`From: ${"N".repeat(900)} <rechnung@example.com>`, `Subject: ${"😀".repeat(900)}`, `Message-ID: <${"i".repeat(900)}@example.com>`]),
    );
    expect(long.sender).toBe(`${"N".repeat(100)} <rechnung@example.com>`);
    expect(long.subject).toBe("😀".repeat(300));
    expect(long.messageId).toHaveLength(500);
  });
});

describe("hostile headers don't block the server", () => {
  /** generous: the quadratic versions took many times longer */
  const LIMIT_MS = 1500;
  const timed = async <T>(run: () => T | Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await run();
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    return result;
  };
  const MARKS = "\u0301\u0323".repeat(50_000);

  test("combining marks without end in subject, sender, recipient and file name", async () => {
    const source = mail(multipart("mixed", [text(), file(`a${MARKS}.pdf`, pdf())]), [
      `From: a${MARKS} <rechnung@example.com>`,
      `To: a${MARKS} <empfang@example.com>`,
      `Subject: a${MARKS}`,
    ]);
    const parsed = await timed(() => parseMail(source));
    expect(parsed.subject).toStartWith("\u1ea1"); // a with the dot below
    expect(parsed.sender).toEndWith("<rechnung@example.com>");
    expect(parsed.receipts).toHaveLength(1);
    const { email } = await readMail(source);
    expect(await timed(() => recipientsOf(email))).toEndWith("<empfang@example.com>");
  });

  test("brackets in a Content-ID", async () => {
    await timed(() => referencedCids(`<img src="cid:${")".repeat(200_000)}%0Ax">`));
  });

  test("cleanText gives the same for real text", () => {
    const before = (raw: string, max: number) => {
      const clean = raw
        .replace(/\s+/g, " ")
        .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
        .normalize("NFC")
        .replace(/ {2,}/g, " ")
        .trim();
      return clean.length <= max ? clean : [...clean].slice(0, max).join("").trim();
    };
    const bits = [..."aZ9 \t\n\u00a0\u200b\u202e\u0301\u0323\u0308\ud800\udc00", "🧾", "👩‍💻", "ü", "u\u0308", "한", "한", "Việt", "\r\n "];
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    for (let i = 0; i < 3000; i++) {
      const raw = Array.from({ length: Math.floor(random() * 60) }, () => bits[Math.floor(random() * bits.length)]).join("");
      for (const max of [5, 20, 300]) expect(cleanText(raw, max)).toBe(before(raw, max));
    }
    expect(cleanText("🧾".repeat(2000), 1000)).toBe("🧾".repeat(1000));
    expect(cleanText("한".repeat(2000), 1000)).toBe("한".repeat(1000));
  });
});

describe("receipts", () => {
  test("PDF as attachment, inline, without a disposition", async () => {
    for (const disposition of ["attachment", "inline", null]) {
      await expectReceipt(mixed(file("Rechnung.pdf", pdf(), { type: "application/pdf", disposition })), "Rechnung.pdf", pdf());
    }
  });

  test("PDF belonging to the HTML text is still a receipt", async () => {
    const related = multipart("related", [html('<a href="cid:p1">PDF</a>'), file("r.pdf", pdf(), { disposition: "inline", cid: "p1" })]);
    await expectReceipt(mail(related), "r.pdf", pdf());
  });

  test("wrong MIME type: the bytes stay as they are, whatever the transfer encoding", async () => {
    await expectReceipt(mixed(file("r.pdf", pdf())), "r.pdf", pdf());
    for (const type of ["text/plain", "text/html", "text/calendar", "message/rfc822", "image/jpeg"]) {
      for (const disposition of ["attachment", "inline", null]) {
        await expectReceipt(mixed(file("r.pdf", pdf(), { type, disposition })), "r.pdf", pdf());
      }
    }
    await expectReceipt(mixed(part(["Content-Type: text/plain", "Content-Transfer-Encoding: binary"], pdf())), "Beleg.pdf", pdf());
  });

  test("stray bytes before the PDF", async () => {
    const bytes = join("\r\n\r\n", pdf());
    await expectReceipt(mixed(file("r.pdf", bytes)), "r.pdf", bytes);
    await expectReceipt(mixed(file("r.pdf", bytes, { type: "text/plain", disposition: "inline" })), "r.pdf", bytes);
  });

  test("the mail itself is a PDF", async () => {
    await expectReceipt(mail(file("Scan.pdf", pdf(), { type: "application/pdf", disposition: null })), "Scan.pdf", pdf());
    await expectReceipt(mail(file(null, pdf(), { type: "application/pdf", disposition: null })), "Beleg.pdf", pdf());
  });

  test("images as real attachments, by content", async () => {
    await expectReceipt(mixed(file("a.jpeg", JPG, { type: "image/jpeg" })), "a.jpg", JPG);
    await expectReceipt(mixed(file("a.png", PNG, { type: "image/png" })), "a.png", PNG);
    await expectReceipt(mixed(file("a.webp", WEBP)), "a.webp", WEBP);
    await expectReceipt(mixed(file("IMG_1.HEIC", HEIC, { type: "image/heic" })), "IMG_1.heic", HEIC);
  });

  test("two PDFs, also with the same name; identical bytes count once", async () => {
    const two = await parse(mixed(file("r.pdf", pdf("1")), file("r.pdf", pdf("2"))));
    expect(two.names).toEqual(["r.pdf", "r.pdf"]);
    expect(two.leftovers).toEqual([]);
    await expectReceipt(mixed(file("r.pdf", pdf()), file("Kopie.pdf", pdf())), "r.pdf", pdf());
    await expectReceipt(mixed(file("r.pdf", pdf()), forward(mixed(file("r.pdf", pdf())))), "r.pdf", pdf());
  });
});

describe("images in the mail text", () => {
  const logo = (opts: Parameters<typeof file>[2]) => file("logo.png", PNG, { type: "image/png", ...opts });

  test("related or referenced by the HTML: ignored", async () => {
    await expectIgnored(mail(multipart("related", [html('<img src="cid:l1@x">'), logo({ disposition: "inline", cid: "l1@x" })])));
    await expectIgnored(mail(multipart("related", [html("<p>x</p>"), logo({ disposition: null, cid: "l1@x" })])));
    // referenced, but in multipart/mixed and marked as attachment
    for (const ref of ['<img src="cid:l1@x">', "<img src=CID:L1%40x>", "<p style='background:url(cid:l1@x)'>", '<p style="background:url(&quot;cid:l1@x&quot;)">']) {
      await expectIgnored(mail(multipart("mixed", [html(ref), logo({ cid: "l1@x" })])));
    }
    const gif = file("pixel.gif", GIF, { type: "image/gif", disposition: "inline", cid: "g1" });
    await expectIgnored(mail(multipart("related", [html('<img src="cid:g1">'), gif])));
  });

  test("without a file name: ignored", async () => {
    await expectIgnored(mixed(file(null, PNG, { type: "image/png", disposition: "inline" })));
    await expectIgnored(mixed(file(null, JPG)));
    await expectIgnored(mixed(file(null, GIF, { type: "image/gif", disposition: null })));
  });

  test("attachment with a Content-ID nobody refers to: receipt", async () => {
    // "scan1" must not match the reference to "scan10"
    const parts = [html('<img src="cid:scan10">'), file("Scan.jpg", JPG, { cid: "scan1" })];
    await expectReceipt(mail(multipart("mixed", parts)), "Scan.jpg", JPG);
    await expectReceipt(mail(multipart("related", parts)), "Scan.jpg", JPG);
  });

  test("inline with a file name the HTML doesn't refer to: left over", async () => {
    const want = "„IMG_7.jpg“ ist ein Bild im Mailtext und wurde nicht übernommen";
    const photo = (disposition: string | null) => file("IMG_7.jpg", JPG, { type: "image/jpeg", disposition });
    await expectLeftover(mail(multipart("mixed", [html("<p>Foto:</p>"), photo("inline"), html("<p>LG</p>")])), want);
    await expectLeftover(mixed(photo(null)), want);
  });
});

describe("ignored and left over", () => {
  test("calendar, contact, signature: ignored by name or MIME type", async () => {
    const txt = latin1("BEGIN:X\r\nEND:X\r\n");
    for (const name of ["termin.ics", "kontakt.VCF", "smime.p7s", "signature.asc"]) await expectIgnored(mixed(file(name, txt)));
    for (const type of ["text/calendar", "text/vcard", "application/pkcs7-signature", "application/pgp-signature"]) {
      await expectIgnored(mixed(file(null, txt, { type, disposition: null })));
    }
  });

  test("anything else: left over with its name", async () => {
    for (const name of ["belege.zip", "daten.xml", "Rechnung.docx", "tabelle.csv", "scan.tiff", "programm.exe", "notiz.txt"]) {
      await expectLeftover(mixed(file(name, ZIP)), `„${name}“: Dateityp nicht unterstützt`);
    }
    await expectLeftover(mixed(file(null, ZIP, { type: "application/zip" })), "Anhang ohne Namen (application/zip): Dateityp nicht unterstützt");
    await expectLeftover(mixed(file("winmail.dat", ZIP, { type: "application/ms-tnef" })), "„winmail.dat“ (Outlook-Format) kann nicht gelesen werden");
    // a named file sent as inline text would otherwise pass for mail text
    await expectLeftover(mixed(file("daten.xml", latin1("<x/>"), { type: "text/plain", disposition: "inline" })), "„daten.xml“: Dateityp nicht unterstützt");
  });

  test("a ZIP with an uncompressed PDF is no PDF", async () => {
    await expectLeftover(mixed(file("r.zip", join(ZIP, pdf()))), "„r.zip“: Dateityp nicht unterstützt");
  });

  test("not what it claims to be, or empty", async () => {
    await expectLeftover(mixed(file("r.pdf", latin1("<html>Fehler 404</html>"), { type: "application/pdf" })), "„r.pdf“ ist kein gültiges PDF");
    await expectLeftover(mixed(file("r.pdf", latin1("Fehler"), { type: "text/plain", disposition: "inline" })), "„r.pdf“ ist kein gültiges PDF");
    await expectLeftover(mixed(file("r.jpg", latin1("x"), { type: "image/jpeg" })), "„r.jpg“ ist kein gültiges JPG");
    await expectLeftover(mixed(file(null, latin1("x"), { type: "application/pdf" })), "Anhang ohne Namen (application/pdf) ist kein gültiges PDF");
    await expectLeftover(mixed(file("r.pdf", latin1(""), { type: "application/pdf" })), "„r.pdf“ ist leer");
  });

  test("encrypted mail", async () => {
    const pgp = multipart("encrypted", [
      file(null, latin1("Version: 1"), { type: "application/pgp-encrypted", disposition: null }),
      file("encrypted.asc", latin1("-----BEGIN PGP MESSAGE-----\n\nabc")),
    ]);
    const reason = "ist verschlüsselt oder signiert und kann nicht gelesen werden";
    await expectLeftover(mail(pgp), `Anhang ohne Namen (application/pgp-encrypted) ${reason}`, `„encrypted.asc“ ${reason}`);
    await expectLeftover(mail(file("smime.p7m", latin1("0\x80"), { type: "application/pkcs7-mime" })), `„smime.p7m“ ${reason}`);
  });

  test("receipt over the size limit", async () => {
    const big = Buffer.alloc(RECEIPT_MAX_BYTES + 1, 0x20);
    big.write("%PDF-1.4");
    big.write("%%EOF", RECEIPT_MAX_BYTES - 6);
    await expectLeftover(mixed(file("r.pdf", big)), "„r.pdf“ ist zu groß (max. 20 MB)");
    await expectReceipt(mixed(file("r.pdf", big.subarray(0, RECEIPT_MAX_BYTES))), "r.pdf", big.subarray(0, RECEIPT_MAX_BYTES));
  });

  test("too many receipts", async () => {
    const files = Array.from({ length: MAIL_MAX_RECEIPTS + 1 }, (_, i) => file(`r${i + 1}.pdf`, pdf(String(i))));
    const got = await parse(mixed(...files, file("Kopie.pdf", pdf("0"))));
    expect(got.receipts).toHaveLength(MAIL_MAX_RECEIPTS);
    expect(got.leftovers).toEqual([`„r21.pdf“ nicht übernommen (max. 20 Belege pro Mail)`]);
  });

  test("a long list of leftovers is cut", async () => {
    const got = await parse(mixed(...Array.from({ length: 40 }, (_, i) => file(`d${i}.zip`, ZIP))));
    expect(got.leftovers).toHaveLength(31);
    expect(got.leftovers.at(-1)).toBe("… und 10 weitere");
  });

  test("mail without attachments: nothing left over", async () => {
    await expectIgnored(mail(html("<p>Ihre Rechnung: 12,00 Euro</p>")));
    await expectIgnored(mail(multipart("alternative", [text(), html("<p>x</p>")])));
  });
});

describe("forwarded mails", () => {
  const inner = mixed(file("Rechnung.pdf", pdf()), file("x.zip", ZIP));

  test("inline and as attachment, also base64 or only named .eml", async () => {
    const variants = [
      forward(inner),
      forward(inner, "inline"),
      forward(inner, "attachment"),
      file("Fwd.eml", inner, { type: "message/rfc822" }),
      file("Fwd.eml", inner),
    ];
    for (const fwd of variants) {
      const got = await parse(mixed(fwd));
      expect(got.names).toEqual(["Rechnung.pdf"]);
      expect(Buffer.compare(got.receipts[0]!.bytes, pdf())).toBe(0);
      expect(got.leftovers).toEqual(["„x.zip“: Dateityp nicht unterstützt"]);
      expect(got.subject).toBe("Rechnung 17"); // of the outer mail
    }
  });

  test("a short forwarded mail with an unencoded PDF is a mail, not a PDF with stray bytes", async () => {
    const raw = mail(part(["Content-Type: application/pdf; name=r.pdf", "Content-Transfer-Encoding: binary"], pdf()), ["Subject: x"]);
    const got = await parse(mixed(forward(raw, "attachment")));
    expect(got.names).toEqual(["r.pdf"]);
    expect(Buffer.from(got.receipts[0]!.bytes.subarray(0, pdf().length)).equals(pdf())).toBe(true);
  });

  test("images belong to the text of their own mail", async () => {
    const withLogo = mail(multipart("mixed", [html('<img src="cid:l1">'), file("logo.png", PNG, { cid: "l1" })]));
    await expectIgnored(mixed(forward(withLogo)));
  });

  test("three levels deep, not more", async () => {
    const nest = (levels: number) => {
      let m = mixed(file("r.pdf", pdf()));
      for (let i = 0; i < levels; i++) m = mixed(forward(m, "attachment", `ebene${levels - i}.eml`));
      return m;
    };
    await expectReceipt(nest(3), "r.pdf", pdf());
    await expectLeftover(nest(4), "Weitergeleitete Mail „ebene4.eml“ ist zu tief verschachtelt");
  });

  test("unreadable: left over, the receipts next to it are taken", async () => {
    const parts = Array.from({ length: 1100 }, () => text("x"));
    for (const bad of [mail(multipart("mixed", parts)), latin1("kein Mailinhalt")]) {
      const got = await parse(mixed(file("r.pdf", pdf()), forward(bad, "attachment")));
      expect(got.names).toEqual(["r.pdf"]);
      expect(got.leftovers).toEqual(["Weitergeleitete Mail „Fwd.eml“ konnte nicht gelesen werden"]);
    }
    await expectLeftover(mixed(forward(latin1(""), "attachment")), "Weitergeleitete Mail „Fwd.eml“ ist leer");
  });
});

describe("damaged and absurd mails", () => {
  const INCOMPLETE = "Mail ist möglicherweise unvollständig";

  test("closing boundary missing: receipts taken, mail left over", async () => {
    const cut = mail(multipart("mixed", [text(), file("r.pdf", pdf())], { close: false }));
    for (const source of [cut, mixed(forward(cut))]) {
      const got = await parse(source);
      expect(got.names).toEqual(["r.pdf"]);
      expect(got.leftovers).toEqual([INCOMPLETE]);
    }
  });

  test("closing boundary as the last bytes, without a line break: complete", async () => {
    await expectReceipt(mixed(file("r.pdf", pdf())).subarray(0, -2), "r.pdf", pdf());
  });

  test("a multipart whose parts can't be found", async () => {
    const lost = part(['Content-Type: multipart/mixed; boundary="a"'], join("--b\r\n", file("r.pdf", pdf()), "\r\n--b--"));
    await expectLeftover(mixed(lost), INCOMPLETE);
    await expectLeftover(mail(part(["Content-Type: multipart/mixed"], "--b\r\n\r\nx\r\n--b--\r\n")), INCOMPLETE);
  });

  test("empty, too many parts, nested too deep: throws", async () => {
    await expect(parseMail(new Uint8Array())).rejects.toThrow("Mail ist leer");
    await expect(parseMail(mail(multipart("mixed", Array.from({ length: 1100 }, () => text("x")))))).rejects.toThrow();
    let deep = text();
    for (let i = 0; i < 60; i++) deep = multipart("mixed", [deep]);
    await expect(parseMail(mail(deep))).rejects.toThrow();
  });

  test("a view into a larger buffer", async () => {
    const source = mixed(file("r.pdf", pdf()));
    const view = join("vorher\r\n", source, "nachher").subarray(8, 8 + source.length);
    await expectReceipt(view, "r.pdf", pdf());
  });
});

describe("file names", () => {
  const nameOf = async (filename: string, bytes: Uint8Array = pdf()) => {
    const p = part([`Content-Type: application/pdf`, `Content-Disposition: attachment; ${filename}`, "Content-Transfer-Encoding: base64"], b64(bytes));
    return (await parse(mixed(p))).names[0];
  };

  test("umlauts: RFC 2047, RFC 2231 (also split), raw UTF-8, NFC", async () => {
    expect(await nameOf('filename="=?utf-8?Q?Rechnung_f=C3=BCr_M=C3=A4rz.pdf?="')).toBe("Rechnung für März.pdf");
    expect(await nameOf('filename="=?iso-8859-1?Q?Geb=FChr.pdf?="')).toBe("Gebühr.pdf");
    expect(await nameOf("filename*=UTF-8''Rechnung%20f%C3%BCr%20M%C3%A4rz.pdf")).toBe("Rechnung für März.pdf");
    expect(await nameOf("filename*0*=UTF-8''Geb%C3;\r\n filename*1*=%BChr;\r\n filename*2=.pdf")).toBe("Gebühr.pdf");
    expect(await nameOf('filename="Gebühr.pdf"')).toBe("Gebühr.pdf");
    expect(await nameOf(`filename="Gebu\u0308hr.pdf"`)).toBe("Gebühr.pdf");
  });

  test("no name, or nothing left of it", async () => {
    for (const filename of ["x=1", 'filename=""', 'filename=".pdf"', 'filename="../"', 'filename=" .. .pdf"', "filename*=UTF-8''%E2%80%AE.pdf"]) {
      expect(await nameOf(filename)).toBe("Beleg.pdf");
    }
  });

  test("the extension follows the content", async () => {
    expect(await nameOf('filename="r.PDF"')).toBe("r.pdf");
    expect(await nameOf('filename="r.pdf"', JPG)).toBe("r.jpg");
    expect(await nameOf('filename="r.exe"')).toBe("r.exe.pdf");
    expect(await nameOf('filename="Rechnung Nr. 5"')).toBe("Rechnung Nr. 5.pdf");
  });

  test("hostile names", async () => {
    expect(await nameOf('filename="../../x.pdf"')).toBe("x.pdf");
    expect(await nameOf('filename="/etc/x.pdf"')).toBe("x.pdf");
    expect(await nameOf("filename*=UTF-8''..%5C..%5Cx.pdf")).toBe("x.pdf");
    expect(await nameOf('filename="C:\\\\Belege\\\\x.pdf"')).toBe("x.pdf");
    expect(await nameOf('filename="Rechnung 10/2026.pdf"')).toBe("Rechnung 10-2026.pdf");
    expect(await nameOf("filename*=UTF-8''Rechnung%E2%80%AEfdp.exe")).toBe("Rechnungfdp.exe.pdf");
    expect(await nameOf("filename*=UTF-8''a%00b%0D%0A%20%20c.pdf")).toBe("ab c.pdf");
    expect(await nameOf(`filename="${"ä".repeat(500)}.pdf"`)).toBe(`${"ä".repeat(120)}.pdf`);
  });

  test("leftovers name the cleaned file", async () => {
    await expectLeftover(mixed(file("../../x.zip", ZIP)), "„x.zip“: Dateityp nicht unterstützt");
    const [reason] = (await parse(mixed(file(`${"a".repeat(500)}.zip`, ZIP)))).leftovers;
    expect(reason).toBe(`„${"a".repeat(70)}….zip“: Dateityp nicht unterstützt`);
  });
});

describe("damaged or hidden receipts are taken or reported, never dropped silently", () => {
  test("a PDF that was cut off is taken and reported", async () => {
    const whole = pdf();
    const { names, leftovers } = await parse(mixed(file("Rechnung.pdf", whole.subarray(0, whole.length / 2))));
    expect(names).toEqual(["Rechnung.pdf"]);
    expect(leftovers).toEqual(["„Rechnung.pdf“ wurde übernommen, ist aber möglicherweise unvollständig"]);
  });

  test("Rechnung.html next to the mail text without 'attachment' is reported", async () => {
    for (const disposition of ["inline", null]) {
      const name = disposition ? "" : '; name="Rechnung.html"';
      const invoice = part(
        [`Content-Type: text/html${name}`, ...(disposition ? ['Content-Disposition: inline; filename="Rechnung.html"'] : [])],
        "<h1>Rechnung</h1>",
      );
      const { names, leftovers } = await parse(mixed(file("agb.pdf", pdf()), invoice));
      expect(names).toEqual(["agb.pdf"]);
      expect(leftovers).toEqual(["„Rechnung.html“: Dateityp nicht unterstützt"]);
    }
  });

  test("pieces of the mail text with a name are no files", async () => {
    const named = (name: string) => part([`Content-Type: text/html; name="${name}"`], "<p>Hallo</p>");
    await expectIgnored(mixed(named("ATT00001.htm")));
    await expectIgnored(mail(multipart("alternative", [text(), named("newsletter.html")])));
    await expectIgnored(mail(multipart("mixed", [named("nachricht.html")])));
  });

  test("a signature or calendar entry holding a receipt is reported", async () => {
    const signed = join(latin1("0\x80\x06\x09"), pdf());
    for (const f of [file("rechnung.pdf.p7s", signed, { type: "application/pkcs7-signature" }), file("r.ics", ZIP)]) {
      expect((await parse(mixed(f))).leftovers).toHaveLength(1);
    }
    await expectIgnored(mixed(file("smime.p7s", latin1("0\x80\x06\x09"), { type: "application/pkcs7-signature" })));
  });

  test("a file that ended up in the mail text is reported", async () => {
    for (const body of [`\r\n${b64(pdf())}`, "Hallo\r\nbegin 644 rechnung.pdf\r\nM...\r\nend"]) {
      expect((await parse(mail(multipart("mixed", [text(), text(body)])))).leftovers).toEqual(["Im Mailtext steckt möglicherweise eine Datei"]);
    }
  });
});

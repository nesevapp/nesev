// A stand-in for `nesev desktop` that speaks the same stdout protocol and serves a test page with every kind of
// link, popup and download the nesev web UI uses. For testing the shell without the real server:
//
//   NESEV_DESKTOP_SIDECAR=desktop/test/fake-sidecar.sh bun run desktop:dev
//
// FAKE_SIDECAR_MODE (or the content of the file FAKE_SIDECAR_MODE_FILE, re-read on every start): ok (default) | error (NESEV_ERROR + exit 1) | silent-exit (stderr line, exit 2, no NESEV_ERROR)
//   | attach (NESEV_READY attached=true with FAKE_ATTACH_URL, exit 0) | crash (exit 3 FAKE_CRASH_MS after ready)
//   | stubborn (ignores stdin EOF and SIGTERM: the shell must SIGKILL it) | slow (ready after FAKE_SLOW_MS)
// The page POSTs what happened to /report; the server prints it as `REPORT …` (lands in the shell log).

import { existsSync, readFileSync } from "node:fs";

const modeFile = process.env.FAKE_SIDECAR_MODE_FILE;
const mode = (modeFile && existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : process.env.FAKE_SIDECAR_MODE) || "ok";
const out = (line: string) => process.stdout.write(`${line}\n`);

if (process.argv[2] !== "desktop") {
  console.error(`fake sidecar: expected "desktop", got ${process.argv.slice(2).join(" ")}`);
  process.exit(64);
}
out(`fake sidecar pid ${process.pid}, mode ${mode}, cwd ${process.cwd()}`);
out(`PATH=${process.env.PATH}`);
out(`NESEV_DATA_DIR=${process.env.NESEV_DATA_DIR ?? ""}`);

if (mode === "error") {
  out(`NESEV_ERROR ${JSON.stringify({ message: "Der Datenordner /nicht/da ist nicht erreichbar." })}`);
  process.exit(1);
}
if (mode === "silent-exit") {
  console.error("Error: something went wrong early");
  process.exit(2);
}
if (mode === "attach") {
  out(`NESEV_READY ${JSON.stringify({ url: process.env.FAKE_ATTACH_URL, pid: 1, attached: true, setup: false })}`);
  process.exit(0);
}

// a one-page PDF ("nesev Testdokument")
function pdf(): Uint8Array<ArrayBuffer> {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = "BT /F1 24 Tf 72 760 Td (nesev Testdokument) Tj ET";
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body) as Uint8Array<ArrayBuffer>;
}

const page = `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Fake nesev</title>
<style>body{font:14px system-ui;margin:24px}a,button{display:block;margin:6px 0}#drop{border:2px dashed #999;padding:20px;margin-top:12px}</style></head><body>
<h1>Fake nesev</h1>
<p id="info"></p>
<a id="ext-same" href="https://example.com/">extern (gleicher Tab)</a>
<a id="ext-blank" href="https://example.com/?blank" target="_blank" rel="noreferrer">extern (target=_blank)</a>
<a id="pdf-blank" href="/doc.pdf" target="_blank" rel="noreferrer">PDF in neuem Tab</a>
<button id="pdf-later">window.open("") dann PDF</button>
<button id="pdf-blob">Blob-PDF in neuem Tab</button>
<a id="csv-download" href="/export.csv" download>CSV mit download-Attribut</a>
<button id="pdf-attachment">PDF als Anhang (location.assign)</button>
<a id="mailto" href="mailto:test@example.com">mailto</a>
<a id="internal" href="/page2">interne Seite</a>
<button id="confirm">window.confirm</button>
<input id="file" type="file">
<div id="drop">Datei hier ablegen</div>
<script>
const report = (what) => fetch("/report", { method: "POST", body: JSON.stringify(what) });
document.getElementById("info").textContent = location.href + " zoom-test";
document.getElementById("pdf-later").onclick = () => {
  const w = window.open("", "_blank");
  report({ event: "pdf-later-opened", gotWindow: !!w });
  setTimeout(() => { if (w) w.location.href = "/doc.pdf"; }, 300);
};
document.getElementById("pdf-blob").onclick = async () => {
  const w = window.open("", "_blank");
  const blob = await (await fetch("/doc.pdf")).blob();
  const url = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
  report({ event: "pdf-blob", gotWindow: !!w, url });
  if (w) w.location.href = url; else window.open(url, "_blank");
};
document.getElementById("pdf-attachment").onclick = () => window.location.assign("/doc.pdf?download=1");
document.getElementById("confirm").onclick = () => report({ event: "confirm", result: window.confirm("Ungespeicherte Änderungen verwerfen?") });
document.getElementById("file").onchange = (e) => report({ event: "file", name: e.target.files[0]?.name });
const drop = document.getElementById("drop");
drop.ondragover = (e) => e.preventDefault();
drop.ondrop = (e) => { e.preventDefault(); report({ event: "drop", files: [...e.dataTransfer.files].map((f) => f.name) }); };
report({ event: "loaded", href: location.href, title: document.title });
</script></body></html>`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.FAKE_PORT ?? 0),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/") return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname === "/page2") return new Response("<!doctype html><title>Seite 2</title><p>Seite 2</p><script>fetch('/report',{method:'POST',body:JSON.stringify({event:'page2'})})</script>", { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname === "/doc.pdf") {
      const headers: Record<string, string> = { "content-type": "application/pdf" };
      headers["content-disposition"] = `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="RE-2026-0001.pdf"`;
      return new Response(pdf(), { headers });
    }
    if (url.pathname === "/export.csv")
      return new Response("Nummer;Betrag\nRE-2026-0001;120,00\n", { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="rechnungen.csv"' } });
    if (url.pathname === "/report" && req.method === "POST") {
      out(`REPORT ${await req.text()}`);
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  },
});

const ready = () => out(`NESEV_READY ${JSON.stringify({ url: `http://127.0.0.1:${server.port}`, pid: process.pid, attached: false, setup: false })}`);
if (mode === "slow") setTimeout(ready, Number(process.env.FAKE_SLOW_MS ?? 20000));
else ready();

if (mode === "crash") setTimeout(() => process.exit(3), Number(process.env.FAKE_CRASH_MS ?? 3000));

const stop = (why: string) => {
  if (mode === "stubborn") {
    out(`ignoring ${why}`);
    return;
  }
  out(`stopping (${why})`);
  server.stop(true);
  process.exit(0);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.stdin.on("end", () => stop("stdin EOF"));
process.stdin.resume();

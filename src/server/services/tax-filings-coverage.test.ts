import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The lock on filed periods (tax-filings.ts) only works if every write that can move reported figures goes through
// guardFilings() or guardEach(). This list classifies every mutating route; a new one fails the first test until it is
// added here. "guarded" = the route or the service function it calls runs in one of them (second test); anything else =
// why it can't change figures.

const G = "guarded";
const DRAFTS = "drafts only (409 once finalized); drafts are in no report";
const APP = "app settings / files, no figures";
const CLASSIFIED: Record<string, Record<string, string>> = {
  articles: {
    "POST /": APP,
    "PUT /:id": "catalog only, documents keep their own items",
    "POST /:id/archive": APP,
    "POST /:id/unarchive": APP,
    "DELETE /:id": "clears the article reference of items, not their amounts",
  },
  assets: { "POST /": G, "PUT /:id": G, "POST /:id/disposal": G, "DELETE /:id/disposal": G, "DELETE /:id": G },
  bank: {
    "POST /accounts": APP,
    "PUT /accounts/:id": "name, IBAN, auto-match mode",
    "POST /accounts/:id/archive": APP,
    "POST /accounts/:id/unarchive": APP,
    "DELETE /accounts/:id": "refused while bookings are allocated; unallocated bookings are in no report",
    "POST /accounts/:id/import/preview": "read only",
    "POST /accounts/:id/import": "new bookings are unallocated; its auto-match leaves out what would change a filed period (guardEach)",
    "DELETE /imports/:id": "deletes unallocated bookings only",
    "POST /transactions/:id/match": G,
    "DELETE /transactions/:id/match": G,
    "DELETE /matches/:id": G,
    "POST /transactions/:id/ignore": "refused while allocated; unallocated bookings are in no report",
    "POST /transactions/:id/unignore": "only bookings without allocations are ignored",
    "POST /auto-match": G,
  },
  chat: {
    "POST /conversations": APP,
    "PATCH /conversations/:id": APP,
    "DELETE /conversations/:id": APP,
    "POST /conversations/:id/messages": "tools call the same API in-process",
    "POST /conversations/:id/confirm": "tools call the same API in-process",
    "POST /conversations/:id/uploads": APP,
    "POST /conversations/:id/feedback": APP,
    "DELETE /conversations/:id/feedback/:messageId": APP,
    "PUT /settings": APP,
    "POST /warm": APP,
  },
  clients: {
    "POST /": "a new client has no documents",
    "PUT /:id": G,
    "POST /:id/archive": APP,
    "POST /:id/unarchive": APP,
    "DELETE /:id": "refused while documents exist",
  },
  "document-imports": {
    "POST /documents/:id/undo": G,
    "POST /upload": "staging only",
    "POST /analyze": "staging only",
    "POST /:id/cancel": "staging only",
    "POST /dismiss": "staging only",
    "POST /:id/import": G,
  },
  documents: {
    "POST /": DRAFTS,
    "PUT /:id": DRAFTS,
    "DELETE /:id": DRAFTS,
    "POST /:id/finalize": G,
    "POST /:id/status": G,
    "POST /:id/convert-to-invoice": `${DRAFTS}; the offer's status is in no report`,
    "POST /:id/credit-note": DRAFTS,
    "POST /:id/duplicate": DRAFTS,
  },
  expenses: {
    "POST /": G,
    "POST /drafts": "expenses without lines are in no report",
    "PUT /:id": G,
    "POST /:id/paid": G,
    "POST /:id/attachment": "receipt file only",
    "DELETE /:id/attachment": "receipt file only",
    "POST /:id/receipt/crop": "receipt file only",
    "POST /:id/receipt/restore": "receipt file only",
    "DELETE /:id": G,
  },
  export: {
    "PUT /accounting-settings": APP,
    "POST /backups": APP,
    "POST /restore": "staged; replaces the whole database incl. its filings on the next start",
    "POST /restore/confirm": "see /restore",
    "DELETE /restore": APP,
    "POST /restart": APP,
  },
  forecast: { "PUT /settings": APP },
  "mail-inbox": {
    "POST /test": APP,
    "PUT /": APP,
    "POST /enabled": APP,
    "POST /fetch": APP,
    "DELETE /": APP,
    "POST /reviews/done": APP,
    "POST /reviews/retry": APP,
    "POST /reviews/:id/expense": "creates an expense without lines, which is in no report",
  },
  mails: { "POST /:id/invoice-ok": "a mark for the user; only hints depend on it" },
  "receipt-inbox": {
    "POST /scan": APP,
    "PUT /folder": APP,
    "POST /upload": APP,
    "POST /convert": "creates expenses without lines, which are in no report",
    "POST /dismiss": APP,
  },
  receipts: {
    "POST /analyze": "results never overwrite saved data",
    "POST /:id/cancel": APP,
    "POST /:id/applied": "timestamp only",
    "PUT /settings": APP,
    "POST /helper/build": APP,
    "POST /llamacpp/test": APP,
  },
  "recurring-expenses": {
    "POST /links": "forecast only",
    "DELETE /links/:expenseId": "forecast only",
    "POST /": "forecast only",
    "PUT /:id": "forecast only",
    "DELETE /:id": "forecast only",
  },
  recurring: {
    "POST /run": "creates drafts; the automatic finalize is guarded (refused → stays a draft with the reason)",
    "POST /": APP,
    "PUT /:id": "future invoices only",
    "DELETE /:id": "generated invoices stay",
    "POST /:id/generate": "see /run",
  },
  reminders: {
    "PUT /settings": APP,
    "POST /": "dunning fees are in no report",
    "POST /bulk": "dunning fees are in no report",
    "PUT /:id": "dunning fees are in no report",
    "DELETE /:id": "dunning fees are in no report",
    "POST /:id/finalize": "dunning fees are in no report",
    "POST /:id/sent": APP,
  },
  settings: { "PUT /": G, "PUT /numbering": "numbers of future documents", "POST /logo": APP, "DELETE /logo": APP },
  setup: { "POST /check": APP, "POST /browse": APP, "POST /complete": APP, "POST /restore": "first start, empty data dir", "POST /reveal": APP },
  "tax-filings": { "POST /": "the filing itself", "POST /:id/reopen": "the filing itself" },
  "tax-years": { "PUT /:year": G },
  "tax-status": { "POST /": G, "PUT /:id": G, "DELETE /:id": G },
  templates: {
    "POST /": APP,
    "PUT /:id": APP,
    "POST /:id/default": APP,
    "POST /:id/base-pdf": APP,
    "DELETE /:id/base-pdf": APP,
    "DELETE /:id": APP,
  },
  transcribe: { "POST /": APP, "PUT /settings": APP },
  units: { "PUT /": APP },
  update: { "PUT /": APP },
};

const ROUTES_DIR = join(import.meta.dir, "../routes");
/** start of a mutating route in a route file: method and path */
const ROUTE_RE = /^\s*\.(post|put|patch|delete)\(\s*"([^"]+)"/gm;
const routeKey = (m: RegExpMatchArray) => `${m[1]!.toUpperCase()} ${m[2]!.replaceAll("{[0-9]+}", "")}`;

test("every mutating route is classified (guarded, or why it can't change reported figures)", () => {
  const found: Record<string, string[]> = {};
  for (const name of readdirSync(ROUTES_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const source = readFileSync(join(ROUTES_DIR, name), "utf8");
    const routes = [...source.matchAll(ROUTE_RE)].map(routeKey);
    if (routes.length) found[name.replace(/\.ts$/, "")] = routes.sort();
  }
  const listed = Object.fromEntries(Object.entries(CLASSIFIED).map(([k, v]) => [k, Object.keys(v).sort()]));
  expect(found).toEqual(listed);
});

test("a route listed as guarded runs in a guard itself or calls a service function that does", () => {
  const GUARD = /\b(guardFilings|guardEach)\(/;
  const guardedFunctions = new Set<string>();
  for (const name of readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "tax-filings.ts")) {
    const source = readFileSync(join(import.meta.dir, name), "utf8");
    for (const m of source.matchAll(/^export (?:async )?function (\w+)\([\s\S]*?^\}/gm)) if (GUARD.test(m[0])) guardedFunctions.add(m[1]!);
  }
  const unguarded: string[] = [];
  let checked = 0;
  for (const [name, routes] of Object.entries(CLASSIFIED)) {
    const source = readFileSync(join(ROUTES_DIR, `${name}.ts`), "utf8");
    for (const m of source.matchAll(ROUTE_RE)) {
      if (routes[routeKey(m)] !== G) continue;
      checked++;
      const rest = source.slice(m.index + m[0].length);
      const handler = rest.slice(0, rest.search(/^\s*\.(get|post|put|patch|delete)\(|^export default/m));
      const calls = [...handler.matchAll(/\b(\w+)\(/g)].map((c) => c[1]!);
      if (!GUARD.test(handler) && !calls.some((c) => guardedFunctions.has(c))) unguarded.push(`${name}: ${routeKey(m)}`);
    }
  }
  expect(unguarded).toEqual([]);
  expect(checked).toBe(Object.values(CLASSIFIED).flatMap((r) => Object.values(r)).filter((v) => v === G).length);
});

// The guards that sit in routes, and the 409 as the client sees it. In a subprocess: importing app.ts opens the data dir.
const SCRIPT = `
import { app } from "./src/server/app";
import { db } from "./src/server/db";
import { bankAccounts, bankTransactions } from "./src/server/db/schema";
import { seedSeller } from "./src/server/services/test-seller";
import { setTaxStatus } from "./src/server/services/tax-status-write";
seedSeller(db);
setTaxStatus(db, { vatBasis: "cash" });
const out = {};
const call = async (method, path, body) => {
  const res = await app.request("http://localhost/api" + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
// fixed, not "last year": tax-params has no amounts for later years, and an unsupported year has no year-end figures
const year = 2025;
const step = async (name, ...args) => { const r = await call(...args); out[name] = { status: r.status, error: r.body.error }; return r.body; };
const client = await step("client", "POST", "/clients", { type: "company", name: "Wien GmbH", country: "AT" });
const inv = await step("invoice", "POST", "/documents", { type: "invoice", clientId: client.id, issueDate: year + "-02-10", items: [{ title: "Arbeit", quantity: 1000, unitPriceCents: 100000, taxRateBp: 2000 }] });
await step("finalize", "POST", "/documents/" + inv.id + "/finalize");
await step("paid", "POST", "/documents/" + inv.id + "/status", { action: "paid", paidAt: year + "-02-20" });
// a second invoice, paid by a bank booking
const inv2 = await step("invoice2", "POST", "/documents", { type: "invoice", clientId: client.id, issueDate: year + "-05-10", items: [{ title: "Arbeit", quantity: 1000, unitPriceCents: 10000, taxRateBp: 2000 }] });
await step("finalize2", "POST", "/documents/" + inv2.id + "/finalize");
const account = db.insert(bankAccounts).values({ name: "Giro" }).returning().get().id;
const booking = db.insert(bankTransactions).values({ accountId: account, bookingDate: year + "-05-20", amountCents: 12000, importHash: "a" }).returning().get().id;
await step("match", "POST", "/bank/transactions/" + booking + "/match", { allocations: [{ documentId: inv2.id, amountCents: 12000 }] });
const asset = { name: "Laptop", acquisitionDate: year + "-03-01", inServiceDate: year + "-03-01", costCents: 300000, usefulLifeYears: 3 };
const a = await step("asset", "POST", "/assets", asset);
const yearFiling = async () => ({ kind: "year", periodKey: String(year), filedOn: year + 1 + "-01-01", expected: (await call("GET", "/tax-years/" + year)).body.figures });
const unseen = { ...(await yearFiling()), expected: undefined };
await step("fileUnseen", "POST", "/tax-filings", unseen);
const stale = await yearFiling();
stale.expected.sections.summary[0].amountCents += 1;
await step("fileStale", "POST", "/tax-filings", stale);
const filing = await step("file", "POST", "/tax-filings", await yearFiling());
await step("fileAgain", "POST", "/tax-filings", await yearFiling());
await step("status:unpaid", "POST", "/documents/" + inv.id + "/status", { action: "unpaid", removeAllocations: true });
// also when the payment is a bank allocation that the request removes
await step("status:unpaidBank", "POST", "/documents/" + inv2.id + "/status", { action: "unpaid", removeAllocations: true });
await step("asset:create", "POST", "/assets", asset);
await step("asset:update", "PUT", "/assets/" + a.id, { usefulLifeYears: 5 });
await step("asset:notes", "PUT", "/assets/" + a.id, { notes: "ok" });
await step("asset:dispose", "POST", "/assets/" + a.id + "/disposal", { disposalKind: "scrapped", disposalDate: year + "-12-30" });
await step("asset:delete", "DELETE", "/assets/" + a.id);
const status = { validFrom: year + "-01-01", smallBusiness: true, vatBasis: "cash", note: "" };
await step("taxStatus:create", "POST", "/tax-status", status);
const later = await step("taxStatusLater", "POST", "/tax-status", { ...status, validFrom: "2100-01-01" });
await step("taxStatus:update", "PUT", "/tax-status/" + later.periods.at(-1).id, status);
await step("taxStatus:first", "PUT", "/tax-status/" + later.periods[0].id, status);
await step("answers:change", "PUT", "/tax-years/" + year, { transitPassCents: 40000 });
await step("answers:noEffect", "PUT", "/tax-years/" + year, { hasRentalIncome: false });
await step("answers:employers", "PUT", "/tax-years/" + year, { employers: 0 });
await step("answers:form", "PUT", "/tax-years/" + year, { incomeType: "gewerbe" });
await step("answers:oldBranch", "PUT", "/tax-years/" + year, { branchCode: "620" });
await step("answers:bad", "PUT", "/tax-years/" + year, { unknownField: 1 });
await step("reopenWithoutReason", "POST", "/tax-filings/" + filing.id + "/reopen", { reason: " " });
await step("reopen", "POST", "/tax-filings/" + filing.id + "/reopen", { reason: "Laptop verschrottet" });
await step("asset:disposeReopened", "POST", "/assets/" + a.id + "/disposal", { disposalKind: "scrapped", disposalDate: year + "-12-30" });
const st = await call("GET", "/tax-filings/status?kind=year&period=" + year);
out.state = { state: st.body.state, changed: st.body.comparison.filter((r) => r.changed).map((r) => r.section + ":" + r.key) };
await step("refile", "POST", "/tax-filings", await yearFiling());
await step("asset:undoDisposal", "DELETE", "/assets/" + a.id + "/disposal");
await step("noDelete", "DELETE", "/tax-filings/" + filing.id);
out.list = (await call("GET", "/tax-filings?year=" + year)).body.length;
console.log("RESULT" + JSON.stringify(out));
`;

describe("over HTTP", () => {
  let dir = "";
  let out: Record<string, { status: number; error?: string }> & { state?: unknown; list?: unknown } = {};
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nesev-filings-http-"));
    const run = Bun.spawnSync([process.execPath, "-e", SCRIPT], {
      cwd: join(import.meta.dir, "../../.."),
      env: { ...process.env, NESEV_DATA_DIR: dir, NESEV_CONFIG_DIR: join(dir, "cfg"), NESEV_API_URL: "http://127.0.0.1:9" },
    });
    const line = run.stdout.toString().split("\n").find((l) => l.startsWith("RESULT"));
    if (!line) throw new Error(run.stderr.toString());
    out = JSON.parse(line.slice("RESULT".length));
    for (const name of ["client", "invoice", "finalize", "paid", "invoice2", "finalize2", "match", "asset", "file"]) {
      if (out[name]!.status >= 300) throw new Error(`setup step ${name}: ${JSON.stringify(out[name])}`);
    }
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("asset and status routes are guarded, answers are 409 with the German reason", () => {
    for (const name of ["status:unpaid", "status:unpaidBank", "asset:create", "asset:update", "asset:dispose", "asset:delete", "asset:undoDisposal", "taxStatus:create", "taxStatus:update", "taxStatus:first", "answers:change", "answers:form", "answers:employers"]) {
      expect({ name, status: out[name]!.status }).toEqual({ name, status: 409 });
      expect(out[name]!.error).toContain("Jahreserklärung");
      expect(out[name]!.error).toContain("Korrigieren");
    }
    expect(out["answers:bad"]!.status).toBe(400);
    expect(out["answers:oldBranch"]!.status).toBe(400);
    expect(out["answers:form"]!.error).toContain("Art der Tätigkeit: nicht beantwortet → Gewerblich (§ 23)");
    for (const name of ["asset:notes", "asset:disposeReopened", "answers:noEffect", "taxStatusLater"]) expect({ name, status: out[name]!.status }).toEqual({ name, status: name === "taxStatusLater" ? 201 : 200 });
  });

  test("file, reopen with a reason, file again; no delete endpoint", () => {
    expect([out.file!.status, out.fileAgain!.status, out.reopenWithoutReason!.status, out.reopen!.status, out.refile!.status, out.noDelete!.status]).toEqual([201, 409, 400, 200, 201, 404]);
    expect([out.fileUnseen!.status, out.fileStale]).toEqual([400, { status: 409, error: "Werte haben sich geändert, bitte neu prüfen." }]);
    expect(out.state).toMatchObject({ state: "correcting" });
    expect((out.state as { changed: string[] }).changed).toContain("e1a:9130");
    expect(out.list).toBe(2);
  });
});

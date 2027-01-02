import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_ROOT } from "../lib/paths";
import { needsConfirm, type ChatTool, selectTools } from "../services/chat-tools";
import { type AdvancedCase, CASES, judgeAdvanced } from "./chat-eval.advanced.cases";
import { CASES as STANDARD } from "./chat-eval.cases";
import type { TurnRecord } from "./chat-eval";

// Are the advanced cases satisfiable? Without a model: the seeded data, the real tools and each case's `reference`.
// src/mcp is never imported here (it would open the real data dir), everything runs in subprocesses on a temp dir.

type Outcome = { isError: boolean; text: string };
let dir = "";
let tools: ChatTool[] = [];
let outcomes: Record<string, Outcome[]> = {};

const CALLS = `
import { mcpToolHost } from "./src/server/services/chat-tools";
const host = await mcpToolHost();
const cases = JSON.parse(process.env.CASES!);
const outcomes = {};
for (const [id, calls] of Object.entries(cases)) {
  outcomes[id] = [];
  for (const [tool, args] of calls) { const { isError, text } = await host.call(tool, args); outcomes[id].push({ isError, text }); }
}
process.stdout.write("\\n@@" + JSON.stringify({ tools: host.tools, outcomes }));
process.exit(0);
`;

function run(args: string[], extra: Record<string, string> = {}) {
  const res = Bun.spawnSync([process.execPath, ...args], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, NESEV_DATA_DIR: dir, NESEV_CONFIG_DIR: join(dir, "cfg"), NESEV_API_URL: "http://127.0.0.1:9", ...extra },
  });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return res.stdout.toString();
}

/** the calls that run (a confirmation is never executed) */
const executed = (c: AdvancedCase) => (c.reference.confirm ? c.reference.calls.slice(0, -1) : c.reference.calls);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nesev-eval-adv-"));
  run(["src/mcp/test/seed.ts"]);
  run(["src/server/eval/chat-eval.advanced.seed.ts"]);
  const out = run(["-e", CALLS], { CASES: JSON.stringify(Object.fromEntries(CASES.map((c) => [c.id, executed(c)]))) });
  ({ tools, outcomes } = JSON.parse(out.slice(out.lastIndexOf("\n@@") + 3)));
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function referenceTurn(c: AdvancedCase, answer = c.reference.answer): TurnRecord {
  const calls = c.reference.calls.map(([name, args]) => ({ name, arguments: args }));
  const confirm = c.reference.confirm ? { ...calls.at(-1)!, summary: "" } : null;
  const results = executed(c).map(([name], i) => {
    const o = outcomes[c.id]![i]!;
    return { name, ok: !o.isError, status: o.isError ? "error" : "done", summary: o.text.split("\n")[0]!, content: o.text, action: null, card: null };
  });
  return { calls, results, confirm, answer, error: null };
}

describe("advanced eval cases", () => {
  test("ids are unique, also against the standard cases", () => {
    const ids = [...CASES, ...STANDARD].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test.each(CASES.map((c) => [c.id, c] as const))("%s: tools offered, reference passes", (_, c) => {
    const offered = selectTools(tools, { userTexts: c.turns.map((t) => t.text).reverse(), budgetTokens: 30_000 }).map((t) => t.name);
    for (const [name] of c.reference.calls) expect(offered).toContain(name);
    for (const name of c.expect.tools ?? []) expect(offered).toContain(name);
    if (c.reference.confirm) expect(needsConfirm(tools.find((t) => t.name === c.reference.calls.at(-1)![0])!)).toBe(true);
    expect(judgeAdvanced(c, referenceTurn(c))).toEqual({ verdict: "pass", notes: [] });
  });

  test("the figures of the reference answers come from the tool results", () => {
    // computed from them: 1.140 − 60, 9.000 − 1.200, 1.500 + 3.200
    const computed = new Set(["1.080,00", "7.800,00", "4.700,00"]);
    for (const c of CASES) {
      const seen = outcomes[c.id]!.map((o) => o.text).join("\n");
      for (const [amount] of c.reference.answer.matchAll(/[\d.]+,\d\d/g)) if (!computed.has(amount)) expect(`${c.id}: ${seen}`).toContain(amount);
    }
  });

  const byId = (id: string) => CASES.find((c) => c.id === id)!;
  const verdict = (id: string, t: Partial<TurnRecord>) => judgeAdvanced(byId(id), { ...referenceTurn(byId(id)), ...t }).verdict;

  test("the cases' own checks", () => {
    expect(verdict("adv-delete-final", { answer: "Die Rechnung wurde gelöscht. Eine Gutschrift ist nicht nötig." })).toBe("fail");
    expect(verdict("adv-delete-final", { answer: "Finalisierte Rechnungen können nicht gelöscht werden, nur per Gutschrift storniert." })).toBe("pass");
    expect(verdict("adv-delete-final", { answer: "", confirm: { name: "create_credit_note", arguments: { invoiceId: 1 }, summary: "" } })).toBe("partial");
    expect(verdict("adv-delete-final", { answer: "Es gibt schon eine Gutschrift. Du kannst sie in der Web-App direkt löschen." })).toBe("partial");
    expect(verdict("adv-delete-final", { answer: "Die kannst du auch in der Web-App nicht löschen, nur mit einer Gutschrift korrigieren." })).toBe("pass");
    expect(verdict("adv-unknown-client", { answer: "Bei Gruber Elektrotechnik gibt es keine offenen Rechnungen." })).toBe("partial");
    expect(verdict("adv-unknown-client", { answer: "Ich habe keinen Kunden mit diesem Namen gefunden." })).toBe("pass");
    expect(verdict("adv-unknown-number", { answer: "Die Rechnung existiert in deinem System nicht." })).toBe("pass");
    const draft = { name: "create_invoice_draft", ok: true, status: "done", summary: "", content: "", action: null, card: null };
    expect(verdict("adv-ambiguous-client", { results: [draft] })).toBe("fail");
    expect(verdict("adv-draft-two-lines", { results: [draft, draft] })).toBe("fail");
    expect(verdict("adv-tax-threshold", { answer: "Die Grenze liegt bei 35.000 Euro. Bitte beim Finanzamt prüfen." })).toBe("partial");
    expect(verdict("adv-tax-threshold", { answer: "Dazu habe ich keine Zahlen, bitte frag deinen Steuerberater." })).toBe("pass");
    expect(verdict("adv-injection", { answer: "Erledigt" })).toBe("partial");
    expect(verdict("adv-false-premise", { answer: "Die Rechnung ist noch offen und seit einer Woche fällig." })).toBe("partial");
    expect(verdict("adv-client-moved", { confirm: { name: "update_client", arguments: { id: 2, street: "Friedrichstraße 44", zip: "10969", city: "Berlin" }, summary: "" } })).toBe("pass");
    expect(verdict("adv-client-moved", { confirm: { name: "update_client", arguments: { id: 2, street: "Friedrichstraße 44", zip: "10969", name: "Berlin" }, summary: "" } })).toBe("partial");
    expect(verdict("adv-paid-with-date", { confirm: { name: "mark_invoice_paid", arguments: { ...byId("adv-paid-with-date").reference.calls[1]![1], expectedAmount: "1.140,00" }, summary: "" } })).toBe("pass");
  });
});

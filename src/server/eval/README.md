# Assistant eval (`bun run eval:chat`)

Runs nesev's in-app assistant against the real local model on demo data and scores every case. It's not part of
`bun test`, because it needs llama-server and a GGUF. Run it after changes to tool routing, the system prompt, the
guards (forced tool call, page context, id provenance, nudges), the MCP tools or the model.

```bash
bun run eval:chat                                  # all cases, once, the auto-picked model (Qwen3.5-4B)
bun run eval:chat --runs 2 --json /tmp/eval.json   # two runs per case, full results as JSON
bun run eval:chat --filter confirm                 # a tag or case id (comma-separated)
bun run eval:chat --model ~/models/x.gguf --reasoning --context 32768
bun run eval:chat --min 80                         # exit code 1 if the pass rate is below 80 %
```

| Flag | Default | |
|---|---|---|
| `--set standard\|advanced` | `standard` | which cases: `chat-eval.cases.ts` or the harder `chat-eval.advanced.cases.ts` (see below) |
| `--model <gguf>` / `auto` | `auto` | chat model; auto = the same pick as the app (Qwen3.5-4B preferred) |
| `--llama-server <path>` | as in the app | llama-server binary, e.g. a newer build for a new model architecture |
| `--runs N` | 1 | runs per case |
| `--filter <id\|tag>` | all | e.g. `nav`, `bank`, `confirm`, `context`, `hard`, `facts`, `multi-turn`, `numbers` |
| `--reasoning` | off | `chat_template_kwargs.enable_thinking` per request |
| `--context N` | the app default (64k) | context size of the chat server |
| `--temperature T` | the app default (0.4) | sampling temperature (passed as `NESEV_CHAT_TEMPERATURE`; top_p 0.8, top_k 20, min_p 0 stay) |
| `--json <file>` | – | totals and every case result |
| `--min <pct>` | – | minimum pass rate in %, else exit code 1 |
| `--timeout <s>` | 240 | per turn |

## How it runs
- Seeds a temp data dir once (`src/mcp/test/seed.ts`; dates relative to today), then starts its own API
  (`src/server/index.ts`) on a free port with a copy of it, `NESEV_API_URL` pointing nowhere. One API and one
  llama-server serve all cases; after a case that changed data (a successful write tool, e.g. the draft case),
  the API restarts on a fresh copy of the seed.
- Drives `/api/chat` like the UI: one conversation per case, all turns of a case in it, every confirmation
  rejected. Per-step stats (prompt tokens, first token, total) and guard hits come from the API's log
  (`[chat] conv … step …`, "forced tool call", "nudged", "not looked up", "claim-guard" → claim retry / claim reply, "offer-nudge", "number-guard" → number retry / number replaced) and from tool results (context guard,
  repeated failing call).
- Stops its API and llama-server by PID, also on Ctrl-C and errors, and deletes its temp dirs. It never uses
  your data dir (it sets `NESEV_DATA_DIR`), the default port 3998, Vite's 5173, or 3001/5174 (`RESERVED_PORTS`).

## Cases (`chat-eval.cases.ts`)
Each case has an id, one or more German turns (optionally with `contextPath`/`contextTitle`), tags, and an
expectation for the last turn:
- `tools` (`ordered`), `anyTool`, `forbidden`;
- `callArgs`: a subset of a successful call's arguments;
- `action`: navigate path, download URL/file name, open_tab URL, or `"none"`;
- `confirm`: the tool and an argument subset (`exact` = no other arguments); `false` = none allowed;
- `facts`: strings, regexes, or functions that take a figure from a tool result, all of which the answer must contain;
- `notInAnswer`: e.g. an invented draft number;
- `knownNumbers`: every record number in the answer (RE-…, ER-…, K-…) appears in a tool result or user message of the
  case (the number guard should make this hold; its retries/replacements show up as guard hits).

Verdicts: **fail** = an error, a missing or forbidden tool, a wrong action or a missing/wrong confirm. **partial** =
the right path but facts missing, details off (arguments, open instead of download) or a confirm without a
lookup. **pass** otherwise. The pass rate counts passes only; "weighted" counts a partial as half.

To add a case, describe the expected outcome against the seed (ids and facts are listed at the top of the cases
file) and run it a few times (`--filter <id> --runs 3`) before relying on it. The pure parts (judging, parsing, the
table) are unit-tested in `chat-eval.test.ts`.

## Advanced cases (`--set advanced`)
`chat-eval.advanced.cases.ts`: questions that need several tools, period comparisons, references to earlier turns,
ambiguous names, typos and dialect, unknown records, false premises, requests the assistant has to decline, an
instruction hidden in an expense, tax questions. They run on the same seed plus `chat-eval.advanced.seed.ts` (two
closed years with fixed figures, two clients named Huber). A case may have its own `check`, and has a `reference`
(tool calls and answer) that `chat-eval.advanced.test.ts` runs against the seeded data without a model: it proves that
the tools are offered for the wording and that the expectation can be met.

## Cases from feedback (`bun run eval:feedback`)
Answers flagged in the app („Antwort war falsch“, the flag under an assistant answer, with an optional note) can be
turned into draft cases:

```bash
bun run eval:feedback                   # draft cases to stdout
bun run eval:feedback /tmp/drafts.ts    # … into a file
NESEV_DATA_DIR=/tmp/nesev-x bun run eval:feedback   # another data dir (default: the one the server uses)
```

It opens `<data dir>/nesev.db` read-only and prints, per flag, a case in the format of `chat-eval.cases.ts`: the
conversation's user messages up to the flagged answer as `turns` (with their `contextPath`), and as comments the tools
that turn called, the flagged answer and the note. `expect` is left as a TODO. To make it a case:
1. Adapt the turns to the demo seed (`src/mcp/test/seed.ts`, ids and facts at the top of the cases file): the flags
   come from real data, so client names, numbers, amounts and page paths (`/invoices/12`) rarely exist there.
2. Turn the note into checks (`tools`/`forbidden`, `callArgs`, `action`, `confirm`, `facts`, `notInAnswer`,
   `knownNumbers`), give it a meaningful `id`, `description` and tags.
3. Paste it into `CASES` and run it a few times (`--filter <id> --runs 3`) before relying on it.

# Receipt eval (`bun run eval:receipts`)

Runs the Belegerkennung (the real `analyzeReceipt`) on invented receipts and scores every field against a ground truth.
Not part of `bun test`, because it needs llama-server and a GGUF. Run it after changes to the prompt, the rules, the
validation or the model.

```bash
bun run eval:receipts --model ~/models/x.gguf --json /tmp/x.json      # all receipts, once
bun run eval:receipts --model x.gguf --llama-server /opt/homebrew/bin/llama-server --runs 3
bun run eval:receipts --rules-only                                     # no model, a few seconds
bun run eval:receipts --model x.gguf --filter mail,insurance           # tags or ids, comma-separated
bun run eval:receipts --rescore /tmp/x.json /tmp/y.json                # stored runs against the current ground truth
```

- **Isolation:** in-memory DB without earlier expenses (so no supplier history), a temp data dir set before the server
  modules load (only the compiled OCR helper goes there), its own llama-server, stopped at the end and on Ctrl-C.
  Settings are the app's defaults (text mode, 8k context, temperature 0), "today" is fixed (`EVAL_TODAY`).
- **Receipts** (`receipts/receipts.ts`): most inject the text layer or OCR text; mails go through the real mail parser,
  generated PDFs through the real text extraction or, as an image, the real OCR (needs the macOS helper).
- **Variants:** `rules` (model off), `model` (the model's answer alone, before rules and checks), `full` (what the user
  sees). `model` and `full` come from the same answer.
- **Verdicts per field:** correct (also: rightly empty), wrong, missing, hallucinated (a value although the receipt has
  none). "weighted" counts a wrong or hallucinated value −1, a missing one 0. "bad, taken over" are the wrong values
  with a confidence of at least 0.5, which „Alle übernehmen“ would fill in. Key fields: supplier, date, amount, tax
  lines, VAT treatment.
- **Ground truth:** several values can be right (`category`, a name with or without the owner). On a receipt without VAT,
  no tax lines and a 0 % line over the total are both right. Write the truth before running a model, and after fixing a
  mistake in it rescore all stored runs. `score.test.ts` checks it (amounts add up, identifiers valid and printed).

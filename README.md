# copysum-arc

Catch **silent row-swaps and mutated IDs** in AI-extracted JSON before bad data slips into your app.

JSON schema validators are happy as long as the output looks like a real ID. `copysum-arc` checks the part they miss: making sure the AI didn't quietly hand Bob's confirmation code to Alice.

It is a zero-dependency Node.js ESM (`>=20`) toolkit with a CLI, TypeScript types (`index.d.ts`), and a local HTTP server (`copysum serve`). It works with any model (OpenAI, Claude, Gemini, Groq, Ollama, or plain `fetch`) because it wraps your model call instead of tying into one provider. Includes standalone probes and 12 live JSON receipts.

Tested on `gemini-3.1-flash-lite` (600 row table, 50 target keys per run):

| Mode | Passed | What happened |
| :--- | :--- | :--- |
| Raw IDs (baseline) | **199/200** | 4 `WRONG_NEIGHBOR` swaps logged |
| Sequential alias tags (`[[ARC_001_5]]`), Attempt 1 | **184/200** | Dropped first-try accuracy |
| Sequential alias tags + retry | **197/200** | **0 vault errors** (bad rows blocked) |

Run the 600 row probe locally with no API key: `node probes/test-near-ids-hard.mjs --dry-run`


## Install

```bash
npm install @siddarthrangaraju/copysum-arc
```

---

## The Problem 

Imagine feeding an AI 600 order rows that all look nearly identical:

```json
[
  { "ref": "REF_MUKTCK", "conf": "CNF-660668" },
  { "ref": "REF_JUNYBH", "conf": "CNF-906181" }
]
```

You ask for 50 specific rows back as JSON. **The AI does not crash when it slips.** In `probes/test-near-ids-hard.mjs` (seed `202607`, 600 mixed-format lookalike entries, 50 targets, 85,121 chars), `gemini-3.1-flash-lite` at `temperature=0` returned valid JSON with `finish_reason=stop` across **4 consecutive runs** and made the **exact same silent swap every time** (`199/200`):

- **Expected:** `{ "ref": "REF_MUKTCK", "conf": "CNF-660668" }`
- **Returned:** `{ "ref": "REF_MUKTCK", "conf": "CNF-906181" }` (stolen from neighbor `REF_JUNYBH`)

JSON Schema, Zod, and Pydantic generally miss this because `CNF-906181` still *looks* like a valid code. `copysum-arc` checks **exact equality and row ownership** against your source records, and optionally wraps fragile IDs in checksummed alias tags (`[[ARC_001_5]]`) that fail closed on corruption.

---

## Live Proof & Honest Benchmark 

Run `node probes/summary.mjs` to print all 12 saved JSON receipts:

| Probe | Model | Scope | Score | Time | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `decimals` | `gemini-3.1-flash-lite` | `100rows` | `100/100` | `4745 ms` | `CLEAN` |
| `decimals` | `gemini-3.1-flash-lite` | `300rows` | `300/300` | `11664 ms` | `CLEAN` |
| `decimals` | `gemini-3.1-flash-lite` | `500rows` | `500/500` | `20060 ms` | `CLEAN` |
| `decimals` | `gemma-4-31b-it` | `100rows` | `PARSE_ERR` | `107485 ms` | `PARSE (length)` |
| `near-ids` | `gemini-3.1-flash-lite` | `13022ch` | `20/20` | `1831 ms` | `CLEAN` |
| `near-ids` | `gemini-3.1-flash-lite` | `121262ch` | `20/20` | `1971 ms` | `CLEAN` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `200r/15t` | `60/60` | `3680 ms` | `CLEAN` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | `8667 ms` | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | `8379 ms` | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | `8736 ms` | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | `8504 ms` | `WRONG_NEIGHBOR` |
| `near-ids-hard-guard` | `gemini-3.1-flash-lite` | `600r/50t` | `197/200` | `12326 ms` | `WRONG_NEIGHBOR (2att)` |

### Before vs After: What Happened in the Guarded `600r/50t` Run

Same seed (`202607`), same endpoint (`generativelanguage.googleapis.com/v1beta/openai`), same `gemini-3.1-flash-lite` at `temperature=0`, with `order_id`, `uuid`, and `conf` sealed into `[[ARC_###_X]]` tags (`1,800` aliases, `leaked=0`, prompt shortened from `85,121` to `74,710` chars):

- **Attempt 1:** `184/200` (`6392 ms`, `vaultErrors=0`, `finish_reason=stop`)  guard flagged `FAIL` and triggered 1 retry using a secret-free hint naming only the failing keys/fields.
- **Attempt 2:** `197/200` (`5934 ms`, `vaultErrors=0`, `finish_reason=stop`) errors dropped from `16` to `3`, all on one row (`REF_DPLLYR`), where the model pulled `order_id`, `uuid`, and `conf` from `REF_UBGFMD`. Final verdict: **`FAIL` (blocked, with `actualOwner: ["REF_UBGFMD"]`)**.

**Honest takeaway:**
- **Checksums alone do not stop neighbor swaps.** The model copied every alias check digit cleanly (`vaultErrors=0`), yet still pasted another row's valid alias onto `REF_DPLLYR`. Ownership verification (`verifyBatch`) is what caught it.
- **Sequential alias numbering (`[[ARC_001_5]]`, `[[ARC_002_6]]`) increased first-attempt swaps** in this run (`199/200` -> `184/200`), likely because sequential tags look even more uniform than distinct IDs (randomized tags were not tested separately). If your main goal is catching swaps without changing model behavior, run **`verifyBatch` on raw IDs**. Use Alias Mode when you also want shorter prompts or redacted raw IDs, and keep ownership checking enabled.

---

## Status

- **`packages/core` (`@copysum-arc/core` v2.0.0):** Zero-dependency ESM package, TypeScript declarations (`src/index.d.ts`), `copysum` CLI, and local HTTP server with **20 passing unit, CLI, runner & HTTP server tests** (`node --test`). Not published to npm yet; import directly from `./packages/core/src/index.mjs`.

---

## Quick Start (Node.js Works With Any AI)

```bash
npm test
npm run copysum -- --help
```

### Option A: Wrap any AI call with `runGuarded`

```js
import { runGuarded } from "./packages/core/src/index.mjs";

const result = await runGuarded({
  keyField: "ref",
  fields: ["order_id", "uuid", "amount", "conf"],
  sealFields: ["order_id", "uuid", "conf"], // optional: omit for verify-only on raw IDs
  allowNumericNorm: ["amount"],
  contextRows: allRows,
  targetRows: wantedRows,
  promptText: rawPrompt,
  maxRetries: 1,
  callModel: async ({ sealedPrompt, retryHint }) => {
    const content = retryHint ? `${sealedPrompt}\n\n${retryHint}` : sealedPrompt;
    return await yourModelCall(content);
  },
});

if (!result.ok) {
  console.error("Blocked bad extraction:", result.vaultErrors, result.report?.issues);
} else {
  console.log("Verified rows:", result.unsealedRows);
}
```

### Option B: Verify-only (simplest default, no aliases)

```js
import { verifyBatch } from "./packages/core/src/index.mjs";

const report = verifyBatch(modelRows, targetRows, {
  keyField: "ref",
  fields: ["order_id", "uuid", "amount", "conf"],
  allowNumericNorm: ["amount"],
  contextRows: allRows,
});
```

---

## Use From Python, curl, or Any Other Language (`copysum serve`)

Starts a stateless local HTTP server bound to `127.0.0.1:4318` (no built-in auth; intended for loopback/private use, 5 MB JSON limit):

```bash
npm run copysum -- serve --port 4318
```

Endpoints:
- `GET /health` -> `{ ok: true, service: "copysum-arc", version: "2.0.0" }`
- `POST /seal` -> `{ rows, fields }` or `{ text, values }` -> sealed output + `vault` JSON state
- `POST /unseal` -> `{ rows, vault }` or `{ text, vault }` -> `200`, or `422` on checksum/validation error
- `POST /verify` -> `{ actual, expected, keyField, fields?, allowNumericNorm?, contextRows? }` -> `200` with `verifyBatch` report
- `POST /guard/inspect` -> `{ modelRows, targetRows, vault, keyField, fields?, sealFields?, contextRows? }` -> `200` on `PASS`, `422` on any tag or ownership failure

Example from Python:

```python
import requests

base = "http://127.0.0.1:4318"
sealed = requests.post(f"{base}/seal", json={
    "rows": [{"ref": "REF_A", "conf": "CNF-660668"}, {"ref": "REF_B", "conf": "CNF-906181"}],
    "fields": ["conf"],
}).json()

check = requests.post(f"{base}/guard/inspect", json={
    "keyField": "ref",
    "fields": ["conf"],
    "sealFields": ["conf"],
    "vault": sealed["vault"],
    "modelRows": model_rows,
    "targetRows": [{"ref": "REF_A", "conf": "CNF-660668"}],
    "contextRows": [{"ref": "REF_A", "conf": "CNF-660668"}, {"ref": "REF_B", "conf": "CNF-906181"}],
})
assert check.status_code == 200, check.json()
```

---

## CLI Commands

```bash
copysum verify --actual <file> --expected <file> --key <field> [--context <file>] [--fields a,b] [--allow-numeric-norm a,b] [--vault <file>] [--seal-fields a,b]
copysum seal --in <file> --vault <file> (--fields a,b | --values a,b) [--prefix ARC] [--out <file>]
copysum unseal --in <file> --vault <file> [--fields a,b] [--out <file>]
copysum scoreboard [--dir receipts] [--json]
copysum serve [--host 127.0.0.1] [--port 4318]
```

Exit codes: `0` pass/success, `1` verification or checksum failure (fail-closed â€” `unseal` writes no `--out` file), `2` usage or runtime error.

---

## Reproduce the Probes

```bash
node probes/test-near-ids-hard.mjs --dry-run
node probes/test-near-ids-hard.mjs --records 600 --targets 50 --guard --dry-run
node probes/summary.mjs

# Live run (set $env:COPYSUM_API_KEY in your shell; never commit keys)
node probes/test-near-ids-hard.mjs \
  --base-url "https://generativelanguage.googleapis.com/v1beta/openai" \
  --model "gemini-3.1-flash-lite" \
  --records 600 --targets 50 --guard
```

---

## Failure Verdicts (`classify`)

`GROUNDED` · `MISSING` · `STRUCTURAL_MANGLE` · `PREFIX_TRUNCATION` · `WRONG_NEIGHBOR` · `AMBIGUOUS_MUTATION` · `SILENT_MUTATION` · `FABRICATED`

## Repository Layout

- `packages/core/src/` — `classifier.mjs`, `verify.mjs`, `vault.mjs`, `guard.mjs`, `runner.mjs`, `server.mjs`, `index.mjs`, `index.d.ts`
- `packages/core/bin/copysum.mjs` — CLI entrypoint
- `packages/core/test/` — unit, CLI, runner, and local HTTP server tests (`20/20`)
- `probes/` — `test-decimals.mjs`, `test-near-ids.mjs`, `test-near-ids-hard.mjs`, `summary.mjs`
- `receipts/` — 12 live benchmark JSON receipts
- `llms.txt` — compact integration guide for coding assistants

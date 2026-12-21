# CopySum Arc

Zero-dependency Node.js toolkit for catching silent LLM extraction errors: cross-record field hijacks (`WRONG_NEIGHBOR`), single-character mutations, and malformed alias tokens. Includes standalone probes and 11 live JSON receipts.

## Status

- **`packages/core` (`@copysum-arc/core` v0.1.1):** Local ESM package and `copysum` CLI with 16 passing unit & CLI tests (`node --test`). Not yet published to npm; import directly from `./packages/core/src/index.mjs`.
- **`receipts/`:** 11 live baseline run logs from December 21, 2026 (UTC).

## Key Finding: Cross-Record Hijack

In `probes/test-near-ids-hard.mjs` (seed `202607`, 600 mixed-format lookalike entries, 50 targets, 85,121 chars), `gemini-3.1-flash-lite` at `temperature=0` returned valid JSON with `finish_reason=stop` across **4 consecutive runs** and made the **exact same swap each time** (`199/200`):

- **Target (row 403, `mode: 2` JSON line, Hyderabad):** `REF_MUKTCK` -> expected `conf: "CNF-660668"` (`uuid: f47ac10b-58cc-4372-a567-0e02ba1b980b`)
- **Returned:** `"CNF-906181"` (`WRONG_NEIGHBOR`, edit distance `4`)
- **Actual owner (row 455, `mode: 2` JSON line, Hyderabad):** `REF_JUNYBH` (`uuid: f47ac10b-58cc-4372-a567-0e02b01bab8b`), 52 rows away

`"CNF-906181"` is valid JSON, matches the confirmation format, and appears in the prompt. Format and simple existence checks pass it; binding each value back to its owning record catches it.

## Baseline Scoreboard (`node probes/summary.mjs`)

| Probe | Model | Scope | Score | Latency (ms) | Status |
| :--- | :--- | :--- | :--- | ---: | :--- |
| `decimals` | `gemini-3.1-flash-lite` | `100rows` | `100/100` | 4745 | `CLEAN` |
| `decimals` | `gemini-3.1-flash-lite` | `300rows` | `300/300` | 11664 | `CLEAN` |
| `decimals` | `gemini-3.1-flash-lite` | `500rows` | `500/500` | 20060 | `CLEAN` |
| `decimals` | `gemma-4-31b-it` | `100rows` | `PARSE_ERR` | 107485 | `PARSE (length)` |
| `near-ids` | `gemini-3.1-flash-lite` | `13022ch` | `20/20` | 1831 | `CLEAN` |
| `near-ids` | `gemini-3.1-flash-lite` | `121262ch` | `20/20` | 1971 | `CLEAN` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `200r/15t` | `60/60` | 3680 | `CLEAN` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | 8667 | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | 8379 | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | 8736 | `WRONG_NEIGHBOR` |
| `near-ids-hard` | `gemini-3.1-flash-lite` | `600r/50t` | `199/200` | 8504 | `WRONG_NEIGHBOR` |

Gemma notes: `gemma-4-26b-a4b-it` returned HTTP 503 during testing. `gemma-4-31b-it` hit `finish_reason=length` emitting `<thought>` tokens before JSON; retrying with `reasoning_effort: "minimal"` returned HTTP 503.

## Quickstart (Node.js >= 20)

```bash
npm test
node probes/summary.mjs
```

### Record-level verification (`verifyBatch`)

```js
import { verifyBatch } from "./packages/core/src/index.mjs";

const contextRows = [
  { ref: "REF_MUKTCK", conf: "CNF-660668", order_id: "ord_84926919" },
  { ref: "REF_JUNYBH", conf: "CNF-906181", order_id: "ord_84920100" },
];
const modelOutput = [
  { ref: "REF_MUKTCK", conf: "CNF-906181", order_id: "ord_84926919" },
];

const report = verifyBatch(modelOutput, [contextRows[0]], {
  keyField: "ref",
  contextRows,
});
// ok: false, verdict: "FAIL", issues[0].verdict: "WRONG_NEIGHBOR", actualOwner: ["REF_JUNYBH"]
```

### Checksummed alias vault (`createVault`)

```js
import { createVault } from "./packages/core/src/index.mjs";

const vault = createVault();
const sealed = vault.sealText(
  "REF_MUKTCK conf=CNF-660668 | REF_JUNYBH conf=CNF-906181",
  ["CNF-660668", "CNF-906181"]
);
// "REF_MUKTCK conf=[[ARC_001_5]] | REF_JUNYBH conf=[[ARC_002_6]]"

vault.unsealText(sealed); // { ok: true, text: "...", errors: [] }
vault.unseal("[[ARC_002_5]]"); // { ok: false, reason: "CHECKSUM_MISMATCH", expectedCheck: "6" }
```

`createVault` catches token corruption (`MALFORMED_ALIAS`, `CHECKSUM_MISMATCH`, `UNKNOWN_ALIAS`); pair it with `verifyBatch` to catch valid tokens placed on the wrong record.

### Combined guard (`createGuard`)

```js
import { createGuard } from "./packages/core/src/index.mjs";

const guard = createGuard({ keyField: "ref", sealFields: ["conf"], contextRows });
// guard.sealedRows -> [{ ref: "REF_MUKTCK", conf: "[[ARC_001_5]]" }, ...]
guard.inspect([{ ref: "REF_MUKTCK", conf: "[[ARC_002_6]]" }], [contextRows[0]]);
// ok: false, verdict: "FAIL", report.issues[0].verdict: "WRONG_NEIGHBOR"
```

### CLI (`copysum`)

```bash
npm run copysum -- --help
npm run scoreboard
npm run copysum -- seal --in rows.json --vault vault.json --fields conf --out sealed.json
npm run copysum -- unseal --in sealed.json --vault vault.json --fields conf --out restored.json
npm run copysum -- verify --actual out.json --expected target.json --context rows.json --key ref
```

## Reproduce the Live Probe

```bash
node probes/test-near-ids-hard.mjs --dry-run

export COPYSUM_API_KEY="your-key-here"
node probes/test-near-ids-hard.mjs \
  --base-url "https://generativelanguage.googleapis.com/v1beta/openai" \
  --model "gemini-3.1-flash-lite" --records 600 --targets 50
```

## Layout

- `packages/core/src/` - `classifier.mjs`, `verify.mjs`, `vault.mjs`, `guard.mjs`, `index.mjs`
- `packages/core/bin/copysum.mjs` - CLI (`verify`, `seal`, `unseal`, `scoreboard`)
- `probes/` - `test-decimals.mjs`, `test-near-ids.mjs`, `test-near-ids-hard.mjs`, and `summary.mjs`
- `receipts/` - 11 live baseline JSON receipts

## License

MIT

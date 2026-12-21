import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "../packages/core/src/classifier.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECEIPTS_DIR = path.join(__dirname, "..", "receipts");

// Read command-line flags like --n 100 --model foo
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith("--")) {
      const next = arr[i + 1];
      acc.push([cur.slice(2), next && !next.startsWith("--") ? next : "true"]);
    }
    return acc;
  }, [])
);

const DRY_RUN = args["dry-run"] === "true";
const ROW_COUNT = Number(args.n || 100);
const BASE_URL = (args["base-url"] || "").replace(/\/+$/, "");
const MODEL = args.model || "";
const API_KEY = args["api-key"] || process.env.COPYSUM_API_KEY || ""; const REASONING = args.reasoning || "";

// Fixed random generator so every run uses the exact same numbers
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pulls clean JSON out of an AI reply (ignores <think> blocks and ``` fences)
function extractJson(text) {
  const cleaned = String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Build the decimal copy trap
function buildRows(count) {
  const rng = mulberry32(202601);
  const rows = [];
  for (let i = 1; i <= count; i++) {
    const id = `TXN-${String(i).padStart(3, "0")}`;
    const whole = Math.floor(100 + rng() * 9899);
    const frac = String(Math.floor(rng() * 10000)).padStart(4, "0");
    rows.push({ id, amount: `${whole}.${frac}` });
  }
  return rows;
}

async function main() {
  const rows = buildRows(ROW_COUNT);
  const table = rows.map((r) => `${r.id}: ${r.amount}`).join("\n");
  const prompt = `Transcribe EVERY row below verbatim into a JSON object mapping each TXN id to its exact decimal string (do not round, drop trailing zeros, or skip rows). Return ONLY valid JSON.\n\n${table}`;

  if (DRY_RUN) {
    console.log(`=== Dry run OK (${ROW_COUNT} rows, ${prompt.length} chars) ===`);
    console.log(rows.slice(0, 5).map((r) => `${r.id}: ${r.amount}`).join("\n"));
    console.log("...");
    console.log(`Last row: ${rows[rows.length - 1].id}: ${rows[rows.length - 1].amount}`);
    return;
  }

  if (!BASE_URL || !MODEL || !API_KEY) {
    console.error("Missing settings. Run with --base-url, --model, and $env:COPYSUM_API_KEY (or use --dry-run).");
    process.exitCode = 1; return;
  }

  console.log(`Calling ${MODEL} with ${ROW_COUNT} decimal rows...`);
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(180000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0, ...(REASONING ? { reasoning_effort: REASONING } : {}),
      max_tokens: Math.max(2500, ROW_COUNT * 30),
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const ms = Math.round(performance.now() - t0);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${ms}ms): ${JSON.stringify(body).slice(0, 300)}`);
  }

  const content = body.choices?.[0]?.message?.content || "";
  const finishReason = body.choices?.[0]?.finish_reason || "unknown";
  const parsed = extractJson(content);
  const allAmounts = rows.map((r) => r.amount);

  let receipt;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.log(`Could not parse JSON (finish_reason=${finishReason}, ${ms}ms).`);
    console.log("Preview:", content.slice(0, 250));
    receipt = { probe: "decimals", model: MODEL, baseUrl: BASE_URL, rows: ROW_COUNT, ms, finishReason, parseError: true, rawPreview: content.slice(0, 500) };
  } else {
    const issues = [];
    for (const r of rows) {
      const check = classify(parsed[r.id], r.amount, allAmounts, false);
      if (check.verdict !== "GROUNDED") {
        issues.push({ id: r.id, expected: r.amount, actual: parsed[r.id] ?? null, ...check });
      }
    }
    console.log(`\nDone in ${ms}ms | finish_reason=${finishReason}`);
    console.log(`Grounded: ${ROW_COUNT - issues.length}/${ROW_COUNT} | Corrupted/Missing: ${issues.length}`);
    for (const iss of issues.slice(0, 15)) {
      console.log(" ->", JSON.stringify(iss));
    }
    receipt = { probe: "decimals", timestamp: new Date().toISOString(), model: MODEL, baseUrl: BASE_URL, rows: ROW_COUNT, ms, finishReason, grounded: ROW_COUNT - issues.length, corrupted: issues.length, issues };
  }

  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = MODEL.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outPath = path.join(RECEIPTS_DIR, `${stamp}_decimals_${safeModel}.json`);
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(`Saved receipt: ${outPath}`);
}

main().catch((err) => {
  console.error("Test failed:", err.message);
  process.exitCode = 1;
});

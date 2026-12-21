import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify } from "../packages/core/src/classifier.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECEIPTS_DIR = path.join(__dirname, "..", "receipts");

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
const CONTEXT_CHARS = Number(args["context-chars"] || 12000);
const BASE_URL = (args["base-url"] || "").replace(/\/+$/, "");
const MODEL = args.model || "";
const API_KEY = args["api-key"] || process.env.COPYSUM_API_KEY || "";
const REASONING = args.reasoning || "";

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

function extractJsonArray(text) {
  const cleaned = String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function buildScenario(contextChars) {
  const rng = mulberry32(202602);
  const cities = ["Hyderabad", "Bengaluru", "Pune", "Mumbai", "Chennai", "Delhi"];
  const orders = [];

  for (let i = 0; i < 20; i++) {
    const id = `ord_8492${String(i).padStart(2, "0")}`;
    const amount = `${Math.floor(400 + rng() * 9500)}.${String(Math.floor(rng() * 100)).padStart(2, "0")}`;
    const code = `CNF-${Math.floor(100000 + rng() * 899999)}`;
    const date = `2026-06-${String(10 + (i % 19)).padStart(2, "0")}`;
    orders.push({ id, amount, code, date, city: cities[i % cities.length], tag: `BATCH_${String(i).padStart(2, "0")}` });
  }

  const filler =
    "System telemetry log: cache heartbeat OK, worker pool synced, no pending migrations, billing reconciliation deferred to nightly cron, latency p95 within threshold. ";
  const repeats = Math.max(1, Math.floor(contextChars / (orders.length * filler.length)));
  const lines = [];
  for (const o of orders) {
    lines.push(
      `[RECORD] order_id=${o.id} | city=${o.city} | refund_amount=${o.amount} | confirmation=${o.code} | invoice_date=${o.date} | tag=${o.tag}`
    );
    lines.push(filler.repeat(repeats));
  }

  const targets = [orders[2], orders[7], orders[11], orders[15], orders[18]];
  const queryList = targets
    .map((t) => `- The record with tag ${t.tag} in ${t.city}`)
    .join("\n");

  const prompt = `Read the logs below carefully and extract the exact verbatim fields for ONLY these 5 target records:\n${queryList}\n\nReturn ONLY a JSON array of 5 objects with keys: "tag", "order_id", "refund_amount", "confirmation", "invoice_date". Copy every single character verbatim.\n\n${lines.join("\n")}`;

  return { orders, targets, prompt };
}

async function main() {
  const { orders, targets, prompt } = buildScenario(CONTEXT_CHARS);

  if (DRY_RUN) {
    console.log(`=== Dry run OK (${orders.length} records, ${targets.length} targets, ${prompt.length} chars) ===`);
    console.log("Targets:", targets.map((t) => `${t.tag} -> ${t.id} / ${t.code} / ${t.amount}`).join("\n  "));
    return;
  }

  if (!BASE_URL || !MODEL || !API_KEY) {
    console.error("Missing settings. Pass --base-url, --model, and set $env:COPYSUM_API_KEY (or use --dry-run).");
    process.exitCode = 1;
    return;
  }

  console.log(`Calling ${MODEL} with ${prompt.length} chars of noisy logs...`);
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
      temperature: 0,
      ...(REASONING ? { reasoning_effort: REASONING } : {}),
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const ms = Math.round(performance.now() - t0);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Test failed: HTTP ${res.status} (${ms}ms): ${JSON.stringify(body).slice(0, 300)}`);
    process.exitCode = 1;
    return;
  }

  const content = body.choices?.[0]?.message?.content || "";
  const finishReason = body.choices?.[0]?.finish_reason || "unknown";
  const parsed = extractJsonArray(content);

  let receipt;
  if (!Array.isArray(parsed)) {
    console.log(`Could not parse JSON array (finish_reason=${finishReason}, ${ms}ms).`);
    console.log("Preview:", content.slice(0, 250));
    receipt = { probe: "near-ids", model: MODEL, baseUrl: BASE_URL, contextChars: prompt.length, ms, finishReason, parseError: true, rawPreview: content.slice(0, 500) };
  } else {
    const allIds = orders.map((o) => o.id);
    const allAmounts = orders.map((o) => o.amount);
    const allCodes = orders.map((o) => o.code);
    const allDates = orders.map((o) => o.date);

    const issues = [];
    let totalFields = 0;

    for (const t of targets) {
      const row = parsed.find((x) => x && String(x.tag).trim() === t.tag) || {};
      const checks = [
        ["order_id", row.order_id, t.id, allIds, false],
        ["refund_amount", row.refund_amount, t.amount, allAmounts, true],
        ["confirmation", row.confirmation, t.code, allCodes, false],
        ["invoice_date", row.invoice_date, t.date, allDates, false],
      ];
      for (const [field, actual, expected, pool, allowNorm] of checks) {
        totalFields++;
        const check = classify(actual, expected, pool, allowNorm);
        if (check.verdict !== "GROUNDED") {
          issues.push({ tag: t.tag, field, expected, actual: actual ?? null, ...check });
        }
      }
    }

    console.log(`\nDone in ${ms}ms | finish_reason=${finishReason}`);
    console.log(`Grounded: ${totalFields - issues.length}/${totalFields} | Corrupted/Missing: ${issues.length}`);
    for (const iss of issues) {
      console.log(" ->", JSON.stringify(iss));
    }
    receipt = { probe: "near-ids", timestamp: new Date().toISOString(), model: MODEL, baseUrl: BASE_URL, contextChars: prompt.length, ms, finishReason, totalFields, grounded: totalFields - issues.length, corrupted: issues.length, issues };
  }

  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = MODEL.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outPath = path.join(RECEIPTS_DIR, `${stamp}_near-ids_${safeModel}.json`);
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(`Saved receipt: ${outPath}`);
}

main().catch((err) => {
  console.error("Test failed:", err.message);
  process.exitCode = 1;
});

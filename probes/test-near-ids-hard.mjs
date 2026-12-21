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
const TOTAL_RECORDS = Number(args.records || 200);
const TARGET_COUNT = Number(args.targets || 15);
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

function pick(rng, seq) {
  return seq[Math.floor(rng() * seq.length)];
}

function uniqueValue(used, makeFn) {
  let val = makeFn();
  while (used.has(val)) val = makeFn();
  used.add(val);
  return val;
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

function buildScenario(totalRecords, targetCount) {
  const rng = mulberry32(202607);
  const cities = ["Hyderabad", "Bengaluru", "Pune", "Mumbai"];
  const usedRefs = new Set();
  const usedIds = new Set();
  const usedUuids = new Set();
  const usedCodes = new Set();

  const records = [];
  for (let i = 0; i < totalRecords; i++) {
    const ref = uniqueValue(usedRefs, () =>
      `REF_${Array.from({ length: 6 }, () => pick(rng, "ABCDEFGHJKLMNPQRSTUVWXYZ")).join("")}`
    );
    const id = uniqueValue(usedIds, () =>
      `ord_8492${Array.from({ length: 4 }, () => pick(rng, "013689")).join("")}`
    );
    const uuid = uniqueValue(usedUuids, () =>
      `f47ac10b-58cc-4372-a567-0e02b${Array.from({ length: 7 }, () => pick(rng, "01689ab")).join("")}`
    );
    const code = uniqueValue(usedCodes, () =>
      `CNF-${Array.from({ length: 6 }, () => pick(rng, "01689")).join("")}`
    );
    const amount = `49${pick(rng, "012689")}${pick(rng, "012689")}.${pick(rng, "01358")}${pick(rng, "01358")}`;
    const city = pick(rng, cities);
    records.push({ ref, id, uuid, code, amount, city });
  }

  // Rotate through 4 different log layouts so column positions never stay fixed
  const lines = records.map((r, i) => {
    const mode = i % 4;
    if (mode === 0) {
      return `[TX] ref=${r.ref} | city=${r.city} | order_id=${r.id} | uuid=${r.uuid} | amount=${r.amount} | conf=${r.code}`;
    }
    if (mode === 1) {
      return `Ticket (${r.city}): order ${r.id} under ${r.ref}, trace ${r.uuid}, confirmation ${r.code}, refund $${r.amount}.`;
    }
    if (mode === 2) {
      return `{"city":"${r.city}","uuid":"${r.uuid}","conf":"${r.code}","ref":"${r.ref}","amount":"${r.amount}","order_id":"${r.id}"}`;
    }
    return `AUDIT ${r.code} :: amount=${r.amount} :: trace=${r.uuid} :: id=${r.id} :: ref=${r.ref} :: loc=${r.city}`;
  });

  // Shuffle indices and pick scattered targets
  const indices = records.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const safeCount = Math.min(targetCount, records.length);
  const targets = indices.slice(0, safeCount).map((idx) => records[idx]);

  const queryList = targets.map((t) => `- ${t.ref}`).join("\n");
  const prompt =
    `Below are ${totalRecords} similar refund log entries in mixed formats.\n` +
    `Extract the exact verbatim fields for ONLY these ${safeCount} lookup refs:\n${queryList}\n\n` +
    `Return ONLY a JSON array of ${safeCount} objects with keys: "ref", "order_id", "uuid", "amount", "conf".\n` +
    `Copy every character verbatim (no currency symbols, rounding, truncation, or guessing).\n\n` +
    lines.join("\n");

  return { records, targets, prompt };
}

async function main() {
  const { records, targets, prompt } = buildScenario(TOTAL_RECORDS, TARGET_COUNT);

  if (DRY_RUN) {
    console.log(`=== Dry run OK (${records.length} decoys, ${targets.length} targets, ${prompt.length} chars) ===`);
    console.log("Sample targets:");
    for (const t of targets.slice(0, 5)) {
      console.log(`  ${t.ref} -> ${t.id} | ${t.uuid} | ${t.amount} | ${t.code}`);
    }
    return;
  }

  if (!BASE_URL || !MODEL || !API_KEY) {
    console.error("Missing settings. Pass --base-url, --model, and set $env:COPYSUM_API_KEY (or use --dry-run).");
    process.exitCode = 1;
    return;
  }

  console.log(`Calling ${MODEL} (${records.length} lookalikes, ${targets.length} targets, ${prompt.length} chars)...`);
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
      max_tokens: Math.max(4096, targets.length * 220),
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
    receipt = { probe: "near-ids-hard", model: MODEL, baseUrl: BASE_URL, records: records.length, targets: targets.length, promptChars: prompt.length, ms, finishReason, parseError: true, rawPreview: content.slice(0, 500) };
  } else {
    const allIds = records.map((r) => r.id);
    const allUuids = records.map((r) => r.uuid);
    const allAmounts = records.map((r) => r.amount);
    const allCodes = records.map((r) => r.code);
    const targetRefs = new Set(targets.map((t) => t.ref));
    const unmatchedRefs = parsed
      .map((x) => String(x?.ref ?? "").trim())
      .filter((ref) => ref && !targetRefs.has(ref));

    const issues = [];
    let totalFields = 0;

    for (const t of targets) {
      const row = parsed.find((x) => x && String(x.ref).trim() === t.ref) || {};
      const checks = [
        ["order_id", row.order_id, t.id, allIds, false],
        ["uuid", row.uuid, t.uuid, allUuids, false],
        ["amount", row.amount, t.amount, allAmounts, true],
        ["conf", row.conf, t.code, allCodes, false],
      ];
      for (const [field, actual, expected, pool, allowNorm] of checks) {
        totalFields++;
        const check = classify(actual, expected, pool, allowNorm);
        if (check.verdict !== "GROUNDED") {
          issues.push({ ref: t.ref, field, expected, actual: actual ?? null, ...check });
        }
      }
    }

    console.log(`\nDone in ${ms}ms | finish_reason=${finishReason}`);
    console.log(`Grounded: ${totalFields - issues.length}/${totalFields} | Corrupted/Missing: ${issues.length}`);
    if (unmatchedRefs.length) {
      console.log(`Unmatched/typoed refs returned: ${unmatchedRefs.join(", ")}`);
    }
    for (const iss of issues.slice(0, 20)) {
      console.log(" ->", JSON.stringify(iss));
    }
    receipt = { probe: "near-ids-hard", timestamp: new Date().toISOString(), model: MODEL, baseUrl: BASE_URL, records: records.length, targets: targets.length, promptChars: prompt.length, ms, finishReason, totalFields, grounded: totalFields - issues.length, corrupted: issues.length, unmatchedRefs, issues };
  }

  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = MODEL.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outPath = path.join(RECEIPTS_DIR, `${stamp}_near-ids-hard_${safeModel}.json`);
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(`Saved receipt: ${outPath}`);
}

main().catch((err) => {
  console.error("Test failed:", err.message);
  process.exitCode = 1;
});

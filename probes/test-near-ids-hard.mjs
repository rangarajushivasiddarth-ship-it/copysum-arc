import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGuard, runGuarded } from "../packages/core/src/index.mjs";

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
const GUARD_MODE = args.guard === "true";
const TOTAL_RECORDS = Number(args.records || 200);
const TARGET_COUNT = Number(args.targets || 15);
const MAX_RETRIES = args["max-retries"] !== undefined ? Number(args["max-retries"]) : (GUARD_MODE ? 1 : 0);
const RETRY_MODE = args["retry-mode"] || "hint";
const TEMP = args.temp !== undefined ? Number(args.temp) : 0;
const RETRY_TEMP = args["retry-temp"] !== undefined ? Number(args["retry-temp"]) : TEMP;
const SEAL_FIELDS = (args["seal-fields"] || "order_id,uuid,conf").split(",").map((s) => s.trim()).filter(Boolean);
const BASE_URL = (args["base-url"] || "").replace(/\/+$/, "");
const MODEL = args.model || "";
const API_KEY = args["api-key"] || process.env.COPYSUM_API_KEY || "";
const REASONING = args.reasoning || "";

const VALID_RETRY_MODES = new Set(["hint", "isolate", "shuffle-isolate"]);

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

function shuffleWithSeed(arr, seed) {
  const rng = mulberry32(seed);
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function formatPrompt(totalRecords, queryRefs, logLines) {
  const queryList = queryRefs.map((ref) => `- ${ref}`).join("\n");
  return (
    `Below are ${totalRecords} similar refund log entries in mixed formats.\n` +
    `Extract the exact verbatim fields for ONLY these ${queryRefs.length} lookup refs:\n${queryList}\n\n` +
    `Return ONLY a JSON array of ${queryRefs.length} objects with keys: "ref", "order_id", "uuid", "amount", "conf".\n` +
    `Copy every character verbatim (no currency symbols, rounding, truncation, or guessing).\n\n` +
    logLines.join("\n")
  );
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

  const indices = records.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const safeCount = Math.min(targetCount, records.length);
  const targets = indices.slice(0, safeCount).map((idx) => records[idx]);
  const prompt = formatPrompt(totalRecords, targets.map((t) => t.ref), lines);

  return { records, targets, lines, prompt };
}

function toRowObjects(list) {
  return list.map((r) => ({ ref: r.ref, order_id: r.id, uuid: r.uuid, amount: r.amount, conf: r.code }));
}

function withAliasNote(prompt, sealFields) {
  return (
    `Note: values for ${sealFields.join(", ")} are wrapped in checksummed alias tags like [[ARC_001_X]]. ` +
    `Copy every [[...]] tag verbatim with brackets, underscores, and check character unchanged.\n\n` +
    prompt
  );
}

async function callChat(content, maxTokens, temperature) {
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(180000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      temperature,
      ...(REASONING ? { reasoning_effort: REASONING } : {}),
      max_tokens: maxTokens,
      messages: [{ role: "user", content }],
    }),
  });
  const ms = Math.round(performance.now() - t0);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status} (${ms}ms): ${JSON.stringify(body).slice(0, 300)}`);
  return {
    ms,
    content: body.choices?.[0]?.message?.content || "",
    finishReason: body.choices?.[0]?.finish_reason || "unknown",
  };
}

function saveReceipt(receipt, suffix) {
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = MODEL.replace(/[^a-zA-Z0-9_-]/g, "_");
  const outPath = path.join(RECEIPTS_DIR, `${stamp}_${suffix}_${safeModel}.json`);
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(`Saved receipt: ${outPath}`);
}

async function main() {
  if (!Number.isInteger(MAX_RETRIES) || MAX_RETRIES < 0) {
    throw new Error("--max-retries must be a non-negative integer");
  }
  if (!VALID_RETRY_MODES.has(RETRY_MODE)) {
    throw new Error(`Invalid --retry-mode "${RETRY_MODE}". Allowed: hint, isolate, shuffle-isolate`);
  }
  if (!Number.isFinite(TEMP) || TEMP < 0 || !Number.isFinite(RETRY_TEMP) || RETRY_TEMP < 0) {
    throw new Error("--temp and --retry-temp must be non-negative numbers");
  }

  const { records, targets, lines, prompt } = buildScenario(TOTAL_RECORDS, TARGET_COUNT);
  const allRows = toRowObjects(records);
  const targetRows = toRowObjects(targets);

  if (DRY_RUN) {
    if (GUARD_MODE) {
      const guard = createGuard({
        keyField: "ref",
        fields: ["order_id", "uuid", "amount", "conf"],
        sealFields: SEAL_FIELDS,
        allowNumericNorm: ["amount"],
        contextRows: allRows,
      });
      const sealedPrompt = withAliasNote(guard.sealText(prompt), SEAL_FIELDS);
      const leaked = targets.filter((t) =>
        SEAL_FIELDS.some((f) => sealedPrompt.includes(f === "order_id" ? t.id : f === "conf" ? t.code : t[f]))
      );
      console.log(`=== Guarded dry run OK (${records.length} decoys, ${targets.length} targets, retryMode=${RETRY_MODE}, raw=${prompt.length} chars, sealed=${sealedPrompt.length} chars, aliases=${guard.stats().size}, leaked=${leaked.length}) ===`);
      console.log("Raw sample:   ", JSON.stringify(allRows[0]));
      console.log("Sealed sample:", JSON.stringify(guard.sealedRows[0]));
      if (leaked.length > 0) process.exitCode = 1;
      return;
    }
    console.log(`=== Dry run OK (${records.length} decoys, ${targets.length} targets, retryMode=${RETRY_MODE}, ${prompt.length} chars) ===`);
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

  // Pre-build vault-matching guard only for sealing retry prompts in guard mode
  const sealGuardForRetry = GUARD_MODE
    ? createGuard({
        keyField: "ref",
        fields: ["order_id", "uuid", "amount", "conf"],
        sealFields: SEAL_FIELDS,
        allowNumericNorm: ["amount"],
        contextRows: allRows,
      })
    : null;

  const probeName = GUARD_MODE ? "near-ids-hard-guard" : "near-ids-hard";
  const label = GUARD_MODE ? "WITH copysum guard" : "RAW (verifyBatch only)";
  console.log(
    `Calling ${MODEL} ${label} (${records.length} lookalikes, ${targets.length} targets, ` +
    `retryMode=${RETRY_MODE}, maxRetries=${MAX_RETRIES}, temp=${TEMP}, retryTemp=${RETRY_TEMP})...`
  );

  let totalMs = 0;
  let finishReason = "unknown";
  let firstPromptLen = prompt.length;
  const attemptMeta = [];

  const result = await runGuarded({
    keyField: "ref",
    fields: ["order_id", "uuid", "amount", "conf"],
    sealFields: GUARD_MODE ? SEAL_FIELDS : [],
    allowNumericNorm: ["amount"],
    contextRows: allRows,
    targetRows,
    promptText: prompt,
    maxRetries: MAX_RETRIES,
    mergePartialRetry: RETRY_MODE !== "hint",
    callModel: async ({ sealedPrompt, retryHint, retryRows, retryStrategy, attempt }) => {
      let fullPrompt;
      let requestedCount = targets.length;
      const attemptTemp = attempt === 1 ? TEMP : RETRY_TEMP;

      if (attempt === 1 || RETRY_MODE === "hint" || retryRows.length === 0) {
        const base = GUARD_MODE ? withAliasNote(sealedPrompt, SEAL_FIELDS) : sealedPrompt;
        if (attempt === 1) firstPromptLen = base.length;
        fullPrompt = retryHint ? `${base}\n\n${retryHint}` : base;
      } else {
        const failingRefs = retryRows.map((r) => r.ref);
        requestedCount = failingRefs.length;
        const retryLines =
          RETRY_MODE === "shuffle-isolate"
            ? shuffleWithSeed(lines, 202607 + attempt * 997)
            : lines;
        const rawRetry = formatPrompt(records.length, failingRefs, retryLines);
        const prepared = GUARD_MODE
          ? withAliasNote(sealGuardForRetry.sealText(rawRetry), SEAL_FIELDS)
          : rawRetry;
        fullPrompt = `${prepared}\n\n${retryHint}`;
      }

      const maxTokens = Math.max(attempt === 1 ? 4096 : 2048, requestedCount * 220);
      const reply = await callChat(fullPrompt, maxTokens, attemptTemp);
      totalMs += reply.ms;
      finishReason = reply.finishReason;
      attemptMeta.push({ attempt, requestedTargets: requestedCount, temp: attemptTemp, ms: reply.ms, finishReason: reply.finishReason, retryStrategy });
      console.log(`  Attempt ${attempt} (${requestedCount}t, ${retryStrategy}, temp=${attemptTemp}): ${reply.ms}ms | finish_reason=${reply.finishReason}`);
      return reply.content;
    },
  });

  const a1 = result.history[0];
  const a1Total = a1.report?.checked ?? targets.length * 4;
  const totalFields = result.report?.checked ?? targets.length * 4;
  const grounded = result.report?.passed ?? 0;
  const corrupted = result.report ? result.report.issues.length : totalFields;
  const unmatchedRefs = result.report?.unmatchedKeys || [];
  const issues = result.report?.issues || [];

  const attemptLog = result.history.map((h, i) => ({
    ...attemptMeta[i],
    verdict: h.verdict,
    grounded: h.report?.passed ?? 0,
    totalFields: h.report?.checked ?? targets.length * 4,
    corrupted: h.report ? h.report.issues.length : targets.length * 4,
    vaultErrors: h.vaultErrors.length,
    parseError: h.parseError,
    sticky: h.sticky,
  }));

  console.log(`\nDone in ${totalMs}ms | attempts=${result.attempts} | verdict=${result.verdict} | sticky=${result.sticky}`);
  console.log(`Attempt 1: ${a1.report?.passed ?? 0}/${a1Total} | vaultErrors=${a1.vaultErrors.length} | parseError=${a1.parseError}`);
  console.log(`Final:     ${grounded}/${totalFields} | Corrupted/Missing: ${corrupted} | vaultErrors=${result.vaultErrors.length}`);
  if (unmatchedRefs.length) console.log(`Unmatched refs: ${unmatchedRefs.join(", ")}`);
  for (const iss of issues.slice(0, 20)) console.log(" ->", JSON.stringify(iss));

  saveReceipt({
    probe: probeName,
    mode: GUARD_MODE ? "guarded" : "raw",
    retryMode: RETRY_MODE,
    temp: TEMP,
    retryTemp: RETRY_TEMP,
    timestamp: new Date().toISOString(),
    model: MODEL,
    baseUrl: BASE_URL,
    records: records.length,
    targets: targets.length,
    ...(GUARD_MODE ? { sealFields: SEAL_FIELDS } : {}),
    maxRetries: MAX_RETRIES,
    promptChars: firstPromptLen,
    ms: totalMs,
    finishReason,
    attempts: result.attempts,
    verdict: result.verdict,
    parseError: result.parseError,
    sticky: result.sticky,
    stickyIssues: result.stickyIssues,
    firstAttempt: {
      verdict: a1.verdict,
      grounded: a1.report?.passed ?? 0,
      totalFields: a1Total,
      corrupted: a1.report ? a1.report.issues.length : a1Total,
      vaultErrors: a1.vaultErrors.length,
      parseError: a1.parseError,
    },
    attemptLog,
    totalFields,
    grounded,
    corrupted,
    vaultErrors: result.vaultErrors,
    unmatchedRefs,
    issues,
  }, probeName);
}

main().catch((err) => {
  console.error("Test failed:", err.message);
  process.exitCode = 1;
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachRowHashes, runGuarded } from "../packages/core/src/index.mjs";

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

const ALLOWED_HASH_FIELDS = new Set(["ref", "order_id", "uuid", "amount", "conf", "city"]);
const VALID_RETRY_MODES = new Set(["hint", "isolate", "shuffle-isolate"]);

const DRY_RUN = args["dry-run"] === "true";
const KEYLESS = args.keyless === "true";
const TOTAL_RECORDS = Number(args.records || 200);
const TARGET_COUNT = Number(args.targets || 15);
const MAX_RETRIES = args["max-retries"] !== undefined ? Number(args["max-retries"]) : 1;
const RETRY_MODE = args["retry-mode"] || "isolate";
const TEMP = args.temp !== undefined ? Number(args.temp) : 0;
const RETRY_TEMP = args["retry-temp"] !== undefined ? Number(args["retry-temp"]) : TEMP;
const HASH_FIELDS = (args["hash-fields"] || "city,amount,order_id")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const HASH_LEN = Number(args["hash-len"] || 8);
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

function shuffleWithSeed(arr, seed) {
  const rng = mulberry32(seed);
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function formatLines(hashedRows, keyless) {
  return hashedRows.map((r, i) => {
    const mode = i % 4;
    if (keyless) {
      if (mode === 0) {
        return `[TX] city=${r.city} | order_id=${r.order_id} | uuid=${r.uuid} | amount=${r.amount} | conf=${r.conf} | row_hash=${r.row_hash}`;
      }
      if (mode === 1) {
        return `Ticket (${r.city}): order ${r.order_id}, trace ${r.uuid}, confirmation ${r.conf}, refund $${r.amount}, row_hash ${r.row_hash}.`;
      }
      if (mode === 2) {
        return `{"city":"${r.city}","uuid":"${r.uuid}","conf":"${r.conf}","amount":"${r.amount}","order_id":"${r.order_id}","row_hash":"${r.row_hash}"}`;
      }
      return `AUDIT ${r.conf} :: amount=${r.amount} :: trace=${r.uuid} :: id=${r.order_id} :: loc=${r.city} :: row_hash=${r.row_hash}`;
    }
    if (mode === 0) {
      return `[TX] ref=${r.ref} | city=${r.city} | order_id=${r.order_id} | uuid=${r.uuid} | amount=${r.amount} | conf=${r.conf} | row_hash=${r.row_hash}`;
    }
    if (mode === 1) {
      return `Ticket (${r.city}): order ${r.order_id} under ${r.ref}, trace ${r.uuid}, confirmation ${r.conf}, refund $${r.amount}, row_hash ${r.row_hash}.`;
    }
    if (mode === 2) {
      return `{"city":"${r.city}","uuid":"${r.uuid}","conf":"${r.conf}","ref":"${r.ref}","amount":"${r.amount}","order_id":"${r.order_id}","row_hash":"${r.row_hash}"}`;
    }
    return `AUDIT ${r.conf} :: amount=${r.amount} :: trace=${r.uuid} :: id=${r.order_id} :: ref=${r.ref} :: loc=${r.city} :: row_hash=${r.row_hash}`;
  });
}

function formatPrompt(totalRecords, queries, logLines, keyless) {
  const queryList = queries.map((q) => `- ${q}`).join("\n");
  if (keyless) {
    return (
      `Below are ${totalRecords} similar refund log entries in mixed formats.\n` +
      `Each log entry has a short verification tag "row_hash" and NO lookup key.\n` +
      `Extract the exact verbatim fields for ONLY these ${queries.length} row_hash tags:\n${queryList}\n\n` +
      `Return ONLY a JSON array of ${queries.length} objects with keys: "row_hash", "order_id", "uuid", "amount", "conf".\n` +
      `Copy every character including row_hash verbatim (no currency symbols, rounding, truncation, or guessing).\n\n` +
      logLines.join("\n")
    );
  }
  return (
    `Below are ${totalRecords} similar refund log entries in mixed formats.\n` +
    `Each log entry includes a short verification tag "row_hash".\n` +
    `Extract the exact verbatim fields for ONLY these ${queries.length} lookup refs:\n${queryList}\n\n` +
    `Return ONLY a JSON array of ${queries.length} objects with keys: "ref", "order_id", "uuid", "amount", "conf", "row_hash".\n` +
    `Copy every character including row_hash verbatim (no currency symbols, rounding, truncation, or guessing).\n\n` +
    logLines.join("\n")
  );
}

function buildScenario(totalRecords, targetCount, hashFields, hashLen, keyless) {
  const rng = mulberry32(202607);
  const cities = ["Hyderabad", "Bengaluru", "Pune", "Mumbai"];
  const usedRefs = new Set();
  const usedIds = new Set();
  const usedUuids = new Set();
  const usedCodes = new Set();

  const rawRows = [];
  for (let i = 0; i < totalRecords; i++) {
    const ref = uniqueValue(usedRefs, () =>
      `REF_${Array.from({ length: 6 }, () => pick(rng, "ABCDEFGHJKLMNPQRSTUVWXYZ")).join("")}`
    );
    const order_id = uniqueValue(usedIds, () =>
      `ord_8492${Array.from({ length: 4 }, () => pick(rng, "013689")).join("")}`
    );
    const uuid = uniqueValue(usedUuids, () =>
      `f47ac10b-58cc-4372-a567-0e02b${Array.from({ length: 7 }, () => pick(rng, "01689ab")).join("")}`
    );
    const conf = uniqueValue(usedCodes, () =>
      `CNF-${Array.from({ length: 6 }, () => pick(rng, "01689")).join("")}`
    );
    const amount = `49${pick(rng, "012689")}${pick(rng, "012689")}.${pick(rng, "01358")}${pick(rng, "01358")}`;
    const city = pick(rng, cities);
    rawRows.push({ ref, order_id, uuid, amount, conf, city });
  }

  // Exact same shuffle sequence as test-near-ids-hard.mjs
  const indices = rawRows.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const safeCount = Math.min(targetCount, rawRows.length);

  // Uses core library attachRowHashes (throws on collision)
  const hashedRows = attachRowHashes(rawRows, { hashFields, hashField: "row_hash", length: hashLen });
  const targetRows = indices.slice(0, safeCount).map((idx) => hashedRows[idx]);
  const lines = formatLines(hashedRows, keyless);
  const queries = keyless ? targetRows.map((t) => t.row_hash) : targetRows.map((t) => t.ref);
  const prompt = formatPrompt(totalRecords, queries, lines, keyless);

  return { rawRows, hashedRows, targetRows, lines, prompt };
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
  if (!Number.isInteger(TOTAL_RECORDS) || TOTAL_RECORDS < 1) throw new Error("--records must be a positive integer");
  if (!Number.isInteger(TARGET_COUNT) || TARGET_COUNT < 1) throw new Error("--targets must be a positive integer");
  if (!Number.isInteger(MAX_RETRIES) || MAX_RETRIES < 0) throw new Error("--max-retries must be a non-negative integer");
  if (!Number.isInteger(HASH_LEN) || HASH_LEN < 4 || HASH_LEN > 64) throw new Error("--hash-len must be an integer between 4 and 64");
  if (!VALID_RETRY_MODES.has(RETRY_MODE)) throw new Error(`Invalid --retry-mode "${RETRY_MODE}". Allowed: hint, isolate, shuffle-isolate`);
  if (!Number.isFinite(TEMP) || TEMP < 0 || !Number.isFinite(RETRY_TEMP) || RETRY_TEMP < 0) throw new Error("--temp and --retry-temp must be non-negative numbers");
  if (HASH_FIELDS.length === 0) throw new Error("--hash-fields must list at least one field");
  for (const f of HASH_FIELDS) {
    if (!ALLOWED_HASH_FIELDS.has(f)) {
      throw new Error(`Unknown hash field "${f}". Allowed: ${Array.from(ALLOWED_HASH_FIELDS).join(", ")}`);
    }
  }
  if (KEYLESS && HASH_FIELDS.includes("ref")) {
    throw new Error('--keyless cannot include "ref" in --hash-fields');
  }

  const { rawRows, targetRows, lines, prompt } = buildScenario(
    TOTAL_RECORDS,
    TARGET_COUNT,
    HASH_FIELDS,
    HASH_LEN,
    KEYLESS
  );

  if (DRY_RUN) {
    const refLeaks = KEYLESS ? targetRows.filter((t) => prompt.includes(t.ref)).length : 0;
    console.log(
      `=== Row-hash dry run OK (${rawRows.length} decoys, ${targetRows.length} targets, keyless=${KEYLESS}, ` +
      `retryMode=${RETRY_MODE}, hashFields=[${HASH_FIELDS.join(",")}], hashLen=${HASH_LEN}, collisions=0, refLeaks=${refLeaks}, ${prompt.length} chars) ===`
    );
    console.log("Sample log line:", lines[0]);
    console.log("Sample targets:");
    for (const t of targetRows.slice(0, 5)) {
      console.log(`  ${KEYLESS ? "(keyless)" : t.ref} | row_hash=${t.row_hash} -> ${t.order_id} | ${t.uuid} | ${t.amount} | ${t.conf}`);
    }
    if (refLeaks > 0) process.exitCode = 1;
    return;
  }

  if (!BASE_URL || !MODEL || !API_KEY) {
    console.error("Missing settings. Pass --base-url, --model, and set $env:COPYSUM_API_KEY (or use --dry-run).");
    process.exitCode = 1;
    return;
  }

  const probeName = KEYLESS ? "near-ids-rowhash-keyless" : "near-ids-rowhash";
  console.log(
    `Calling ${MODEL} WITH row-hash (${rawRows.length} lookalikes, ${targetRows.length} targets, ` +
    `keyless=${KEYLESS}, retryMode=${RETRY_MODE}, hashFields=${HASH_FIELDS.join(",")}, hashLen=${HASH_LEN}, ` +
    `maxRetries=${MAX_RETRIES}, temp=${TEMP}, retryTemp=${RETRY_TEMP})...`
  );

  let totalMs = 0;
  let finishReason = "unknown";
  const attemptMeta = [];

  const result = await runGuarded({
    hashFields: HASH_FIELDS,
    hashField: "row_hash",
    hashLen: HASH_LEN,
    fields: ["order_id", "uuid", "amount", "conf"],
    allowNumericNorm: ["amount"],
    contextRows: rawRows,
    targetRows,
    promptText: prompt,
    maxRetries: MAX_RETRIES,
    mergePartialRetry: RETRY_MODE !== "hint",
    callModel: async ({ sealedPrompt, retryHint, retryRows, retryStrategy, attempt }) => {
      let fullPrompt;
      let requestedCount = targetRows.length;
      const attemptTemp = attempt === 1 ? TEMP : RETRY_TEMP;

      if (attempt === 1 || RETRY_MODE === "hint" || retryRows.length === 0) {
        fullPrompt = retryHint ? `${sealedPrompt}\n\n${retryHint}` : sealedPrompt;
      } else {
        const queries = KEYLESS ? retryRows.map((r) => r.row_hash) : retryRows.map((r) => r.ref);
        requestedCount = queries.length;
        const retryLines =
          RETRY_MODE === "shuffle-isolate"
            ? shuffleWithSeed(lines, 202607 + attempt * 997)
            : lines;
        fullPrompt = `${formatPrompt(rawRows.length, queries, retryLines, KEYLESS)}\n\n${retryHint}`;
      }

      const maxTokens = Math.max(attempt === 1 ? 4096 : 2048, requestedCount * 240);
      const reply = await callChat(fullPrompt, maxTokens, attemptTemp);
      totalMs += reply.ms;
      finishReason = reply.finishReason;
      attemptMeta.push({ attempt, requestedTargets: requestedCount, temp: attemptTemp, ms: reply.ms, finishReason: reply.finishReason, retryStrategy });
      console.log(`  Attempt ${attempt} (${requestedCount}t, ${retryStrategy}, temp=${attemptTemp}): ${reply.ms}ms | finish_reason=${reply.finishReason}`);
      return reply.content;
    },
  });

  // In non-keyless mode, also verify echoed `ref` matches the row_hash owner without changing the 200-field score denominator
  const refMismatches = [];
  if (!KEYLESS && Array.isArray(result.unsealedRows)) {
    const refByHash = new Map(targetRows.map((t) => [t.row_hash, t.ref]));
    for (const row of result.unsealedRows) {
      const h = typeof row?.row_hash === "string" ? row.row_hash.trim().toLowerCase() : "";
      const expectedRef = refByHash.get(h);
      const actualRef = String(row?.ref ?? "").trim();
      if (expectedRef && actualRef !== expectedRef) {
        refMismatches.push({ hash: h, expectedRef, actualRef: actualRef || null, verdict: "REF_HASH_MISMATCH" });
      }
    }
  }

  const a1 = result.history[0];
  const a1Total = a1.report?.checked ?? targetRows.length * 4;
  const totalFields = result.report?.checked ?? targetRows.length * 4;
  const grounded = result.report?.passed ?? 0;
  const issues = [...(result.report?.issues || []), ...refMismatches];
  const corrupted = result.report ? result.report.issues.length : totalFields;
  const verdict = result.ok && refMismatches.length === 0 ? "PASS" : "FAIL";

  const attemptLog = result.history.map((h, i) => ({
    ...attemptMeta[i],
    verdict: h.verdict,
    grounded: h.report?.passed ?? 0,
    totalFields: h.report?.checked ?? targetRows.length * 4,
    hashesPassed: h.report?.hashesPassed ?? 0,
    hashesChecked: h.report?.hashesChecked ?? targetRows.length,
    corrupted: h.report ? h.report.issues.length : targetRows.length * 4,
    parseError: h.parseError,
    sticky: h.sticky,
  }));

  console.log(`\nDone in ${totalMs}ms | attempts=${result.attempts} | verdict=${verdict} | sticky=${result.sticky}`);
  console.log(
    `Attempt 1: ${a1.report?.passed ?? 0}/${a1Total} | hashes=${a1.report?.hashesPassed ?? 0}/${a1.report?.hashesChecked ?? targetRows.length} | parseError=${a1.parseError}`
  );
  console.log(
    `Final:     ${grounded}/${totalFields} | hashes=${result.report?.hashesPassed ?? 0}/${result.report?.hashesChecked ?? targetRows.length} | issues=${issues.length}`
  );
  for (const iss of issues.slice(0, 20)) console.log(" ->", JSON.stringify(iss));

  saveReceipt({
    probe: probeName,
    mode: KEYLESS ? "rowhash-keyless" : "rowhash",
    keyless: KEYLESS,
    retryMode: RETRY_MODE,
    temp: TEMP,
    retryTemp: RETRY_TEMP,
    timestamp: new Date().toISOString(),
    model: MODEL,
    baseUrl: BASE_URL,
    records: rawRows.length,
    targets: targetRows.length,
    hashFields: HASH_FIELDS,
    hashLen: HASH_LEN,
    maxRetries: MAX_RETRIES,
    promptChars: prompt.length,
    ms: totalMs,
    finishReason,
    attempts: result.attempts,
    verdict,
    parseError: result.parseError,
    sticky: result.sticky,
    stickyIssues: result.stickyIssues,
    firstAttempt: {
      verdict: a1.verdict,
      grounded: a1.report?.passed ?? 0,
      totalFields: a1Total,
      corrupted: a1.report ? a1.report.issues.length : a1Total,
      hashesPassed: a1.report?.hashesPassed ?? 0,
      hashTotal: a1.report?.hashesChecked ?? targetRows.length,
      parseError: a1.parseError,
    },
    attemptLog,
    totalFields,
    grounded,
    corrupted,
    hashesPassed: result.report?.hashesPassed ?? 0,
    hashTotal: result.report?.hashesChecked ?? targetRows.length,
    refMismatches,
    issues,
  }, probeName);
}

main().catch((err) => {
  console.error("Test failed:", err.message);
  process.exitCode = 1;
});

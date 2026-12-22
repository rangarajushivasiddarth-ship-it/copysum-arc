import { createGuard } from "./guard.mjs";
import { createVault } from "./vault.mjs";
import { verifyBatch } from "./verify.mjs";
import { attachRowHashes, computeRowHash, verifyRowHashes } from "./row-hash.mjs";

function toTrimmedString(val) {
  if (val === undefined || val === null) return "";
  return String(val).trim();
}

function normalizeHash(val) {
  return typeof val === "string" ? val.trim().toLowerCase() : "";
}

export function extractJsonArray(text) {
  const cleaned = String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  if (cleaned.startsWith("[")) {
    try {
      const direct = JSON.parse(cleaned);
      if (Array.isArray(direct)) return direct;
    } catch {
      // Fall through to bracket slice
    }
  }

  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) return null;
  try {
    const sliced = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(sliced) ? sliced : null;
  } catch {
    return null;
  }
}

function sealRowsWithVault(vault, rows, sealFields) {
  const sealSet = new Set(sealFields);
  const rawValues = new Set();
  const sealedRows = rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const copy = { ...row };
    for (const field of sealSet) {
      const val = copy[field];
      if (val === undefined || val === null || String(val) === "") continue;
      rawValues.add(String(val));
      copy[field] = vault.seal(val);
    }
    return copy;
  });
  return { sealedRows, rawValues: [...rawValues] };
}

function getIssueSignature(iss, mode) {
  if (!iss || typeof iss !== "object") return "unknown";
  if (mode === "key") {
    return `k:${iss.key}|f:${iss.field}|v:${iss.verdict}|a:${iss.actual ?? ""}`;
  }
  if (iss.field !== undefined) {
    return `h:${iss.hash}|f:${iss.field}|v:${iss.verdict}|a:${iss.actual ?? ""}`;
  }
  return `hs:${iss.hash ?? iss.index ?? ""}|v:${iss.verdict}`;
}

function collectSignatures(result, mode) {
  const sigs = new Set();
  if (result.parseError) {
    sigs.add("parseError");
    return sigs;
  }
  for (const err of result.vaultErrors || []) {
    sigs.add(`ve:${err.rowIndex}|${err.field}|${err.reason}|${err.token}`);
  }
  const report = result.report;
  if (!report) return sigs;
  for (const k of report.missingKeys || []) sigs.add(`mk:${k}`);
  for (const k of report.duplicateKeys || []) sigs.add(`dk:${k}`);
  for (const k of report.unmatchedKeys || []) sigs.add(`uk:${k}`);
  for (const iss of report.issues || []) {
    sigs.add(getIssueSignature(iss, mode));
  }
  return sigs;
}

function findStickyIssues(result, prevSigs, mode) {
  const sticky = [];
  if (!prevSigs || prevSigs.size === 0) return sticky;
  if (result.parseError && prevSigs.has("parseError")) {
    sticky.push({ verdict: "PARSE_ERROR" });
    return sticky;
  }
  for (const err of result.vaultErrors || []) {
    const sig = `ve:${err.rowIndex}|${err.field}|${err.reason}|${err.token}`;
    if (prevSigs.has(sig)) {
      sticky.push({
        verdict: "VAULT_ERROR",
        rowIndex: err.rowIndex,
        field: err.field,
        reason: err.reason,
      });
    }
  }
  for (const iss of result.report?.issues || []) {
    if (prevSigs.has(getIssueSignature(iss, mode))) {
      sticky.push(iss);
    }
  }
  return sticky;
}

function getFailingAnchors(result, modelRows, mode, anchorFn) {
  if (result.parseError) return null;
  const failing = new Set();

  for (const err of result.vaultErrors || []) {
    const row = Array.isArray(modelRows) ? modelRows[err.rowIndex] : null;
    const anchor = row ? anchorFn(row) : "";
    if (anchor) failing.add(anchor);
    else return null;
  }

  const report = result.report;
  if (!report) return failing.size > 0 ? failing : null;

  if (mode === "key") {
    for (const k of report.missingKeys || []) if (k) failing.add(k);
    for (const k of report.duplicateKeys || []) if (k) failing.add(k);
    for (const iss of report.issues || []) if (iss.key) failing.add(iss.key);
    if (failing.size === 0 && (report.unmatchedKeys || []).length > 0) return null;
  } else {
    for (const iss of report.issues || []) {
      if (iss.hash) failing.add(normalizeHash(iss.hash));
      else if (iss.verdict === "EMPTY_OUTPUT" || iss.verdict === "INVALID_OUTPUT" || iss.verdict === "MISSING_HASH") {
        return null;
      }
    }
  }
  return failing.size > 0 ? failing : null;
}

function buildRetryHint(result, parseError, sticky, mode) {
  if (parseError) {
    return "Your previous reply was not a valid JSON array. Return ONLY a JSON array matching the requested rows.";
  }
  const lines = [
    "Your previous output failed copy-integrity verification. Re-read the source carefully and fix these issues:",
  ];
  if (sticky) {
    lines.push(
      "- NOTE: Exact same verification error(s) repeated from the previous attempt. Re-read each listed row in isolation instead of reusing the prior mapping."
    );
  }
  for (const err of result.vaultErrors || []) {
    lines.push(
      `- Invalid alias token ${err.token} (${err.reason}) at row ${err.rowIndex}, field "${err.field}". Copy the exact [[...]] token verbatim.`
    );
  }
  const report = result.report;
  if (!report) return lines.join("\n");

  if (mode === "key") {
    if (report.missingKeys?.length) {
      lines.push(`- Missing keys: ${report.missingKeys.join(", ")}`);
    }
    if (report.duplicateKeys?.length) {
      lines.push(`- Duplicate keys: ${report.duplicateKeys.join(", ")}`);
    }
    if (report.unmatchedKeys?.length) {
      lines.push(`- Unexpected keys: ${report.unmatchedKeys.join(", ")}`);
    }
    for (const iss of (report.issues || []).slice(0, 15)) {
      lines.push(
        `- Key "${iss.key}", field "${iss.field}" failed check (${iss.verdict}). Do not reuse another record's value.`
      );
    }
  } else {
    for (const iss of (report.issues || []).slice(0, 15)) {
      if (iss.field !== undefined) {
        lines.push(
          `- Hash "${iss.hash}", field "${iss.field}" failed check (${iss.verdict}). Do not reuse another record's value.`
        );
      } else if (iss.hash) {
        lines.push(`- Hash "${iss.hash}" failed check (${iss.verdict}).`);
      } else {
        lines.push(`- Output failed row-hash check (${iss.verdict}).`);
      }
    }
  }
  return lines.join("\n");
}

function recordVerifiedRows(verifiedByAnchor, rows, report, mode, targetAnchorSet, anchorFn) {
  const counts = new Map();
  for (const row of rows) {
    const anchor = anchorFn(row);
    if (anchor) counts.set(anchor, (counts.get(anchor) || 0) + 1);
  }

  const badAnchors = new Set();
  if (mode === "key") {
    for (const k of report.missingKeys || []) badAnchors.add(k);
    for (const k of report.duplicateKeys || []) badAnchors.add(k);
    for (const iss of report.issues || []) if (iss.key) badAnchors.add(iss.key);
  } else {
    for (const iss of report.issues || []) if (iss.hash) badAnchors.add(normalizeHash(iss.hash));
  }

  for (const row of rows) {
    const anchor = anchorFn(row);
    if (anchor && targetAnchorSet.has(anchor) && counts.get(anchor) === 1 && !badAnchors.has(anchor)) {
      verifiedByAnchor.set(anchor, row);
    }
  }
}

export async function runGuarded(options = {}) {
  const {
    keyField,
    hashFields,
    hashField = "row_hash",
    hashLen = 8,
    fields,
    sealFields = [],
    allowNumericNorm = [],
    prefix = "ARC",
    contextRows,
    targetRows,
    promptText,
    callModel,
    maxRetries = 0,
    mergePartialRetry = false,
  } = options;

  const useRowHash = hashFields !== undefined;
  const mode = useRowHash ? "row-hash" : "key";

  if (!useRowHash && (!keyField || typeof keyField !== "string")) {
    throw new TypeError("Provide options.keyField or options.hashFields");
  }
  if (!Array.isArray(contextRows)) {
    throw new TypeError("options.contextRows must be an array");
  }
  if (!Array.isArray(targetRows)) {
    throw new TypeError("options.targetRows must be an array");
  }
  if (typeof callModel !== "function") {
    throw new TypeError("options.callModel must be a function");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError("options.maxRetries must be a non-negative integer");
  }

  let guard = null;
  let vault = null;
  let sealedRows;
  let sealedPrompt;
  let sealedByAnchor;
  let targetKeys = [];
  let targetHashes = [];
  let targetAnchorSet;
  let checkFields;
  let anchorFn;
  let rowHashStats = null;

  if (!useRowHash) {
    guard = createGuard({ keyField, fields, sealFields, allowNumericNorm, prefix, contextRows });
    sealedRows = guard.sealedRows;
    sealedPrompt = promptText === undefined ? undefined : guard.sealText(promptText);
    anchorFn = (row) => toTrimmedString(row?.[keyField]);
    targetKeys = targetRows.map(anchorFn).filter(Boolean);
    targetAnchorSet = new Set(targetKeys);
    sealedByAnchor = new Map(sealedRows.map((r) => [anchorFn(r), r]));
  } else {
    if (!Array.isArray(hashFields) || hashFields.length === 0) {
      throw new TypeError("options.hashFields must be a non-empty array of field names");
    }
    const sealSet = new Set(sealFields);
    for (const hf of hashFields) {
      if (sealSet.has(hf)) {
        throw new TypeError(`sealFields cannot overlap with hashFields ("${hf}")`);
      }
    }
    if (sealSet.has(hashField)) {
      throw new TypeError(`sealFields cannot include hashField ("${hashField}")`);
    }

    const hashedRows = attachRowHashes(contextRows, { hashFields, hashField, length: hashLen });
    let leaked = 0;

    if (sealFields.length > 0) {
      vault = createVault({ prefix });
      const sealed = sealRowsWithVault(vault, hashedRows, sealFields);
      sealedRows = sealed.sealedRows;
      sealedPrompt = promptText === undefined ? undefined : vault.sealText(promptText, sealed.rawValues);
      leaked =
        sealedPrompt === undefined
          ? 0
          : sealed.rawValues.filter((v) => v && sealedPrompt.includes(v)).length;
    } else {
      sealedRows = hashedRows;
      sealedPrompt = promptText;
    }

    anchorFn = (row) => normalizeHash(row?.[hashField]);
    targetHashes = targetRows.map((r) => computeRowHash(r, hashFields, { length: hashLen }));
    targetKeys = keyField ? targetRows.map((r) => toTrimmedString(r?.[keyField])).filter(Boolean) : [];
    targetAnchorSet = new Set(targetHashes);
    sealedByAnchor = new Map(sealedRows.map((r) => [anchorFn(r), r]));
    checkFields =
      Array.isArray(fields) && fields.length > 0
        ? fields
        : targetRows.length > 0
          ? Object.keys(targetRows[0]).filter((k) => k !== hashField && k !== keyField)
          : [];
    rowHashStats = {
      mode: "row-hash",
      hashField,
      hashLen,
      contextRows: contextRows.length,
      targetRows: targetRows.length,
      aliases: vault ? vault.stats().aliases : 0,
      leaked,
    };
  }

  const history = [];
  const verifiedByAnchor = new Map();
  let previousResult = null;
  let previousSigs = null;
  let retryHint = "";
  let retryRows = [];
  let retryStrategy = "initial";
  let nextSticky = false;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const raw = await callModel({
      sealedRows,
      sealedPrompt,
      targetKeys,
      targetHashes,
      attempt,
      previousResult,
      retryHint,
      retryRows,
      retryStrategy,
      sticky: nextSticky,
      stickyIssues: previousResult?.stickyIssues || [],
    });

    const modelRows = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? extractJsonArray(raw)
        : null;

    let current;
    if (!Array.isArray(modelRows)) {
      current = {
        attempt,
        mode,
        ok: false,
        verdict: "FAIL",
        parseError: true,
        rawPreview: typeof raw === "string" ? raw.slice(0, 300) : null,
        vaultErrors: [],
        unsealedRows: [],
        report: null,
      };
    } else if (!useRowHash) {
      const inspected = guard.inspect(modelRows, targetRows);
      if (
        mergePartialRetry &&
        attempt > 1 &&
        inspected.vaultErrors.length === 0 &&
        verifiedByAnchor.size > 0 &&
        inspected.unsealedRows.length > 0 &&
        inspected.unsealedRows.length < targetRows.length
      ) {
        const freshAnchors = new Set(inspected.unsealedRows.map(anchorFn).filter(Boolean));
        const merged = [];
        for (const [anchor, vRow] of verifiedByAnchor.entries()) {
          if (!freshAnchors.has(anchor)) merged.push(vRow);
        }
        merged.push(...inspected.unsealedRows);
        const fullReport = verifyBatch(merged, targetRows, {
          keyField,
          fields,
          allowNumericNorm,
          contextRows,
        });
        current = {
          attempt,
          mode,
          parseError: false,
          ok: fullReport.ok,
          verdict: fullReport.verdict,
          vaultErrors: [],
          unsealedRows: merged,
          report: fullReport,
        };
      } else {
        current = { attempt, mode, parseError: false, ...inspected };
      }

      if (mergePartialRetry && current.vaultErrors.length === 0 && current.report) {
        recordVerifiedRows(verifiedByAnchor, current.unsealedRows, current.report, mode, targetAnchorSet, anchorFn);
      }
    } else {
      const unsealed = vault
        ? vault.unsealBatch(modelRows, sealFields)
        : { ok: true, rows: modelRows, errors: [] };

      if (!unsealed.ok) {
        current = {
          attempt,
          mode,
          parseError: false,
          ok: false,
          verdict: "FAIL",
          vaultErrors: unsealed.errors,
          unsealedRows: [],
          report: null,
        };
      } else {
        let rowsToVerify = unsealed.rows;
        if (
          mergePartialRetry &&
          attempt > 1 &&
          verifiedByAnchor.size > 0 &&
          rowsToVerify.length > 0 &&
          rowsToVerify.length < targetRows.length
        ) {
          const freshAnchors = new Set(rowsToVerify.map(anchorFn).filter(Boolean));
          const merged = [];
          for (const [anchor, vRow] of verifiedByAnchor.entries()) {
            if (!freshAnchors.has(anchor)) merged.push(vRow);
          }
          merged.push(...rowsToVerify);
          rowsToVerify = merged;
        }
        const report = verifyRowHashes(rowsToVerify, contextRows, {
          hashFields,
          checkFields,
          targetRows,
          hashField,
          length: hashLen,
          allowNumericNorm,
        });
        current = {
          attempt,
          mode,
          parseError: false,
          ok: report.ok,
          verdict: report.verdict,
          vaultErrors: [],
          unsealedRows: rowsToVerify,
          report,
        };
        if (mergePartialRetry) {
          recordVerifiedRows(verifiedByAnchor, rowsToVerify, report, mode, targetAnchorSet, anchorFn);
        }
      }
    }

    const currentSigs = collectSignatures(current, mode);
    const stickyIssues = current.ok ? [] : findStickyIssues(current, previousSigs, mode);
    const sticky = stickyIssues.length > 0;
    const failingAnchors = current.ok ? new Set() : getFailingAnchors(current, modelRows, mode, anchorFn);
    const nextRetryRows = current.ok
      ? []
      : failingAnchors === null
        ? [...targetAnchorSet].map((a) => sealedByAnchor.get(a)).filter(Boolean)
        : [...failingAnchors].map((a) => sealedByAnchor.get(a)).filter(Boolean);

    current.sticky = sticky;
    current.stickyIssues = stickyIssues;
    current.retryRows = nextRetryRows;

    history.push(current);
    if (current.ok) break;

    previousResult = current;
    previousSigs = currentSigs;
    retryRows = nextRetryRows;
    nextSticky = sticky;
    retryStrategy = sticky ? "isolate" : "hint";
    retryHint = buildRetryHint(current, current.parseError, sticky, mode);
  }

  const last = history[history.length - 1];
  return {
    ...last,
    attempts: history.length,
    sealedPrompt,
    stats: useRowHash ? rowHashStats : guard.stats(),
    history,
  };
}

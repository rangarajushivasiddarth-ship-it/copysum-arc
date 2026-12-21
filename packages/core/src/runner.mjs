import { createGuard } from "./guard.mjs";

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

function buildRetryHint(result, parseError) {
  if (parseError) {
    return "Your previous reply was not a valid JSON array. Return ONLY a JSON array matching the requested keys.";
  }
  const lines = ["Your previous output failed copy-integrity verification. Re-read the source carefully and fix these issues:"];
  for (const err of result.vaultErrors || []) {
    lines.push(`- Invalid alias token ${err.token} (${err.reason}) at row ${err.rowIndex}, field "${err.field}". Copy the exact [[...]] token verbatim.`);
  }
  const report = result.report;
  if (!report) return lines.join("\n");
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
    lines.push(`- Key "${iss.key}", field "${iss.field}" failed check (${iss.verdict}). Do not reuse another record's value.`);
  }
  return lines.join("\n");
}

export async function runGuarded(options = {}) {
  const {
    keyField,
    fields,
    sealFields = [],
    allowNumericNorm = [],
    prefix = "ARC",
    contextRows,
    targetRows,
    promptText,
    callModel,
    maxRetries = 0,
  } = options;

  if (!keyField || typeof keyField !== "string") {
    throw new TypeError("options.keyField must be a non-empty string");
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

  const guard = createGuard({ keyField, fields, sealFields, allowNumericNorm, prefix, contextRows });
  const sealedPrompt = promptText === undefined ? undefined : guard.sealText(promptText);
  const targetKeys = targetRows.map((r) => String(r?.[keyField] ?? "").trim()).filter(Boolean);

  const history = [];
  let previousResult = null;
  let retryHint = "";

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const raw = await callModel({
      sealedRows: guard.sealedRows,
      sealedPrompt,
      targetKeys,
      attempt,
      previousResult,
      retryHint,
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
        ok: false,
        verdict: "FAIL",
        parseError: true,
        rawPreview: typeof raw === "string" ? raw.slice(0, 300) : null,
        vaultErrors: [],
        unsealedRows: [],
        report: null,
      };
    } else {
      const inspected = guard.inspect(modelRows, targetRows);
      current = { attempt, parseError: false, ...inspected };
    }

    history.push(current);
    if (current.ok) break;
    previousResult = current;
    retryHint = buildRetryHint(current, current.parseError);
  }

  const last = history[history.length - 1];
  return {
    ...last,
    attempts: history.length,
    sealedPrompt,
    stats: guard.stats(),
    history,
  };
}

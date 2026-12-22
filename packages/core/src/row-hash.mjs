import { createHash } from "node:crypto";
import { classify } from "./classifier.mjs";

const DEFAULT_HASH_FIELD = "row_hash";
const DEFAULT_HASH_LEN = 8;

function validateHashConfig(hashFields, length) {
  if (
    !Array.isArray(hashFields) ||
    hashFields.length === 0 ||
    hashFields.some((f) => typeof f !== "string" || !f.trim())
  ) {
    throw new TypeError("hashFields must be a non-empty array of field names");
  }
  if (!Number.isInteger(length) || length < 4 || length > 64) {
    throw new RangeError("length must be an integer between 4 and 64");
  }
}

function normalizeHash(val) {
  return typeof val === "string" ? val.trim().toLowerCase() : "";
}

function normNum(val) {
  return String(val ?? "").replace(/[$,\s]/g, "").trim();
}

export function computeRowHash(row, hashFields, options = {}) {
  const length = options.length ?? DEFAULT_HASH_LEN;
  validateHashConfig(hashFields, length);
  if (!row || typeof row !== "object") {
    throw new TypeError("row must be an object");
  }
  const payload = JSON.stringify(
    hashFields.map((f) => [f, String(row[f] ?? "").trim()])
  );
  return createHash("sha256").update(payload).digest("hex").slice(0, length);
}

export function attachRowHashes(rows, options = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError("rows must be an array");
  }
  const { hashFields, hashField = DEFAULT_HASH_FIELD, length = DEFAULT_HASH_LEN } = options;
  validateHashConfig(hashFields, length);
  if (typeof hashField !== "string" || !hashField.trim()) {
    throw new TypeError("hashField must be a non-empty string");
  }
  if (hashFields.includes(hashField)) {
    throw new RangeError(`hashField "${hashField}" cannot be included in hashFields`);
  }

  const seen = new Map();
  return rows.map((row, index) => {
    const hash = computeRowHash(row, hashFields, { length });
    if (seen.has(hash)) {
      throw new Error(
        `Hash collision detected for "${hash}" between row ${seen.get(hash)} and row ${index}. ` +
        `Use more unique hashFields or increase length.`
      );
    }
    seen.set(hash, index);
    return { ...row, [hashField]: hash };
  });
}

function findActualOwners(sourceRows, rowHashes, field, actualVal, useNumericNorm, targetIdx) {
  const rawActual = String(actualVal ?? "").trim();
  const matchIndices = [];
  for (let i = 0; i < sourceRows.length; i++) {
    if (i === targetIdx) continue;
    if (String(sourceRows[i]?.[field] ?? "").trim() === rawActual) {
      matchIndices.push(i);
    }
  }
  if (matchIndices.length === 0 && useNumericNorm) {
    const nActual = normNum(actualVal);
    for (let i = 0; i < sourceRows.length; i++) {
      if (i === targetIdx) continue;
      if (normNum(sourceRows[i]?.[field]) === nActual) {
        matchIndices.push(i);
      }
    }
  }

  const owners = [];
  const seen = new Set();
  let rowDist = null;
  for (const idx of matchIndices) {
    const h = rowHashes[idx];
    if (!seen.has(h)) {
      seen.add(h);
      owners.push(h);
    }
    if (typeof targetIdx === "number" && targetIdx >= 0) {
      const d = idx - targetIdx;
      if (rowDist === null || Math.abs(d) < Math.abs(rowDist)) {
        rowDist = d;
      }
    }
  }
  return { owners, rowDist };
}

export function verifyRowHashes(extractedRows, sourceRows, options = {}) {
  if (!Array.isArray(sourceRows)) {
    throw new TypeError("sourceRows must be an array");
  }
  const {
    hashFields,
    checkFields = [],
    targetRows = null,
    hashField = DEFAULT_HASH_FIELD,
    length = DEFAULT_HASH_LEN,
    allowNumericNorm = [],
  } = options;
  validateHashConfig(hashFields, length);
  if (!Array.isArray(checkFields)) {
    throw new TypeError("checkFields must be an array");
  }
  if (targetRows !== null && !Array.isArray(targetRows)) {
    throw new TypeError("targetRows must be an array");
  }

  const issues = [];
  if (!Array.isArray(extractedRows)) {
    return {
      ok: false,
      verdict: "FAIL",
      hashField,
      length,
      hashesChecked: targetRows ? targetRows.length : 0,
      hashesPassed: 0,
      checked: 0,
      passed: 0,
      issues: [{ verdict: "INVALID_OUTPUT", message: "extractedRows must be an array" }],
    };
  }

  const sourceByHash = new Map();
  const sourceIndexByHash = new Map();
  const sourceRowHashes = [];
  const collisionHashes = new Set();
  const pools = new Map(checkFields.map((f) => [f, sourceRows.map((r) => r?.[f])]));
  const normSet = new Set(allowNumericNorm);

  for (let i = 0; i < sourceRows.length; i++) {
    const row = sourceRows[i];
    const h = computeRowHash(row, hashFields, { length });
    sourceRowHashes.push(h);
    if (sourceByHash.has(h)) {
      collisionHashes.add(h);
    } else {
      sourceByHash.set(h, row);
      sourceIndexByHash.set(h, i);
    }
  }
  for (const h of collisionHashes) {
    issues.push({ verdict: "HASH_COLLISION", hash: h });
  }

  let targetByHash = null;
  if (targetRows !== null) {
    targetByHash = new Map();
    for (const t of targetRows) {
      const h = computeRowHash(t, hashFields, { length });
      if (!sourceByHash.has(h)) {
        issues.push({ verdict: "UNKNOWN_TARGET", hash: h });
      } else if (targetByHash.has(h) && !collisionHashes.has(h)) {
        collisionHashes.add(h);
        issues.push({ verdict: "HASH_COLLISION", hash: h });
      } else {
        targetByHash.set(h, t);
      }
    }
  }

  if (targetByHash === null && extractedRows.length === 0) {
    issues.push({ verdict: "EMPTY_OUTPUT", message: "extractedRows is empty" });
  }

  const hashCounts = new Map();
  for (const item of extractedRows) {
    if (!item || typeof item !== "object") continue;
    const tag = normalizeHash(item[hashField]);
    if (tag) hashCounts.set(tag, (hashCounts.get(tag) || 0) + 1);
  }

  const reportedDuplicates = new Set();
  const matchedHashes = new Set();
  let hashesPassed = 0;
  let checked = 0;
  let passed = 0;

  for (let i = 0; i < extractedRows.length; i++) {
    const out = extractedRows[i];
    if (!out || typeof out !== "object") {
      issues.push({ verdict: "MISSING_HASH", index: i, actual: null });
      continue;
    }

    const tag = normalizeHash(out[hashField]);
    if (!tag) {
      issues.push({ verdict: "MISSING_HASH", index: i, actual: out[hashField] ?? null });
      continue;
    }

    if (collisionHashes.has(tag)) {
      continue;
    }

    if ((hashCounts.get(tag) || 0) > 1) {
      if (!reportedDuplicates.has(tag)) {
        reportedDuplicates.add(tag);
        issues.push({ verdict: "DUPLICATE_HASH", hash: tag, count: hashCounts.get(tag) });
        if (!targetByHash || targetByHash.has(tag)) {
          checked += checkFields.length;
        }
      }
      continue;
    }

    const source = sourceByHash.get(tag);
    if (!source) {
      issues.push({ verdict: "UNKNOWN_HASH", index: i, hash: tag });
      continue;
    }

    if (targetByHash && !targetByHash.has(tag)) {
      issues.push({
        verdict: "WRONG_TARGET_HASH",
        index: i,
        hash: tag,
        sourceIndex: sourceIndexByHash.get(tag),
      });
      continue;
    }

    matchedHashes.add(tag);
    hashesPassed++;
    const targetIdx = sourceIndexByHash.get(tag);

    for (const field of checkFields) {
      checked++;
      const check = classify(out[field], source[field], pools.get(field), normSet.has(field));
      if (check.verdict === "GROUNDED") {
        passed++;
      } else {
        const issue = {
          hash: tag,
          field,
          expected: source[field],
          actual: out[field] ?? null,
          ...check,
        };
        if (check.verdict === "WRONG_NEIGHBOR") {
          const { owners, rowDist } = findActualOwners(
            sourceRows,
            sourceRowHashes,
            field,
            out[field],
            normSet.has(field),
            targetIdx
          );
          if (owners.length > 0) issue.actualOwner = owners;
          if (rowDist !== null) {
            issue.rowDist = rowDist;
            issue.absRowDist = Math.abs(rowDist);
          }
        }
        issues.push(issue);
      }
    }
  }

  if (targetByHash) {
    for (const h of targetByHash.keys()) {
      if (!collisionHashes.has(h) && !reportedDuplicates.has(h) && !matchedHashes.has(h)) {
        issues.push({ verdict: "MISSING_ROW", hash: h });
        checked += checkFields.length;
      }
    }
  }

  const ok = issues.length === 0;
  return {
    ok,
    verdict: ok ? "PASS" : "FAIL",
    hashField,
    length,
    hashesChecked: targetByHash ? targetByHash.size : extractedRows.length,
    hashesPassed,
    checked,
    passed,
    issues,
  };
}

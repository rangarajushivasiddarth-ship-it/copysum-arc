import { classify } from "./classifier.mjs";

function toTrimmedString(val) {
  if (val === undefined || val === null) return "";
  return String(val).trim();
}

function normNum(val) {
  return String(val ?? "").replace(/[$,\s]/g, "").trim();
}

function findClosestRowDist(targetIdxs, ownerKeys, keyIndices) {
  if (!targetIdxs || targetIdxs.length === 0 || !ownerKeys || ownerKeys.length === 0) {
    return null;
  }
  let best = null;
  for (const tIdx of targetIdxs) {
    for (const ownerKey of ownerKeys) {
      const oIdxs = keyIndices.get(ownerKey);
      if (!oIdxs) continue;
      for (const oIdx of oIdxs) {
        const d = oIdx - tIdx;
        if (best === null || Math.abs(d) < Math.abs(best)) {
          best = d;
        }
      }
    }
  }
  return best;
}

export function verifyBatch(actualRows, targetRows, options = {}) {
  if (!Array.isArray(actualRows)) {
    throw new TypeError("actualRows must be an array");
  }
  if (!Array.isArray(targetRows)) {
    throw new TypeError("targetRows must be an array");
  }

  const {
    keyField,
    fields,
    allowNumericNorm = [],
    contextRows = targetRows,
  } = options;

  if (!keyField || typeof keyField !== "string") {
    throw new TypeError("options.keyField must be a non-empty string");
  }

  const normSet = new Set(allowNumericNorm);
  const checkFields =
    Array.isArray(fields) && fields.length > 0
      ? fields
      : targetRows.length > 0
        ? Object.keys(targetRows[0]).filter((k) => k !== keyField)
        : [];

  // Map each key to its source-log index(es) for row-distance reporting
  const keyIndices = new Map();
  for (let i = 0; i < contextRows.length; i++) {
    const row = contextRows[i];
    if (!row || typeof row !== "object") continue;
    const ownerKey = toTrimmedString(row[keyField]);
    if (!ownerKey) continue;
    if (!keyIndices.has(ownerKey)) keyIndices.set(ownerKey, []);
    keyIndices.get(ownerKey).push(i);
  }

  // Build value pools and owner lookup from all context rows (e.g., all 600 logs)
  const pools = {};
  const ownerMaps = {};
  const normOwnerMaps = {};
  for (const field of checkFields) {
    const poolSet = new Set();
    const ownerMap = new Map();
    const useNorm = normSet.has(field);
    const normOwnerMap = useNorm ? new Map() : null;

    for (const row of contextRows) {
      if (!row || typeof row !== "object") continue;
      const val = toTrimmedString(row[field]);
      const ownerKey = toTrimmedString(row[keyField]);
      if (!val) continue;
      poolSet.add(val);
      if (ownerKey) {
        if (!ownerMap.has(val)) ownerMap.set(val, []);
        const list = ownerMap.get(val);
        if (!list.includes(ownerKey)) list.push(ownerKey);

        if (normOwnerMap) {
          const nVal = normNum(val);
          if (nVal) {
            if (!normOwnerMap.has(nVal)) normOwnerMap.set(nVal, []);
            const nList = normOwnerMap.get(nVal);
            if (!nList.includes(ownerKey)) nList.push(ownerKey);
          }
        }
      }
    }
    pools[field] = [...poolSet];
    ownerMaps[field] = ownerMap;
    if (normOwnerMap) normOwnerMaps[field] = normOwnerMap;
  }

  const targetKeys = new Set(
    targetRows.map((r) => toTrimmedString(r?.[keyField])).filter(Boolean)
  );

  // Index actual rows by keyField and catch duplicates or unknown/typoed keys
  const actualByKey = new Map();
  const duplicateKeys = [];
  const unmatchedKeys = [];

  for (const row of actualRows) {
    if (!row || typeof row !== "object") {
      unmatchedKeys.push(null);
      continue;
    }
    const key = toTrimmedString(row[keyField]);
    if (!key || !targetKeys.has(key)) {
      unmatchedKeys.push(key || null);
      continue;
    }
    if (actualByKey.has(key)) {
      duplicateKeys.push(key);
      continue;
    }
    actualByKey.set(key, row);
  }

  const missingKeys = [];
  const issues = [];
  let checked = 0;

  for (const expectedRow of targetRows) {
    const key = toTrimmedString(expectedRow?.[keyField]);
    const actualRow = actualByKey.get(key);
    if (!actualRow) missingKeys.push(key);

    for (const field of checkFields) {
      checked++;
      const actualVal = actualRow ? actualRow[field] : undefined;
      const expectedVal = expectedRow[field];
      const check = classify(
        actualVal,
        expectedVal,
        pools[field],
        normSet.has(field)
      );
      if (check.verdict !== "GROUNDED") {
        const issue = {
          key,
          field,
          expected: toTrimmedString(expectedVal),
          actual:
            actualVal === undefined || actualVal === null
              ? null
              : String(actualVal).trim(),
          verdict: check.verdict,
          dist: check.dist,
        };
        if (check.verdict === "WRONG_NEIGHBOR") {
          let owners = ownerMaps[field].get(issue.actual) || [];
          if (owners.length === 0 && normOwnerMaps[field]) {
            owners = normOwnerMaps[field].get(normNum(issue.actual)) || [];
          }
          const otherOwners = owners.filter((o) => o !== key);
          issue.actualOwner = otherOwners;
          const rowDist = findClosestRowDist(
            keyIndices.get(key),
            otherOwners,
            keyIndices
          );
          if (rowDist !== null) {
            issue.rowDist = rowDist;
            issue.absRowDist = Math.abs(rowDist);
          }
        }
        issues.push(issue);
      }
    }
  }

  const ok =
    issues.length === 0 &&
    unmatchedKeys.length === 0 &&
    duplicateKeys.length === 0 &&
    missingKeys.length === 0;

  return {
    ok,
    verdict: ok ? "PASS" : "FAIL",
    checked,
    passed: checked - issues.length,
    missingKeys,
    duplicateKeys,
    unmatchedKeys,
    issues,
  };
}

import { createVault } from "./vault.mjs";
import { verifyBatch } from "./verify.mjs";

export function createGuard(options = {}) {
  const {
    keyField,
    fields,
    sealFields = [],
    allowNumericNorm = [],
    prefix = "ARC",
    contextRows = [],
  } = options;

  if (!keyField || typeof keyField !== "string") {
    throw new TypeError("options.keyField must be a non-empty string");
  }
  if (!Array.isArray(contextRows)) {
    throw new TypeError("options.contextRows must be an array");
  }

  const vault = createVault({ prefix });
  const sealSet = new Set(sealFields);
  const checkFields =
    Array.isArray(fields) && fields.length > 0
      ? fields
      : contextRows.length > 0
        ? Object.keys(contextRows[0]).filter((k) => k !== keyField)
        : [];

  const valuesToSeal = [];
  const sealedRows = contextRows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const copy = { ...row };
    for (const field of sealSet) {
      const raw = copy[field];
      if (raw === undefined || raw === null || String(raw) === "") continue;
      valuesToSeal.push(String(raw));
      copy[field] = vault.seal(raw);
    }
    return copy;
  });

  const sourceByKey = new Map();
  for (const row of contextRows) {
    if (!row || typeof row !== "object") continue;
    const rawKey = row[keyField];
    if (rawKey === undefined || rawKey === null) continue;
    const key = String(rawKey).trim();
    if (key && !sourceByKey.has(key)) sourceByKey.set(key, row);
  }

  function sealText(text) {
    return vault.sealText(text, valuesToSeal);
  }

  function inspect(modelRows, targetRows) {
    if (!Array.isArray(modelRows)) {
      throw new TypeError("modelRows must be an array");
    }

    const unsealed =
      sealSet.size > 0
        ? vault.unsealBatch(modelRows, [...sealSet])
        : {
            ok: true,
            rows: modelRows.map((r) => (r && typeof r === "object" ? { ...r } : r)),
            errors: [],
          };

    // If targetRows is omitted, bind each returned row against contextRows by keyField
    let expectedRows = targetRows;
    if (!Array.isArray(expectedRows)) {
      const seen = new Set();
      expectedRows = [];
      for (const row of unsealed.rows) {
        if (!row || typeof row !== "object") continue;
        const rawKey = row[keyField];
        if (rawKey === undefined || rawKey === null) continue;
        const key = String(rawKey).trim();
        if (key && !seen.has(key) && sourceByKey.has(key)) {
          seen.add(key);
          expectedRows.push(sourceByKey.get(key));
        }
      }
    }

    const report = verifyBatch(unsealed.rows, expectedRows, {
      keyField,
      fields: checkFields,
      allowNumericNorm,
      contextRows,
    });

    const ok = unsealed.ok && report.ok;
    return {
      ok,
      verdict: ok ? "PASS" : "FAIL",
      vaultErrors: unsealed.errors,
      unsealedRows: unsealed.rows,
      report,
    };
  }

  return {
    sealedRows,
    sealText,
    inspect,
    stats: () => vault.stats(),
  };
}

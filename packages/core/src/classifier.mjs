import path from "node:path";
import { fileURLToPath } from "node:url";

// Counts single-char edits (add, delete, replace, or swap 2 neighbors)
export function damerauLevenshtein(a, b) {
  const s = String(a);
  const t = String(b);
  const m = s.length;
  const n = t.length;
  if (s === t) return 0;
  if (m === 0) return n;
  if (n === 0) return m;

  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

// Spots broken number, date, and time formats
export function isStructuralMangle(val) {
  const s = String(val).trim();
  if (/^\d+\.\d+,\d+$/.test(s)) return true;               // 1.0,293
  if (/^\d{4}-\d{2}-00$/.test(s) || /^2020\d{2}$/.test(s)) return true; // 2020-06-00 / 202026
  if (/^\d{2}\.\d{2}\.\d{2}\.\d{4}$/.test(s)) return true; // 03.03.20.2026
  if (/^\d{2}:\d{3,}$/.test(s)) return true;               // 13:130
  return false;
}

// Cleans currency symbols and commas so "1,029.30" matches "1029.3"
function canonicalNumber(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim().replace(/^[$\u20AC\u00A3\u20B9]\s*/, "").replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s).toFixed(4);
}

// Gives one clear verdict for what the AI returned
export function classify(actualRaw, expectedRaw, allAnchors = [], allowNumericNorm = false) {
  if (actualRaw === undefined || actualRaw === null || String(actualRaw).trim() === "") {
    return { verdict: "MISSING", dist: null };
  }
  const actual = String(actualRaw).trim();
  const expected = String(expectedRaw).trim();

  if (actual === expected) return { verdict: "GROUNDED", dist: 0 };
  if (isStructuralMangle(actual)) {
    return { verdict: "STRUCTURAL_MANGLE", dist: damerauLevenshtein(actual, expected) };
  }
  const ca = allowNumericNorm ? canonicalNumber(actual) : null;
  if (allowNumericNorm) {
    const ce = canonicalNumber(expected);
    if (ca !== null && ce !== null && ca === ce) return { verdict: "GROUNDED", dist: 0 };
  }
  if (actual.length >= 4 && expected.startsWith(actual)) {
    return { verdict: "PREFIX_TRUNCATION", dist: expected.length - actual.length };
  }
  const matchesNormalizedAnchor =
    ca !== null && allAnchors.some((a) => canonicalNumber(a) === ca);
  if (allAnchors.includes(actual) || matchesNormalizedAnchor) {
    return { verdict: "WRONG_NEIGHBOR", dist: damerauLevenshtein(actual, expected) };
  }

  const dist = damerauLevenshtein(actual, expected);
  if (dist <= 2) {
    const pool = [...new Set([expected, ...allAnchors])];
    const closeCount = pool.filter((a) => damerauLevenshtein(actual, a) <= 2).length;
    return { verdict: closeCount > 1 ? "AMBIGUOUS_MUTATION" : "SILENT_MUTATION", dist };
  }
  return { verdict: "FABRICATED", dist };
}

// Offline self-test (runs only when you run this file directly)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const anchors = ["ord_849201", "ord_849202", "f47ac10b-58cc-4372-a567-0e02b2c3d479", "2026-06-26", "1029.3"];
  const cases = [
    ["Exact match", "ord_849201", "ord_849201", false],
    ["Formatted number", "1,029.30", "1029.3", true],
    ["Wrong neighbor ID", "ord_849202", "ord_849201", false],
    ["Wrong neighbor currency", "$1,029.30", "999.00", true],
    ["1-char UUID flip", "f47ac10d-58cc-4372-a567-0e02b2c3d479", "f47ac10b-58cc-4372-a567-0e02b2c3d479", false],
    ["Ambiguous neighbor flip", "ord_849203", "ord_849201", false],
    ["Date mangle", "2020-06-00", "2026-06-26", false],
    ["Decimal mangle", "1.0,293", "1029.3", true],
    ["Prefix truncation", "f47ac10b", "f47ac10b-58cc-4372-a567-0e02b2c3d479", false],
    ["Fabricated UUID", "11111111-2222-3333-4444-555555555555", "f47ac10b-58cc-4372-a567-0e02b2c3d479", false],
  ];
  console.log("=== CopySum Arc classifier self-test ===");
  for (const [label, actual, expected, norm] of cases) {
    const r = classify(actual, expected, anchors, norm);
    console.log(`${label.padEnd(26)} | ${r.verdict.padEnd(18)} | d=${r.dist ?? "-"} | ${actual}`);
  }
}

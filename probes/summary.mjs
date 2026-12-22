import fs from "node:fs";
import path from "node:path";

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
const pick = (rng, seq) => seq[Math.floor(rng() * seq.length)];
const uniq = (used, fn) => {
  let v = fn();
  while (used.has(v)) v = fn();
  used.add(v);
  return v;
};
const norm = (s) => String(s ?? "").replace(/[$,\s]/g, "").trim();

function genHard(n) {
  const rng = mulberry32(202607);
  const cities = ["Hyderabad", "Bengaluru", "Pune", "Mumbai"];
  const ur = new Set(), ui = new Set(), uu = new Set(), uc = new Set();
  const recs = [];
  for (let i = 0; i < n; i++) {
    recs.push({
      ref: uniq(ur, () => `REF_${Array.from({ length: 6 }, () => pick(rng, "ABCDEFGHJKLMNPQRSTUVWXYZ")).join("")}`),
      order_id: uniq(ui, () => `ord_8492${Array.from({ length: 4 }, () => pick(rng, "013689")).join("")}`),
      uuid: uniq(uu, () => `f47ac10b-58cc-4372-a567-0e02b${Array.from({ length: 7 }, () => pick(rng, "01689ab")).join("")}`),
      conf: uniq(uc, () => `CNF-${Array.from({ length: 6 }, () => pick(rng, "01689")).join("")}`),
      amount: `49${pick(rng, "012689")}${pick(rng, "012689")}.${pick(rng, "01358")}${pick(rng, "01358")}`,
      city: pick(rng, cities),
    });
  }
  return recs;
}

const files = fs.readdirSync("receipts").filter((f) => f.endsWith(".json")).sort();
const cache = new Map();
const tableRows = [];
const swaps = [];

let rawA1Runs = 0;
let rawA1Grounded = 0;
let rawA1Total = 0;
let rawA1Swaps = 0;

for (const f of files) {
  const r = JSON.parse(fs.readFileSync(path.join("receipts", f), "utf8"));
  const iss = Array.isArray(r.issues) ? r.issues : [];
  const swapIss = iss.filter(
    (i) => i && (i.verdict === "WRONG_NEIGHBOR" || i.verdict === "WRONG_TARGET_HASH")
  );
  const total = r.rows ?? r.totalFields ?? "-";
  const scope = r.records
    ? `${r.records}r/${r.targets}t`
    : r.contextChars
      ? `${r.contextChars}ch`
      : r.rows
        ? `${r.rows}rows`
        : "-";
  const mode = r.retryMode ? `${r.mode || "raw"}/${r.retryMode}` : (r.mode || "-");
  const a1 = r.firstAttempt ? `${r.firstAttempt.grounded}/${r.firstAttempt.totalFields}` : "-";
  const score = r.parseError ? "PARSE_ERR" : `${r.grounded}/${total}`;

  const rowDists = [];
  for (const x of swapIss) {
    let signed = null;
    let loc = "";
    const anchor = x.key ?? x.ref ?? x.hash ?? "?";

    if (typeof x.rowDist === "number") {
      signed = x.rowDist;
      const owners = Array.isArray(x.actualOwner) && x.actualOwner.length ? ` owner=${x.actualOwner.join(",")}` : "";
      loc = `signed=${signed >= 0 ? "+" : ""}${signed}${owners}`;
    } else if (r.probe?.startsWith("near-ids-hard")) {
      if (!cache.has(r.records)) cache.set(r.records, genHard(r.records));
      const recs = cache.get(r.records);
      const tIdx = recs.findIndex((rec) => rec.ref === anchor);
      let oIdxs = [];
      if (Array.isArray(x.actualOwner) && x.actualOwner.length) {
        oIdxs = x.actualOwner.map((k) => recs.findIndex((rec) => rec.ref === k)).filter((i) => i >= 0);
      } else {
        const val = String(x.actual ?? "").trim();
        oIdxs = recs.map((rec, i) => (String(rec[x.field] ?? "").trim() === val ? i : -1)).filter((i) => i >= 0);
        if (!oIdxs.length && x.field === "amount") {
          const nVal = norm(val);
          oIdxs = recs.map((rec, i) => (norm(rec.amount) === nVal ? i : -1)).filter((i) => i >= 0);
        }
      }
      const dists = tIdx >= 0 ? oIdxs.map((oi) => oi - tIdx) : [];
      if (dists.length) {
        signed = dists.reduce((a, b) => (Math.abs(a) <= Math.abs(b) ? a : b));
        loc = `row ${tIdx} -> ${oIdxs.join(",")} (signed=${signed >= 0 ? "+" : ""}${signed})`;
      }
    }

    const minAbs = signed !== null ? Math.abs(signed) : null;
    if (minAbs !== null) rowDists.push(minAbs);
    swaps.push({
      file: f,
      probe: r.probe,
      anchor,
      field: x.field ?? "-",
      expected: x.expected ?? "-",
      actual: x.actual ?? x.hash ?? "-",
      minAbs,
      loc: loc || "dist=n/a",
    });
  }

  const swapDist = rowDists.length
    ? [...new Set(rowDists)].sort((a, b) => a - b).join(",")
    : "-";

  const baseStatus = r.parseError
    ? `PARSE (${r.finishReason || "?"})`
    : r.corrupted > 0 || r.verdict === "FAIL"
      ? iss[0]?.verdict || r.verdict || `${r.corrupted} ERR`
      : "CLEAN";
  const tags = [];
  if (r.attempts > 1) tags.push(`${r.attempts}att`);
  if (r.sticky) tags.push("sticky");
  const status = tags.length ? `${baseStatus} (${tags.join(" ")})` : baseStatus;

  tableRows.push({
    probe: r.probe || "?",
    model: r.model || "?",
    scope,
    mode,
    a1,
    score,
    swaps: swapIss.length,
    swapDist,
    ms: r.ms ?? "-",
    status,
  });

  if (r.probe === "near-ids-hard" && !r.parseError && r.records === 600 && r.targets === 50) {
    rawA1Runs++;
    const g = r.firstAttempt ? r.firstAttempt.grounded : r.grounded;
    const t = r.firstAttempt ? r.firstAttempt.totalFields : r.totalFields;
    const c = r.firstAttempt ? r.firstAttempt.corrupted : r.corrupted;
    rawA1Grounded += g;
    rawA1Total += t;
    rawA1Swaps += c;
  }
}

console.log(`=== CopySum Arc Scoreboard (${files.length} receipts) ===`);
console.table(tableRows);
if (rawA1Runs > 0) {
  console.log(
    `\nRaw Attempt-1 baseline (near-ids-hard, 600r/50t): ${rawA1Runs} run(s) | ` +
    `${rawA1Grounded}/${rawA1Total} grounded | ${rawA1Swaps} error(s) in ${rawA1Total} field extractions`
  );
}

swaps.sort((a, b) => (a.minAbs ?? 1e9) - (b.minAbs ?? 1e9));
console.log("\n=== Final Swaps Sorted by Source-Log Line Distance (closest first) ===");
for (const s of swaps) {
  console.log(
    `dist=${s.minAbs ?? "?"} | ${s.loc} | ${s.anchor}.${s.field} | ${s.expected} -> ${s.actual} | ${s.probe} | ${s.file}`
  );
}
if (!swaps.length) console.log("(none found)");

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECEIPTS_DIR = path.join(__dirname, "..", "receipts");

const files = fs.existsSync(RECEIPTS_DIR)
  ? fs.readdirSync(RECEIPTS_DIR).filter((f) => f.endsWith(".json")).sort()
  : [];

if (files.length === 0) {
  console.log("No receipt JSON files found yet.");
} else {
  const rows = [];
  for (const file of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(RECEIPTS_DIR, file), "utf8"));
      const total = r.rows ?? r.totalFields ?? "-";
      const scope = r.records
        ? `${r.records}r/${r.targets}t`
        : r.contextChars
          ? `${r.contextChars}ch`
          : r.rows
            ? `${r.rows}rows`
            : "-";
      const score = r.parseError ? "PARSE_ERR" : `${r.grounded}/${total}`;
      const baseStatus = r.parseError
        ? `PARSE (${r.finishReason || "?"})`
        : r.corrupted > 0
          ? r.issues?.[0]?.verdict || `${r.corrupted} ERR`
          : "CLEAN";
      const status = r.attempts > 1 ? `${baseStatus} (${r.attempts}att)` : baseStatus;

      rows.push({
        probe: r.probe || "?",
        model: r.model || "?",
        scope,
        score,
        ms: r.ms ?? "-",
        status,
      });
    } catch {
      rows.push({ probe: "?", model: "?", scope: "-", score: "BAD_JSON", ms: "-", status: file });
    }
  }

  console.log(`=== CopySum Arc Scoreboard (${rows.length} receipts) ===`);
  console.table(rows);
}

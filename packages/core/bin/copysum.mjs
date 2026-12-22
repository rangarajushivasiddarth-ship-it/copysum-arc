#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  verifyBatch,
  attachRowHashes,
  verifyRowHashes,
  createVault,
  startServer,
} from "../src/index.mjs";

const USAGE = `Usage:
  copysum verify --actual <file> --expected <file> (--key <field> | --hash-fields a,b) [--hash-field row_hash] [--hash-len 8] [--context <file>] [--fields a,b] [--allow-numeric-norm a,b] [--vault <file>] [--seal-fields a,b]
  copysum hash --in <file> --hash-fields a,b [--hash-field row_hash] [--hash-len 8] [--out <file>]
  copysum seal --in <file> --vault <file> (--fields a,b | --values a,b) [--prefix ARC] [--out <file>]
  copysum unseal --in <file> --vault <file> [--fields a,b] [--out <file>]
  copysum scoreboard [--dir receipts] [--json]
  copysum serve [--host 127.0.0.1] [--port 4318]
`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (!cur.startsWith("--")) continue;
    const key = cur.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = "true";
    }
  }
  return args;
}

function splitList(val) {
  return val ? String(val).split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
}

function readJson(filePath) {
  return JSON.parse(readText(filePath));
}

function writeOut(outPath, content) {
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, content, "utf8");
  } else {
    process.stdout.write(content);
  }
}

function loadVault(vaultPath, prefix, mustExist) {
  if (fs.existsSync(vaultPath)) {
    const state = readJson(vaultPath);
    return createVault({ prefix: prefix || state.prefix || "ARC", state });
  }
  if (mustExist) {
    throw new Error(`Vault file not found: ${vaultPath}`);
  }
  return createVault({ prefix: prefix || "ARC" });
}

function parseHashLen(val) {
  if (val === undefined) return 8;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 4 || n > 64) {
    throw new Error("--hash-len must be an integer between 4 and 64");
  }
  return n;
}

function cmdHash(args) {
  if (!args.in) {
    throw new Error("hash requires --in and --hash-fields");
  }
  const hashFields = splitList(args["hash-fields"]);
  if (hashFields.length === 0) {
    throw new Error("hash requires --hash-fields");
  }
  const hashField = args["hash-field"] || "row_hash";
  const length = parseHashLen(args["hash-len"]);
  const rows = readJson(args.in);
  if (!Array.isArray(rows)) {
    throw new Error("Input JSON must be an array");
  }
  const tagged = attachRowHashes(rows, { hashFields, hashField, length });
  writeOut(args.out, JSON.stringify(tagged, null, 2) + "\n");
}

function cmdVerify(args) {
  if (!args.actual || !args.expected) {
    throw new Error("verify requires --actual and --expected");
  }
  const hashFields = splitList(args["hash-fields"]);
  if (!args.key && hashFields.length === 0) {
    throw new Error("verify requires either --key or --hash-fields");
  }

  const actualRows = readJson(args.actual);
  const expectedRows = readJson(args.expected);
  const contextRows = args.context ? readJson(args.context) : expectedRows;
  const fields = splitList(args.fields);
  const allowNumericNorm = splitList(args["allow-numeric-norm"]);
  const sealFields = splitList(args["seal-fields"]);
  const hashField = args["hash-field"] || "row_hash";

  if (hashFields.length > 0 && sealFields.length > 0) {
    for (const f of sealFields) {
      if (hashFields.includes(f) || f === hashField) {
        throw new Error(`--seal-fields cannot overlap with --hash-fields or --hash-field ("${f}")`);
      }
    }
  }

  let rowsToVerify = actualRows;
  let vaultErrors = [];
  if (args.vault) {
    const vault = loadVault(args.vault, args.prefix, true);
    const unsealed = vault.unsealBatch(actualRows, sealFields.length ? sealFields : undefined);
    rowsToVerify = unsealed.rows;
    vaultErrors = unsealed.errors;
  }

  let report;
  if (hashFields.length > 0) {
    const length = parseHashLen(args["hash-len"]);
    const checkFields =
      fields.length > 0
        ? fields
        : expectedRows.length > 0
          ? Object.keys(expectedRows[0]).filter((k) => k !== hashField && k !== args.key)
          : [];
    report =
      args.vault && vaultErrors.length > 0
        ? {
            ok: false,
            verdict: "FAIL",
            hashField,
            length,
            hashesChecked: expectedRows.length,
            hashesPassed: 0,
            checked: 0,
            passed: 0,
            issues: [],
          }
        : verifyRowHashes(rowsToVerify, contextRows, {
            hashFields,
            checkFields,
            targetRows: expectedRows,
            hashField,
            length,
            allowNumericNorm,
          });
  } else {
    report = verifyBatch(rowsToVerify, expectedRows, {
      keyField: args.key,
      fields: fields.length ? fields : undefined,
      allowNumericNorm,
      contextRows,
    });
  }

  const ok = args.vault ? vaultErrors.length === 0 && report.ok : report.ok;
  const output = args.vault
    ? { ...report, ok, verdict: ok ? "PASS" : "FAIL", vaultErrors }
    : report;

  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  process.exitCode = ok ? 0 : 1;
}

function cmdSeal(args) {
  if (!args.in || !args.vault) {
    throw new Error("seal requires --in and --vault");
  }
  const fields = splitList(args.fields);
  const values = splitList(args.values);
  if (fields.length === 0 && values.length === 0) {
    throw new Error("seal requires either --fields or --values");
  }
  const vault = loadVault(args.vault, args.prefix, false);
  const raw = readText(args.in);
  let output;

  if (fields.length > 0) {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) {
      throw new Error("Input JSON must be an array when using --fields");
    }
    const sealedRows = rows.map((row) => {
      if (!row || typeof row !== "object") return row;
      const copy = { ...row };
      for (const f of fields) {
        if (copy[f] !== undefined && copy[f] !== null && String(copy[f]) !== "") {
          copy[f] = vault.seal(copy[f]);
        }
      }
      return copy;
    });
    output = JSON.stringify(sealedRows, null, 2) + "\n";
  } else {
    output = vault.sealText(raw, values);
  }

  fs.mkdirSync(path.dirname(path.resolve(args.vault)), { recursive: true });
  fs.writeFileSync(args.vault, JSON.stringify(vault.toJSON(), null, 2) + "\n", "utf8");
  writeOut(args.out, output);
}

function cmdUnseal(args) {
  if (!args.in || !args.vault) {
    throw new Error("unseal requires --in and --vault");
  }
  const vault = loadVault(args.vault, args.prefix, true);
  const raw = readText(args.in);
  const fields = splitList(args.fields);
  const isJson = fields.length > 0 || args.in.toLowerCase().endsWith(".json");

  if (isJson) {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) {
      throw new Error("Input JSON must be an array");
    }
    const res = vault.unsealBatch(rows, fields.length ? fields : undefined);
    if (!res.ok) {
      process.stderr.write(JSON.stringify({ ok: false, errors: res.errors }, null, 2) + "\n");
      process.exitCode = 1;
      return;
    }
    writeOut(args.out, JSON.stringify(res.rows, null, 2) + "\n");
  } else {
    const res = vault.unsealText(raw);
    if (!res.ok) {
      process.stderr.write(JSON.stringify({ ok: false, errors: res.errors }, null, 2) + "\n");
      process.exitCode = 1;
      return;
    }
    writeOut(args.out, res.text);
  }
}

function cmdScoreboard(args) {
  const dir = args.dir || "receipts";
  if (!fs.existsSync(dir)) {
    throw new Error(`Receipts directory not found: ${dir}`);
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    process.stdout.write("No receipt JSON files found.\n");
    return;
  }
  const rows = files.map((file) => {
    try {
      const r = readJson(path.join(dir, file));
      const total = r.rows ?? r.totalFields ?? "-";
      const scope = r.records
        ? `${r.records}r/${r.targets}t`
        : r.contextChars
          ? `${r.contextChars}ch`
          : r.rows
            ? `${r.rows}rows`
            : "-";
      const a1 = r.firstAttempt ? `${r.firstAttempt.grounded}/${r.firstAttempt.totalFields}` : "-";
      const score = r.parseError ? "PARSE_ERR" : `${r.grounded}/${total}`;
      const issues = Array.isArray(r.issues) ? r.issues : [];
      const swapIssues = issues.filter(
        (i) => i && (i.verdict === "WRONG_NEIGHBOR" || i.verdict === "WRONG_TARGET_HASH")
      );
      const dists = swapIssues
        .map((i) =>
          typeof i.absRowDist === "number"
            ? i.absRowDist
            : typeof i.rowDist === "number"
              ? Math.abs(i.rowDist)
              : null
        )
        .filter((d) => d !== null);
      const swapDist = dists.length > 0 ? [...new Set(dists)].sort((a, b) => a - b).join(",") : "-";
      const baseStatus = r.parseError
        ? `PARSE (${r.finishReason || "?"})`
        : r.corrupted > 0
          ? issues[0]?.verdict || `${r.corrupted} ERR`
          : "CLEAN";
      const status = r.attempts > 1 ? `${baseStatus} (${r.attempts}att)` : baseStatus;

      return {
        probe: r.probe || "?",
        model: r.model || "?",
        scope,
        a1,
        score,
        swaps: swapIssues.length,
        swapDist,
        ms: r.ms ?? "-",
        status,
      };
    } catch {
      return {
        probe: "?",
        model: "?",
        scope: "-",
        a1: "-",
        score: "BAD_JSON",
        swaps: "-",
        swapDist: "-",
        ms: "-",
        status: file,
      };
    }
  });
  if (args.json === "true") {
    process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  } else {
    console.table(rows);
  }
}

async function cmdServe(args) {
  const host = args.host || "127.0.0.1";
  const port = args.port === undefined ? 4318 : Number(args.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  const { server, url } = await startServer({ host, port });
  process.stdout.write(`copysum-arc server listening at ${url}\n`);
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    process.stderr.write("Warning: bound to a non-loopback host with no built-in authentication.\n");
  }
  const close = () => server.close(() => process.exit(0));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(USAGE);
    return;
  }
  const args = parseArgs(rest);
  try {
    if (cmd === "verify") cmdVerify(args);
    else if (cmd === "hash") cmdHash(args);
    else if (cmd === "seal") cmdSeal(args);
    else if (cmd === "unseal") cmdUnseal(args);
    else if (cmd === "scoreboard") cmdScoreboard(args);
    else if (cmd === "serve") await cmdServe(args);
    else {
      process.stderr.write(`Unknown command: ${cmd}\n${USAGE}`);
      process.exitCode = 2;
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 2;
  }
}

main();

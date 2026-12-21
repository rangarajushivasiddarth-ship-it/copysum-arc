#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { verifyBatch, createVault, startServer } from "../src/index.mjs";

const USAGE = `Usage:
  copysum verify --actual <file> --expected <file> --key <field> [--context <file>] [--fields a,b] [--allow-numeric-norm a,b] [--vault <file>] [--seal-fields a,b]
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

function cmdVerify(args) {
  if (!args.actual || !args.expected || !args.key) {
    throw new Error("verify requires --actual, --expected, and --key");
  }
  const actualRows = readJson(args.actual);
  const expectedRows = readJson(args.expected);
  const contextRows = args.context ? readJson(args.context) : expectedRows;
  const fields = splitList(args.fields);
  const allowNumericNorm = splitList(args["allow-numeric-norm"]);
  const sealFields = splitList(args["seal-fields"]);

  let rowsToVerify = actualRows;
  let vaultErrors = [];
  if (args.vault) {
    const vault = loadVault(args.vault, args.prefix, true);
    const unsealed = vault.unsealBatch(actualRows, sealFields.length ? sealFields : undefined);
    rowsToVerify = unsealed.rows;
    vaultErrors = unsealed.errors;
  }

  const report = verifyBatch(rowsToVerify, expectedRows, {
    keyField: args.key,
    fields: fields.length ? fields : undefined,
    allowNumericNorm,
    contextRows,
  });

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
      const score = r.parseError ? "PARSE_ERR" : `${r.grounded}/${total}`;
      const status = r.parseError
        ? `PARSE (${r.finishReason || "?"})`
        : r.corrupted > 0
          ? r.issues?.[0]?.verdict || `${r.corrupted} ERR`
          : "CLEAN";
      return { probe: r.probe || "?", model: r.model || "?", scope, score, ms: r.ms ?? "-", status };
    } catch {
      return { probe: "?", model: "?", scope: "-", score: "BAD_JSON", ms: "-", status: file };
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
    else if (cmd === "seal") cmdSeal(args);
    else if (cmd === "unseal") cmdUnseal(args);
    else if (cmd === "scoreboard") cmdScoreboard(args);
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

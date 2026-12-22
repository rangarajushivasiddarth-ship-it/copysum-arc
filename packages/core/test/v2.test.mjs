import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  verifyBatch,
  attachRowHashes,
  extractJsonArray,
  runGuarded,
  startServer,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, "..", "bin", "copysum.mjs");
const REPO_ROOT = path.join(__dirname, "..", "..", "..");

const rows = [
  { ref: "REF_MUKTCK", conf: "CNF-660668" },
  { ref: "REF_JUNYBH", conf: "CNF-906181" },
];

const richRows = [
  { ref: "R0", city: "Hyderabad", amount: "4901.53", order_id: "ord_1001", conf: "CNF-111111" },
  { ref: "R1", city: "Bengaluru", amount: "4910.00", order_id: "ord_1002", conf: "CNF-222222" },
  { ref: "R2", city: "Pune", amount: "4922.10", order_id: "ord_1003", conf: "CNF-333333" },
];

describe("extractJsonArray", () => {
  it("parses fenced JSON after thinking tags and rejects junk", () => {
    const raw = '<think>hmm</think>\nResult:\n```json\n[{"ref":"A","conf":"1"}]\n```';
    assert.deepEqual(extractJsonArray(raw), [{ ref: "A", conf: "1" }]);
    assert.equal(extractJsonArray("no json here"), null);
  });
});

describe("verifyBatch rowDist and numeric norm", () => {
  it("attaches signed rowDist, absRowDist, and normalized numeric actualOwner", () => {
    const fwd = verifyBatch(
      [{ ref: "R0", amount: "$4,922.10", conf: "CNF-111111" }],
      [richRows[0]],
      {
        keyField: "ref",
        fields: ["amount", "conf"],
        allowNumericNorm: ["amount"],
        contextRows: richRows,
      }
    );
    assert.equal(fwd.ok, false);
    assert.equal(fwd.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.deepEqual(fwd.issues[0].actualOwner, ["R2"]);
    assert.equal(fwd.issues[0].rowDist, 2);
    assert.equal(fwd.issues[0].absRowDist, 2);

    const back = verifyBatch(
      [{ ref: "R2", amount: "4901.53", conf: "CNF-333333" }],
      [richRows[2]],
      {
        keyField: "ref",
        fields: ["amount", "conf"],
        allowNumericNorm: ["amount"],
        contextRows: richRows,
      }
    );
    assert.equal(back.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.deepEqual(back.issues[0].actualOwner, ["R0"]);
    assert.equal(back.issues[0].rowDist, -2);
    assert.equal(back.issues[0].absRowDist, 2);
  });
});

describe("runGuarded", () => {
  it("retries on neighbor swap and bad checksum without leaking the secret value", async () => {
    const seenHints = [];
    const res = await runGuarded({
      keyField: "ref",
      fields: ["conf"],
      sealFields: ["conf"],
      contextRows: rows,
      targetRows: [rows[0]],
      promptText: "REF_MUKTCK -> CNF-660668 | REF_JUNYBH -> CNF-906181",
      maxRetries: 1,
      callModel: async ({ sealedRows, sealedPrompt, attempt, retryHint }) => {
        seenHints.push(retryHint);
        assert.equal(sealedPrompt.includes("CNF-660668"), false);
        if (attempt === 1) {
          return JSON.stringify([{ ref: "REF_MUKTCK", conf: sealedRows[1].conf }]);
        }
        return JSON.stringify([{ ref: "REF_MUKTCK", conf: sealedRows[0].conf }]);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(res.history[0].report.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.equal(seenHints[1].includes("CNF-660668"), false);
    assert.equal(seenHints[1].includes("WRONG_NEIGHBOR"), true);
    assert.equal(res.unsealedRows[0].conf, "CNF-660668");
  });

  it("reports parseError on non-JSON output", async () => {
    const res = await runGuarded({
      keyField: "ref",
      fields: ["conf"],
      contextRows: rows,
      targetRows: [rows[0]],
      callModel: async () => "sorry, cannot comply",
    });
    assert.equal(res.ok, false);
    assert.equal(res.parseError, true);
    assert.equal(res.attempts, 1);
  });

  it("detects sticky repeated swaps and isolates failing sealed retryRows", async () => {
    const seen = [];
    const res = await runGuarded({
      keyField: "ref",
      fields: ["conf"],
      sealFields: ["conf"],
      contextRows: rows,
      targetRows: [rows[0]],
      maxRetries: 2,
      callModel: async ({ sealedRows, attempt, retryStrategy, sticky, stickyIssues, retryRows }) => {
        seen.push({ attempt, retryStrategy, sticky, stickyIssues, retryRows });
        if (attempt <= 2) {
          return JSON.stringify([{ ref: "REF_MUKTCK", conf: sealedRows[1].conf }]);
        }
        return JSON.stringify([{ ref: "REF_MUKTCK", conf: sealedRows[0].conf }]);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 3);
    assert.equal(seen[1].sticky, false);
    assert.equal(seen[1].retryStrategy, "hint");
    assert.equal(seen[2].sticky, true);
    assert.equal(seen[2].retryStrategy, "isolate");
    assert.equal(seen[2].stickyIssues[0].verdict, "WRONG_NEIGHBOR");
    assert.equal(seen[2].retryRows.length, 1);
    assert.equal(seen[2].retryRows[0].ref, "REF_MUKTCK");
    assert.notEqual(seen[2].retryRows[0].conf, "CNF-660668");
  });

  it("merges partial retries in keyed sealed mode without losing verified rows", async () => {
    const res = await runGuarded({
      keyField: "ref",
      fields: ["conf"],
      sealFields: ["conf"],
      contextRows: rows,
      targetRows: rows,
      maxRetries: 1,
      mergePartialRetry: true,
      callModel: async ({ sealedRows, attempt, retryRows }) => {
        if (attempt === 1) {
          return JSON.stringify([
            { ref: "REF_MUKTCK", conf: sealedRows[0].conf },
            { ref: "REF_JUNYBH", conf: sealedRows[0].conf },
          ]);
        }
        assert.equal(retryRows.length, 1);
        assert.equal(retryRows[0].ref, "REF_JUNYBH");
        return JSON.stringify([{ ref: "REF_JUNYBH", conf: sealedRows[1].conf }]);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(res.unsealedRows.length, 2);
    const byRef = new Map(res.unsealedRows.map((r) => [r.ref, r.conf]));
    assert.equal(byRef.get("REF_MUKTCK"), "CNF-660668");
    assert.equal(byRef.get("REF_JUNYBH"), "CNF-906181");
  });

  it("supports opt-in hashFields mode with sealFields, rowDist, and partial retry merge", async () => {
    const hashFields = ["city", "amount", "order_id"];
    await assert.rejects(
      () =>
        runGuarded({
          hashFields,
          sealFields: ["order_id"],
          fields: ["amount", "conf"],
          contextRows: richRows,
          targetRows: [richRows[0]],
          callModel: async () => "[]",
        }),
      TypeError
    );

    const res = await runGuarded({
      hashFields,
      fields: ["amount", "conf"],
      sealFields: ["conf"],
      contextRows: richRows,
      targetRows: [richRows[0], richRows[1]],
      promptText: "R0 CNF-111111 | R1 CNF-222222 | R2 CNF-333333",
      maxRetries: 1,
      mergePartialRetry: true,
      callModel: async ({ sealedRows, sealedPrompt, attempt, retryRows }) => {
        assert.equal(sealedPrompt.includes("CNF-222222"), false);
        if (attempt === 1) {
          return JSON.stringify([
            { row_hash: sealedRows[0].row_hash, amount: "4901.53", conf: sealedRows[0].conf },
            { row_hash: sealedRows[1].row_hash, amount: "4910.00", conf: sealedRows[2].conf },
          ]);
        }
        assert.equal(retryRows.length, 1);
        assert.equal(retryRows[0].row_hash, sealedRows[1].row_hash);
        return JSON.stringify([
          { row_hash: sealedRows[1].row_hash, amount: "4910.00", conf: sealedRows[1].conf },
        ]);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "row-hash");
    assert.equal(res.attempts, 2);
    assert.equal(res.stats.leaked, 0);
    assert.equal(res.history[0].report.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.equal(res.history[0].report.issues[0].rowDist, 1);
    assert.equal(res.history[0].report.issues[0].absRowDist, 1);
    assert.equal(res.unsealedRows.length, 2);
    const byAmount = new Map(res.unsealedRows.map((r) => [r.amount, r.conf]));
    assert.equal(byAmount.get("4901.53"), "CNF-111111");
    assert.equal(byAmount.get("4910.00"), "CNF-222222");
  });
});

describe("local HTTP server", () => {
  let srv;
  let base;
  after(async () => {
    if (srv) await new Promise((r) => srv.close(r));
  });

  it("handles health, seal, unseal, verify, guard/inspect, and hash endpoints fail-closed", async () => {
    const started = await startServer({ port: 0 });
    srv = started.server;
    base = started.url;

    const post = async (p, body) => {
      const r = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };

    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.version, "2.1.0");

    const sealed = await post("/seal", { rows, fields: ["conf"] });
    assert.equal(sealed.status, 200);
    assert.notEqual(sealed.body.rows[0].conf, "CNF-660668");

    const goodUnseal = await post("/unseal", { rows: sealed.body.rows, fields: ["conf"], vault: sealed.body.vault });
    assert.equal(goodUnseal.status, 200);
    assert.deepEqual(goodUnseal.body.rows, rows);

    const badUnseal = await post("/unseal", {
      rows: [{ ref: "REF_MUKTCK", conf: "[[ARC_002_5]]" }],
      fields: ["conf"],
      vault: sealed.body.vault,
    });
    assert.equal(badUnseal.status, 422);
    assert.equal(badUnseal.body.errors[0].reason, "CHECKSUM_MISMATCH");

    const okGuard = await post("/guard/inspect", {
      keyField: "ref",
      fields: ["conf"],
      sealFields: ["conf"],
      vault: sealed.body.vault,
      modelRows: [sealed.body.rows[0]],
      targetRows: [rows[0]],
      contextRows: rows,
    });
    assert.equal(okGuard.status, 200);
    assert.equal(okGuard.body.verdict, "PASS");

    const swapGuard = await post("/guard/inspect", {
      keyField: "ref",
      fields: ["conf"],
      sealFields: ["conf"],
      vault: sealed.body.vault,
      modelRows: [{ ref: "REF_MUKTCK", conf: sealed.body.rows[1].conf }],
      targetRows: [rows[0]],
      contextRows: rows,
    });
    assert.equal(swapGuard.status, 422);
    assert.equal(swapGuard.body.report.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.equal(swapGuard.body.report.issues[0].rowDist, 1);

    const v = await post("/verify", {
      keyField: "ref",
      actual: [{ ref: "REF_MUKTCK", conf: "CNF-906181" }],
      expected: [rows[0]],
      contextRows: rows,
    });
    assert.equal(v.status, 200);
    assert.equal(v.body.issues[0].actualOwner[0], "REF_JUNYBH");
    assert.equal(v.body.issues[0].rowDist, 1);

    const hashFields = ["city", "amount", "order_id"];
    const attached = await post("/hash/attach", { rows: richRows, hashFields });
    assert.equal(attached.status, 200);
    assert.equal(attached.body.rows[0].row_hash.length, 8);

    const badLen = await post("/hash/attach", { rows: richRows, hashFields, length: 2 });
    assert.equal(badLen.status, 400);

    const collision = await post("/hash/attach", { rows: [richRows[0], { ...richRows[0] }], hashFields });
    assert.equal(collision.status, 422);

    const okHash = await post("/hash/verify", {
      hashFields,
      checkFields: ["amount", "conf"],
      sourceRows: richRows,
      targetRows: [richRows[0]],
      extractedRows: [{ row_hash: attached.body.rows[0].row_hash, amount: "4901.53", conf: "CNF-111111" }],
    });
    assert.equal(okHash.status, 200);
    assert.equal(okHash.body.ok, true);

    const swapHash = await post("/hash/verify", {
      hashFields,
      checkFields: ["amount", "conf"],
      sourceRows: richRows,
      targetRows: [richRows[0]],
      extractedRows: [{ row_hash: attached.body.rows[0].row_hash, amount: "4901.53", conf: "CNF-222222" }],
    });
    assert.equal(swapHash.status, 422);
    assert.equal(swapHash.body.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.deepEqual(swapHash.body.issues[0].actualOwner, [attached.body.rows[1].row_hash]);
    assert.equal(swapHash.body.issues[0].rowDist, 1);

    assert.equal((await fetch(`${base}/missing`)).status, 404);
    assert.equal((await fetch(`${base}/seal`)).status, 405);
  });
});

describe("CLI v2.1 additions", () => {
  it("runs hash, verify --hash-fields, scoreboard --json, and serve --port 0", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copysum-cli-v21-"));
    try {
      const hashFields = ["city", "amount", "order_id"];
      const tagged = attachRowHashes(richRows, { hashFields });
      const srcFile = path.join(tmp, "source.json");
      const targetFile = path.join(tmp, "target.json");
      const goodFile = path.join(tmp, "good.json");
      const swapFile = path.join(tmp, "swap.json");
      const outFile = path.join(tmp, "hashed.json");

      fs.writeFileSync(srcFile, JSON.stringify(richRows));
      fs.writeFileSync(targetFile, JSON.stringify([richRows[0]]));
      fs.writeFileSync(goodFile, JSON.stringify([{ row_hash: tagged[0].row_hash, amount: "4901.53", conf: "CNF-111111" }]));
      fs.writeFileSync(swapFile, JSON.stringify([{ row_hash: tagged[0].row_hash, amount: "4901.53", conf: "CNF-222222" }]));

      const hRes = spawnSync(
        process.execPath,
        [BIN, "hash", "--in", srcFile, "--hash-fields", hashFields.join(","), "--out", outFile],
        { encoding: "utf8" }
      );
      assert.equal(hRes.status, 0);
      assert.equal(JSON.parse(fs.readFileSync(outFile, "utf8"))[0].row_hash, tagged[0].row_hash);

      const okRes = spawnSync(
        process.execPath,
        [
          BIN, "verify",
          "--actual", goodFile,
          "--expected", targetFile,
          "--context", srcFile,
          "--hash-fields", hashFields.join(","),
          "--fields", "amount,conf",
        ],
        { encoding: "utf8" }
      );
      assert.equal(okRes.status, 0);
      assert.equal(JSON.parse(okRes.stdout).ok, true);

      const badRes = spawnSync(
        process.execPath,
        [
          BIN, "verify",
          "--actual", swapFile,
          "--expected", targetFile,
          "--context", srcFile,
          "--hash-fields", hashFields.join(","),
          "--fields", "amount,conf",
        ],
        { encoding: "utf8" }
      );
      assert.equal(badRes.status, 1);
      const badJson = JSON.parse(badRes.stdout);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.issues[0].verdict, "WRONG_NEIGHBOR");
      assert.equal(badJson.issues[0].rowDist, 1);

      const sbRes = spawnSync(
        process.execPath,
        [BIN, "scoreboard", "--dir", path.join(REPO_ROOT, "receipts"), "--json"],
        { encoding: "utf8" }
      );
      assert.equal(sbRes.status, 0);
      const sbJson = JSON.parse(sbRes.stdout);
      assert.ok(sbJson.length >= 13);
      assert.ok("a1" in sbJson[0] && "swaps" in sbJson[0] && "swapDist" in sbJson[0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const child = spawn(process.execPath, [BIN, "serve", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const url = await new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => reject(new Error(`copysum serve timed out. out=${out} err=${err}`)), 5000);
        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
          const m = out.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.stderr.on("data", (chunk) => {
          err += chunk.toString();
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`copysum serve exited early (${code}): ${err}`));
        });
      });

      const health = await (await fetch(`${url}/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.version, "2.1.0");
    } finally {
      if (!child.killed) child.kill();
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("close", resolve);
      });
    }
  });
});

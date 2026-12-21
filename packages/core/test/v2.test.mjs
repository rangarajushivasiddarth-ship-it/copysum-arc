import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { extractJsonArray, runGuarded, startServer } from "../src/index.mjs";

const rows = [
  { ref: "REF_MUKTCK", conf: "CNF-660668" },
  { ref: "REF_JUNYBH", conf: "CNF-906181" },
];

describe("extractJsonArray", () => {
  it("parses fenced JSON after thinking tags and rejects junk", () => {
    const raw = '<think>hmm</think>\nResult:\n```json\n[{"ref":"A","conf":"1"}]\n```';
    assert.deepEqual(extractJsonArray(raw), [{ ref: "A", conf: "1" }]);
    assert.equal(extractJsonArray("no json here"), null);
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
});

describe("local HTTP server", () => {
  let srv;
  let base;
  after(async () => {
    if (srv) await new Promise((r) => srv.close(r));
  });

  it("handles health, seal, unseal, verify, and guard/inspect fail-closed", async () => {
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
    assert.equal(h.version, "2.0.0");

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

    const v = await post("/verify", {
      keyField: "ref",
      actual: [{ ref: "REF_MUKTCK", conf: "CNF-906181" }],
      expected: [rows[0]],
      contextRows: rows,
    });
    assert.equal(v.status, 200);
    assert.equal(v.body.issues[0].actualOwner[0], "REF_JUNYBH");

    assert.equal((await fetch(`${base}/missing`)).status, 404);
    assert.equal((await fetch(`${base}/seal`)).status, 405);
  });
});

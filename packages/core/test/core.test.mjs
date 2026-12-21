import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classify, verifyBatch, createVault, createGuard } from "../src/index.mjs";

describe("classify re-export", () => {
  it("marks an exact match as GROUNDED", () => {
    const res = classify("CNF-660668", "CNF-660668", ["CNF-660668"], false);
    assert.equal(res.verdict, "GROUNDED");
  });
});

describe("verifyBatch", () => {
  it("passes when every field matches its owning record", () => {
    const rows = [
      { ref: "REF_A", conf: "CNF-111111", amount: "4900.50" },
      { ref: "REF_B", conf: "CNF-222222", amount: "5100.25" },
    ];
    const res = verifyBatch(rows, rows, { keyField: "ref" });
    assert.equal(res.ok, true);
    assert.equal(res.verdict, "PASS");
    assert.equal(res.checked, 4);
    assert.equal(res.passed, 4);
    assert.deepEqual(res.issues, []);
  });

  it("catches cross-record hijack (REF_MUKTCK -> CNF-906181) and names actualOwner", () => {
    const contextRows = [
      { ref: "REF_MUKTCK", conf: "CNF-660668", order_id: "ord_84926919" },
      { ref: "REF_JUNYBH", conf: "CNF-906181", order_id: "ord_84920100" },
      { ref: "REF_CLEAN1", conf: "CNF-111111", order_id: "ord_84921111" },
    ];
    const targetRows = [contextRows[0], contextRows[2]];
    const actualRows = [
      { ref: "REF_MUKTCK", conf: "CNF-906181", order_id: "ord_84926919" },
      { ref: "REF_CLEAN1", conf: "CNF-111111", order_id: "ord_84921112" },
    ];

    const res = verifyBatch(actualRows, targetRows, { keyField: "ref", contextRows });
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "FAIL");
    assert.equal(res.checked, 4);
    assert.equal(res.passed, 2);

    const hijack = res.issues.find((i) => i.key === "REF_MUKTCK");
    assert.equal(hijack.verdict, "WRONG_NEIGHBOR");
    assert.equal(hijack.dist, 4);
    assert.deepEqual(hijack.actualOwner, ["REF_JUNYBH"]);

    const mutation = res.issues.find((i) => i.key === "REF_CLEAN1");
    assert.equal(mutation.verdict, "SILENT_MUTATION");
    assert.equal(mutation.dist, 1);
  });

  it("reports missing, duplicate, and unmatched keys", () => {
    const targetRows = [
      { ref: "REF_1", conf: "CNF-100001" },
      { ref: "REF_2", conf: "CNF-100002" },
    ];
    const actualRows = [
      { ref: "REF_1", conf: "CNF-100001" },
      { ref: "REF_1", conf: "CNF-100001" },
      { ref: "REF_TYPO", conf: "CNF-100002" },
    ];

    const res = verifyBatch(actualRows, targetRows, { keyField: "ref" });
    assert.equal(res.ok, false);
    assert.deepEqual(res.missingKeys, ["REF_2"]);
    assert.deepEqual(res.duplicateKeys, ["REF_1"]);
    assert.deepEqual(res.unmatchedKeys, ["REF_TYPO"]);
  });

  it("throws TypeError on invalid arguments", () => {
    assert.throws(() => verifyBatch("not-an-array", [], { keyField: "ref" }), TypeError);
    assert.throws(() => verifyBatch([], [], {}), TypeError);
  });
});

describe("createVault", () => {
  it("seals deterministically and round-trips longest values first", () => {
    const v = createVault();
    assert.equal(v.seal("ord_8492"), v.seal("ord_8492"));

    const raw = "short=ord_8492 long=ord_849200";
    const sealed = v.sealText(raw, ["ord_8492", "ord_849200"]);
    assert.equal(sealed.includes("ord_8492"), false);
    assert.equal(v.stats().size, 2);

    const restored = v.unsealText(sealed);
    assert.equal(restored.ok, true);
    assert.equal(restored.text, raw);
    assert.deepEqual(restored.errors, []);
  });

  it("catches checksum mismatch on single-digit flip and adjacent digit swap", () => {
    const v = createVault();
    const tok = v.seal("CNF-660668");

    const flipped = v.unseal(tok.replace("001", "002"));
    assert.equal(flipped.ok, false);
    assert.equal(flipped.reason, "CHECKSUM_MISMATCH");

    const swapped = v.unseal(tok.replace("001", "010"));
    assert.equal(swapped.ok, false);
    assert.equal(swapped.reason, "CHECKSUM_MISMATCH");
  });

  it("catches malformed and unknown valid-checksum aliases", () => {
    const v1 = createVault();
    v1.seal("CNF-1");

    const v2 = createVault();
    v2.seal("CNF-1");
    const unseenValidToken = v2.seal("CNF-2");

    assert.equal(v1.unseal("[[ARC_BAD]]").reason, "MALFORMED_ALIAS");
    assert.equal(v1.unseal(unseenValidToken).reason, "UNKNOWN_ALIAS");
  });

  it("unsealBatch fails closed and does not mutate input rows", () => {
    const v = createVault();
    const tok = v.seal("CNF-660668");
    const badTok = tok.replace("001", "002");

    const input = [
      { ref: "REF_1", conf: tok },
      { ref: "REF_2", conf: badTok },
    ];
    const res = v.unsealBatch(input, ["conf"]);

    assert.equal(res.ok, false);
    assert.equal(res.rows[0].conf, "CNF-660668");
    assert.equal(res.rows[1].conf, badTok);
    assert.equal(input[0].conf, tok);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].rowIndex, 1);
    assert.equal(res.errors[0].field, "conf");
    assert.equal(res.errors[0].reason, "CHECKSUM_MISMATCH");
  });

  it("throws TypeError on invalid prefix", () => {
    assert.throws(() => createVault({ prefix: "lowercase" }), TypeError);
  });
});

describe("createGuard", () => {
  const contextRows = [
    { ref: "REF_MUKTCK", conf: "CNF-660668" },
    { ref: "REF_JUNYBH", conf: "CNF-906181" },
  ];

  it("seals context rows, rewrites raw text, and passes valid output", () => {
    const guard = createGuard({ keyField: "ref", sealFields: ["conf"], contextRows });
    const raw = "REF_MUKTCK conf=CNF-660668 | REF_JUNYBH conf=CNF-906181";
    const sealed = guard.sealText(raw);
    assert.equal(sealed.includes("CNF-660668"), false);
    assert.equal(sealed.includes("CNF-906181"), false);
    assert.equal(guard.stats().size, 2);

    const res = guard.inspect([guard.sealedRows[0]], [contextRows[0]]);
    assert.equal(res.ok, true);
    assert.equal(res.verdict, "PASS");
    assert.deepEqual(res.vaultErrors, []);
    assert.equal(res.unsealedRows[0].conf, "CNF-660668");
  });

  it("catches valid neighbor alias placed on the wrong record", () => {
    const guard = createGuard({ keyField: "ref", sealFields: ["conf"], contextRows });
    const res = guard.inspect(
      [{ ref: "REF_MUKTCK", conf: guard.sealedRows[1].conf }],
      [contextRows[0]]
    );
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "FAIL");
    assert.deepEqual(res.vaultErrors, []);
    assert.equal(res.report.issues[0].verdict, "WRONG_NEIGHBOR");
    assert.deepEqual(res.report.issues[0].actualOwner, ["REF_JUNYBH"]);
  });

  it("fails closed on corrupted alias and reports missing target rows", () => {
    const guard = createGuard({ keyField: "ref", sealFields: ["conf"], contextRows });
    const res = guard.inspect(
      [{ ref: "REF_MUKTCK", conf: "[[ARC_002_5]]" }],
      contextRows
    );
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "FAIL");
    assert.equal(res.vaultErrors[0].reason, "CHECKSUM_MISMATCH");
    assert.deepEqual(res.report.missingKeys, ["REF_JUNYBH"]);
  });

  it("throws TypeError on invalid options", () => {
    assert.throws(() => createGuard({ contextRows }), TypeError);
    assert.throws(() => createGuard({ keyField: "ref", contextRows: "bad" }), TypeError);
  });
});

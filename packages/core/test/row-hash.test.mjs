import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { computeRowHash, attachRowHashes, verifyRowHashes } from "../src/index.mjs";

const rows = [
  { city: "Hyderabad", amount: "4901.53", order_id: "ord_1001", conf: "CNF-111111" },
  { city: "Bengaluru", amount: "4922.10", order_id: "ord_1002", conf: "CNF-222222" },
  { city: "Pune", amount: "4988.45", order_id: "ord_1003", conf: "CNF-333333" },
];
const hashFields = ["city", "amount", "order_id"];
const checkFields = ["amount", "conf"];

describe("rowHash", () => {
  test("computeRowHash is deterministic, trimmed, and delimiter-safe", () => {
    const h1 = computeRowHash({ a: " x ", b: "y" }, ["a", "b"]);
    const h2 = computeRowHash({ a: "x", b: "y" }, ["a", "b"]);
    assert.equal(h1, h2);
    assert.equal(h1.length, 8);

    const d1 = computeRowHash({ a: "x|y", b: "z" }, ["a", "b"]);
    const d2 = computeRowHash({ a: "x", b: "y|z" }, ["a", "b"]);
    assert.notEqual(d1, d2);
  });

  test("attachRowHashes adds hashes without mutating inputs and rejects collisions", () => {
    const attached = attachRowHashes(rows, { hashFields });
    assert.equal(attached[0].row_hash.length, 8);
    assert.equal(rows[0].row_hash, undefined);

    assert.throws(
      () => attachRowHashes([rows[0], { ...rows[0] }], { hashFields }),
      /Hash collision/
    );
    assert.throws(
      () => attachRowHashes(rows, { hashFields: ["row_hash"], hashField: "row_hash" }),
      /cannot be included/
    );
  });

  test("verifyRowHashes passes valid keyless extraction (case-insensitive hash)", () => {
    const tagged = attachRowHashes(rows, { hashFields });
    const extracted = [
      { row_hash: ` ${tagged[0].row_hash.toUpperCase()} `, amount: "4901.53", conf: "CNF-111111" },
      { row_hash: tagged[1].row_hash, amount: "4922.10", conf: "CNF-222222" },
    ];
    const res = verifyRowHashes(extracted, rows, {
      hashFields,
      checkFields,
      targetRows: [rows[0], rows[1]],
    });
    assert.equal(res.ok, true);
    assert.equal(res.verdict, "PASS");
    assert.equal(res.hashesPassed, 2);
    assert.equal(res.passed, 4);
    assert.equal(res.checked, 4);
    assert.equal(res.issues.length, 0);
  });

  test("verifyRowHashes catches missing, unknown, duplicate, empty, and decoy hashes", () => {
    const tagged = attachRowHashes(rows, { hashFields });

    const empty = verifyRowHashes([], rows, { hashFields, checkFields });
    assert.equal(empty.ok, false);
    assert.equal(empty.verdict, "FAIL");
    assert.ok(empty.issues.some((i) => i.verdict === "EMPTY_OUTPUT"));

    const missing = verifyRowHashes(
      [{ amount: "4901.53", conf: "CNF-111111" }],
      rows,
      { hashFields, checkFields, targetRows: [rows[0]] }
    );
    assert.equal(missing.ok, false);
    assert.ok(missing.issues.some((i) => i.verdict === "MISSING_HASH"));
    assert.ok(missing.issues.some((i) => i.verdict === "MISSING_ROW"));

    const unknown = verifyRowHashes(
      [{ row_hash: "deadbeef", amount: "4901.53", conf: "CNF-111111" }],
      rows,
      { hashFields, checkFields, targetRows: [rows[0]] }
    );
    assert.equal(unknown.ok, false);
    assert.ok(unknown.issues.some((i) => i.verdict === "UNKNOWN_HASH"));

    const dup = verifyRowHashes(
      [
        { row_hash: tagged[0].row_hash, amount: "4901.53", conf: "CNF-111111" },
        { row_hash: tagged[0].row_hash, amount: "4901.53", conf: "CNF-111111" },
      ],
      rows,
      { hashFields, checkFields, targetRows: [rows[0], rows[1]] }
    );
    assert.equal(dup.ok, false);
    assert.equal(dup.checked, 4);
    assert.ok(dup.issues.some((i) => i.verdict === "DUPLICATE_HASH"));
    assert.ok(dup.issues.some((i) => i.verdict === "MISSING_ROW"));

    const decoySwap = verifyRowHashes(
      [{ row_hash: tagged[2].row_hash, amount: "4988.45", conf: "CNF-333333" }],
      rows,
      { hashFields, checkFields, targetRows: [rows[0]] }
    );
    assert.equal(decoySwap.ok, false);
    assert.ok(decoySwap.issues.some((i) => i.verdict === "WRONG_TARGET_HASH"));
    assert.ok(decoySwap.issues.some((i) => i.verdict === "MISSING_ROW"));
  });

  test("verifyRowHashes catches source collisions and swapped fields with actualOwner", () => {
    const collidingSources = [
      { city: "Hyderabad", amount: "4900.00", conf: "CNF-111111" },
      { city: "Hyderabad", amount: "4900.00", conf: "CNF-222222" },
    ];
    const colRes = verifyRowHashes([], collidingSources, {
      hashFields: ["city", "amount"],
      checkFields: ["conf"],
    });
    assert.equal(colRes.ok, false);
    assert.equal(colRes.verdict, "FAIL");
    assert.ok(colRes.issues.some((i) => i.verdict === "HASH_COLLISION"));

    const tagged = attachRowHashes(rows, { hashFields });
    const fieldSwap = verifyRowHashes(
      [{ row_hash: tagged[0].row_hash, amount: "4901.53", conf: "CNF-222222" }],
      rows,
      { hashFields, checkFields, targetRows: [rows[0]] }
    );
    assert.equal(fieldSwap.ok, false);
    assert.equal(fieldSwap.verdict, "FAIL");
    assert.equal(fieldSwap.passed, 1);
    assert.equal(fieldSwap.issues[0].field, "conf");
    assert.deepEqual(fieldSwap.issues[0].actualOwner, [tagged[1].row_hash]);
  });
});

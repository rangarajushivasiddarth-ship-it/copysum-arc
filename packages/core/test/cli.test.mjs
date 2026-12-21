import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(dir, "..", "bin", "copysum.mjs");
const RECEIPTS = path.resolve(dir, "..", "..", "..", "receipts");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copysum-cli-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
const save = (name, data) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, JSON.stringify(data), "utf8");
  return f;
};
const rows = [
  { ref: "REF_MUKTCK", conf: "CNF-660668" },
  { ref: "REF_JUNYBH", conf: "CNF-906181" },
];

describe("copysum CLI", () => {
  it("seals, unseals, and fails closed on bad checksum", () => {
    const raw = save("r.json", rows);
    const v = path.join(tmp, "v.json");
    const s = path.join(tmp, "s.json");
    const out = path.join(tmp, "o.json");
    assert.equal(run(["seal", "--in", raw, "--vault", v, "--fields", "conf", "--out", s]).status, 0);
    assert.equal(run(["unseal", "--in", s, "--vault", v, "--fields", "conf", "--out", out]).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), rows);
    const bad = save("b.json", [{ ref: "REF_MUKTCK", conf: "[[ARC_002_5]]" }]);
    const no = path.join(tmp, "no.json");
    const r = run(["unseal", "--in", bad, "--vault", v, "--fields", "conf", "--out", no]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(no), false);
    assert.equal(JSON.parse(r.stderr).errors[0].reason, "CHECKSUM_MISMATCH");
  });

  it("verifies clean vs hijack, scoreboard JSON, and unknown command", () => {
    const ctx = save("ctx.json", rows);
    const tgt = save("tgt.json", [rows[0]]);
    const bad = save("hijack.json", [{ ref: "REF_MUKTCK", conf: "CNF-906181" }]);
    assert.equal(run(["verify", "--actual", ctx, "--expected", ctx, "--key", "ref"]).status, 0);
    const h = run(["verify", "--actual", bad, "--expected", tgt, "--context", ctx, "--key", "ref"]);
    assert.equal(h.status, 1);
    assert.equal(JSON.parse(h.stdout).issues[0].verdict, "WRONG_NEIGHBOR");
    assert.deepEqual(JSON.parse(h.stdout).issues[0].actualOwner, ["REF_JUNYBH"]);
    const sb = run(["scoreboard", "--dir", RECEIPTS, "--json"]);
    assert.equal(sb.status, 0);
    assert.equal(JSON.parse(sb.stdout).length, 11);
    assert.equal(run(["nope"]).status, 2);
  });
});

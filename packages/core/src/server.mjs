import http from "node:http";
import { verifyBatch } from "./verify.mjs";
import { attachRowHashes, verifyRowHashes } from "./row-hash.mjs";
import { createVault } from "./vault.mjs";

const MAX_BODY_BYTES = 5 * 1024 * 1024;

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload) + "\n");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (tooLarge) {
        const err = new Error("Request body exceeds 5 MB limit");
        err.status = 413;
        return reject(err);
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.status = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error("Invalid JSON body");
        err.status = 400;
        reject(err);
      }
    });

    req.on("error", reject);
  });
}

function makeVaultFromBody(body) {
  const opts = {};
  if (body.prefix !== undefined) opts.prefix = body.prefix;
  if (body.vault !== undefined) opts.state = body.vault;
  return createVault(opts);
}

function sealRows(vault, rows, fields) {
  const sealSet = new Set(fields);
  return rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const copy = { ...row };
    for (const field of sealSet) {
      const val = copy[field];
      if (val === undefined || val === null || String(val) === "") continue;
      copy[field] = vault.seal(val);
    }
    return copy;
  });
}

export function createCopysumServer() {
  return http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, service: "copysum-arc", version: "2.1.0" });
    }

    const routes = new Set([
      "/seal",
      "/unseal",
      "/verify",
      "/guard/inspect",
      "/hash/attach",
      "/hash/verify",
    ]);
    if (!routes.has(pathname)) {
      return sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
    }
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, error: `Method not allowed: ${req.method}` });
    }

    try {
      const body = await readJson(req);

      if (pathname === "/seal") {
        const vault = makeVaultFromBody(body);
        if (Array.isArray(body.rows) && Array.isArray(body.fields)) {
          return sendJson(res, 200, {
            ok: true,
            rows: sealRows(vault, body.rows, body.fields),
            vault: vault.toJSON(),
            stats: vault.stats(),
          });
        }
        if (typeof body.text === "string" && Array.isArray(body.values)) {
          return sendJson(res, 200, {
            ok: true,
            text: vault.sealText(body.text, body.values),
            vault: vault.toJSON(),
            stats: vault.stats(),
          });
        }
        return sendJson(res, 400, { ok: false, error: "Provide { rows, fields } or { text, values }" });
      }

      if (pathname === "/unseal") {
        if (!body.vault || typeof body.vault !== "object") {
          return sendJson(res, 400, { ok: false, error: "vault object is required" });
        }
        const vault = createVault({ state: body.vault });
        if (Array.isArray(body.rows)) {
          const out = vault.unsealBatch(body.rows, body.fields);
          return sendJson(res, out.ok ? 200 : 422, out.ok ? { ok: true, rows: out.rows } : { ok: false, errors: out.errors });
        }
        if (typeof body.text === "string") {
          const out = vault.unsealText(body.text);
          return sendJson(res, out.ok ? 200 : 422, out.ok ? { ok: true, text: out.text } : { ok: false, errors: out.errors });
        }
        return sendJson(res, 400, { ok: false, error: "Provide { rows, vault } or { text, vault }" });
      }

      if (pathname === "/verify") {
        const report = verifyBatch(body.actual, body.expected, {
          keyField: body.keyField,
          fields: body.fields,
          allowNumericNorm: body.allowNumericNorm,
          contextRows: body.contextRows,
        });
        return sendJson(res, 200, report);
      }

      if (pathname === "/guard/inspect") {
        if (!body.vault || typeof body.vault !== "object") {
          return sendJson(res, 400, { ok: false, error: "vault object is required" });
        }
        if (!Array.isArray(body.modelRows) || !Array.isArray(body.targetRows)) {
          return sendJson(res, 400, { ok: false, error: "modelRows and targetRows arrays are required" });
        }
        const vault = createVault({ state: body.vault });
        const unsealFields = Array.isArray(body.sealFields) && body.sealFields.length > 0 ? body.sealFields : body.fields;
        const unsealed = vault.unsealBatch(body.modelRows, unsealFields);
        if (!unsealed.ok) {
          return sendJson(res, 422, {
            ok: false,
            verdict: "FAIL",
            vaultErrors: unsealed.errors,
            unsealedRows: [],
            report: null,
          });
        }
        const report = verifyBatch(unsealed.rows, body.targetRows, {
          keyField: body.keyField,
          fields: body.fields,
          allowNumericNorm: body.allowNumericNorm,
          contextRows: body.contextRows ?? body.targetRows,
        });
        return sendJson(res, report.ok ? 200 : 422, {
          ok: report.ok,
          verdict: report.verdict,
          vaultErrors: [],
          unsealedRows: unsealed.rows,
          report,
        });
      }

      if (pathname === "/hash/attach") {
        const hashField = body.hashField ?? "row_hash";
        const length = body.length ?? 8;
        try {
          const rows = attachRowHashes(body.rows, {
            hashFields: body.hashFields,
            hashField,
            length,
          });
          return sendJson(res, 200, { ok: true, rows, hashField, length });
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("Hash collision")) {
            return sendJson(res, 422, { ok: false, error: err.message });
          }
          throw err;
        }
      }

      if (pathname === "/hash/verify") {
        const report = verifyRowHashes(body.extractedRows, body.sourceRows, {
          hashFields: body.hashFields,
          checkFields: body.checkFields,
          targetRows: body.targetRows,
          hashField: body.hashField,
          length: body.length,
          allowNumericNorm: body.allowNumericNorm,
        });
        return sendJson(res, report.ok ? 200 : 422, report);
      }
    } catch (err) {
      const status =
        err.status || (err instanceof TypeError || err instanceof RangeError ? 400 : 500);
      return sendJson(res, status, { ok: false, error: err.message });
    }
  });
}

export function startServer({ host = "127.0.0.1", port = 4318 } = {}) {
  const server = createCopysumServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      resolve({ server, url: `http://${host}:${addr.port}` });
    });
  });
}

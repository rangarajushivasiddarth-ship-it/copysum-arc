// 31 unambiguous chars (no B, I, L, O, S) for mod-31 checksum math
const CHECK_CHARS = "0123456789ACDEFGHJKMNPQRTUVWXYZ";

function computeCheckChar(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    sum = (sum * 13 + body.charCodeAt(i)) % 31;
  }
  return CHECK_CHARS[sum];
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createVault(options = {}) {
  const prefix = options.prefix ?? "ARC";
  if (typeof prefix !== "string" || !/^[A-Z][A-Z0-9]{0,11}$/.test(prefix)) {
    throw new TypeError("options.prefix must be 1-12 uppercase alphanumeric chars starting with A-Z");
  }

  const valueToToken = new Map();
  const tokenToValue = new Map();
  let counter = 0;

  const exactTokenRe = new RegExp(`^\\[\\[${prefix}_(\\d{3,})_([0-9A-Z])\\]\\]$`);
  const scanTokenRe = new RegExp(`\\[\\[${prefix}_[^\\]]+\\]\\]`, "g");

  if (options.state !== undefined) {
    const s = options.state;
    if (!s || typeof s !== "object" || !Array.isArray(s.entries)) {
      throw new TypeError("options.state must be an object with an entries array");
    }
    if (s.prefix !== undefined && s.prefix !== prefix) {
      throw new TypeError(`options.state.prefix "${s.prefix}" does not match "${prefix}"`);
    }
    for (const pair of s.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new TypeError("Each state entry must be a [token, value] pair");
      }
      const token = String(pair[0]);
      const value = String(pair[1]);
      if (value === "") {
        throw new TypeError("Vault state values must be non-empty");
      }
      const match = token.match(exactTokenRe);
      if (!match) {
        throw new Error(`Invalid alias token in vault state: ${token}`);
      }
      const [, numStr, check] = match;
      const expectedCheck = computeCheckChar(`${prefix}_${numStr}`);
      if (check !== expectedCheck) {
        throw new Error(`Checksum mismatch in vault state for ${token}`);
      }
      if (tokenToValue.has(token) || valueToToken.has(value)) {
        throw new Error(`Duplicate entry in vault state for ${token}`);
      }
      tokenToValue.set(token, value);
      valueToToken.set(value, token);
      const n = Number(numStr);
      if (n > counter) counter = n;
    }
    if (Number.isInteger(s.counter) && s.counter > counter) {
      counter = s.counter;
    }
  }

  function seal(raw) {
    if (raw === undefined || raw === null || String(raw) === "") {
      throw new TypeError("value to seal must be non-empty");
    }
    const value = String(raw);
    if (valueToToken.has(value)) return valueToToken.get(value);

    counter += 1;
    const numStr = String(counter).padStart(3, "0");
    const body = `${prefix}_${numStr}`;
    const token = `[[${body}_${computeCheckChar(body)}]]`;

    valueToToken.set(value, token);
    tokenToValue.set(token, value);
    return token;
  }

  function sealText(text, values = []) {
    const source = String(text);
    const unique = [...new Set(values.filter((v) => v !== undefined && v !== null && String(v) !== "").map(String))];
    if (unique.length === 0) return source;

    // Match longest values first so short prefixes never break longer IDs
    unique.sort((a, b) => b.length - a.length);
    for (const val of unique) seal(val);

    const pattern = new RegExp(unique.map(escapeRegExp).join("|"), "g");
    return source.replace(pattern, (match) => valueToToken.get(match));
  }

  function unseal(tokenRaw) {
    const token = String(tokenRaw ?? "").trim();
    const match = token.match(exactTokenRe);
    if (!match) {
      return { ok: false, reason: "MALFORMED_ALIAS", token };
    }
    const [, numStr, check] = match;
    const expectedCheck = computeCheckChar(`${prefix}_${numStr}`);
    if (check !== expectedCheck) {
      return { ok: false, reason: "CHECKSUM_MISMATCH", token, expectedCheck };
    }
    if (!tokenToValue.has(token)) {
      return { ok: false, reason: "UNKNOWN_ALIAS", token };
    }
    return { ok: true, token, value: tokenToValue.get(token) };
  }

  function unsealText(text) {
    const errors = [];
    const output = String(text ?? "").replace(scanTokenRe, (token) => {
      const res = unseal(token);
      if (res.ok) return res.value;
      errors.push(res);
      return token;
    });
    return { ok: errors.length === 0, text: output, errors };
  }

  function unsealBatch(rows, fields) {
    if (!Array.isArray(rows)) {
      throw new TypeError("rows must be an array");
    }
    const errors = [];
    const unsealedRows = rows.map((row, rowIndex) => {
      if (!row || typeof row !== "object") return row;
      const copy = { ...row };
      const keys = Array.isArray(fields) && fields.length > 0 ? fields : Object.keys(copy);
      for (const field of keys) {
        if (typeof copy[field] !== "string") continue;
        const res = unsealText(copy[field]);
        copy[field] = res.text;
        for (const err of res.errors) {
          errors.push({ rowIndex, field, ...err });
        }
      }
      return copy;
    });
    return { ok: errors.length === 0, rows: unsealedRows, errors };
  }

  function stats() {
    return { size: tokenToValue.size, prefix };
  }

  function toJSON() {
    return {
      version: 1,
      prefix,
      counter,
      entries: [...tokenToValue.entries()],
    };
  }

  return { seal, sealText, unseal, unsealText, unsealBatch, toJSON, stats };
}

"use strict";
// crypto subset used by main.js / oneclick-auth.js: createHash, createHmac, randomUUID.
const {call} = require("./native");
const toBuffer = (data, encoding) => Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), encoding === "utf-8" ? "utf8" : (encoding || "utf8"));
const ALGORITHMS = {md5: "MD5", sha1: "SHA-1", sha256: "SHA-256"};

function digester(compute) {
  const parts = [];
  const self = {
    update(data, encoding) { parts.push(toBuffer(data, encoding)); return self; },
    digest(encoding) {
      const out = Buffer.from(compute(Buffer.concat(parts).toString("base64")), "base64");
      return encoding ? out.toString(encoding) : out;
    }
  };
  return self;
}

function algorithm(name) {
  const value = ALGORITHMS[String(name).toLowerCase()];
  if (!value) throw new Error(`Unsupported hash: ${name}`);
  return value;
}

module.exports = {
  createHash: name => { const alg = algorithm(name); return digester(data => call("hash", alg, data)); },
  createHmac: (name, key) => {
    const alg = algorithm(name), keyB64 = toBuffer(key).toString("base64");
    return digester(data => call("hmac", alg, keyB64, data));
  },
  randomUUID: () => globalThis.crypto.randomUUID()
};

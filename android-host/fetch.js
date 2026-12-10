"use strict";
// Cross-origin requests go through native code (no CORS, host allowlist enforced on the Kotlin side).
// Same-origin requests (bundled files) use the WebView's own fetch.
const {callAsync} = require("./native");
const originalFetch = globalThis.fetch.bind(globalThis);

function bodyToBase64(body) {
  if (body == null) return null;
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8").toString("base64");
  if (typeof body === "string") return Buffer.from(body, "utf8").toString("base64");
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return Buffer.from(body).toString("base64");
  return Buffer.from(String(body), "utf8").toString("base64");
}

function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function" && !Array.isArray(headers)) headers.forEach((v, k) => { out[k] = String(v); });
  else for (const [k, v] of Array.isArray(headers) ? headers : Object.entries(headers)) out[k] = String(v);
  return out;
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

globalThis.fetch = async function nativeFetch(input, init = {}) {
  const url = String(input?.url || input);
  if (url.startsWith(location.origin + "/")) return originalFetch(input, init);
  const signal = init.signal;
  if (signal?.aborted) throw abortError(signal);
  const headers = headersToObject(init.headers);
  if (init.body instanceof URLSearchParams && !Object.keys(headers).some(k => k.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
  }
  const request = callAsync("http", {url, method: init.method || "GET", headers, body: bodyToBase64(init.body), redirect: init.redirect || "follow"});
  const result = await (signal ? Promise.race([request, new Promise((_, reject) => signal.addEventListener("abort", () => reject(abortError(signal)), {once: true}))]) : request);
  const bytes = Buffer.from(result.body || "", "base64");
  const lower = Object.fromEntries(Object.entries(result.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    url,
    headers: {get: name => lower[String(name).toLowerCase()] ?? null},
    text: async () => bytes.toString("utf8"),
    json: async () => JSON.parse(bytes.toString("utf8")),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)
  };
};

"use strict";
// Bridge to the Kotlin side (android/app/.../NativeBridge.kt).
// Sync calls return JSON {ok, value} or {ok:false, code, error}; async calls resolve via window.__gf2Native.resolve.
const N = globalThis.GF2Native;
if (!N) throw new Error("GF2Native bridge missing");
// Keep a private reference and drop the global name so other page scripts do not find the bridge by accident.
try { delete globalThis.GF2Native; } catch (_) {}

function nativeError(result) {
  const error = result.code === "ETIMEDOUT"
    ? new DOMException(result.error || "The operation timed out.", "TimeoutError")
    : new Error(result.error || result.code || "Native error");
  if (!(error instanceof DOMException)) error.code = result.code || "EIO";
  return error;
}

function call(method, ...args) {
  const result = JSON.parse(N[method](...args.map(value => value === undefined ? null : value)));
  if (!result.ok) throw nativeError(result);
  return result.value;
}

let nextId = 1;
const pending = new Map();
Object.defineProperty(globalThis, "__gf2Native", {
  configurable: false, enumerable: false, writable: false,
  value: Object.freeze({
    resolve(id, json) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      const result = JSON.parse(json);
      if (result.ok) entry.resolve(result.value); else entry.reject(nativeError(result));
    }
  })
});

// signal: optional AbortSignal; aborting cancels the native work (e.g. closes the HTTP connection).
function callAsync(method, payload, signal) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const abortError = () => signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
    if (signal?.aborted) { reject(abortError()); return; }
    pending.set(id, {resolve, reject});
    signal?.addEventListener("abort", () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      try { N.cancelAsync(id); } catch (_) {}
      reject(abortError());
    }, {once: true});
    N.callAsync(id, method, JSON.stringify(payload || {}));
  });
}

module.exports = {call, callAsync};

"use strict";
// Bridge to the Kotlin side (android/app/.../NativeBridge.kt).
// Sync calls return JSON {ok, value} or {ok:false, code, error}; async calls resolve via window.__gf2Native.resolve.
const N = globalThis.GF2Native;
if (!N) throw new Error("GF2Native bridge missing");

function nativeError(result) {
  const error = new Error(result.error || result.code || "Native error");
  error.code = result.code || "EIO";
  return error;
}

function call(method, ...args) {
  const result = JSON.parse(N[method](...args.map(value => value === undefined ? null : value)));
  if (!result.ok) throw nativeError(result);
  return result.value;
}

let nextId = 1;
const pending = new Map();
globalThis.__gf2Native = {
  resolve(id, json) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    const result = JSON.parse(json);
    if (result.ok) entry.resolve(result.value); else entry.reject(nativeError(result));
  }
};

function callAsync(method, payload) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, {resolve, reject});
    N.callAsync(id, method, JSON.stringify(payload || {}));
  });
}

module.exports = {call, callAsync};

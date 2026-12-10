"use strict";
// Minimal synchronous fs for main.js on Android. Virtual paths:
//   /data/...  app-private storage (userData)     /app/...  bundled read-only assets
//   saf:<id>   a document the user picked in the system file dialog
const {call} = require("./native");

function errorWithCode(code, message) { const e = new Error(message || code); e.code = code; return e; }
const toBuffer = data => Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), "utf8");
const encodingOf = options => typeof options === "string" ? options : options?.encoding;

function existsSync(path) { try { return call("fsExists", String(path)); } catch (_) { return false; } }

function readFileSync(target, options) {
  const buffer = Buffer.from(call("fsRead", String(target)), "base64");
  const encoding = encodingOf(options);
  return encoding ? buffer.toString(encoding === "utf-8" ? "utf8" : encoding) : buffer;
}

function writeFileSync(target, data) {
  if (target && target.__fd) { target.chunks.push(toBuffer(data)); return; }
  call("fsWrite", String(target), toBuffer(data).toString("base64"));
}

function openSync(path, flags) {
  if (flags === "wx" && existsSync(path)) throw errorWithCode("EEXIST", `EEXIST: ${path}`);
  return {__fd: true, path: String(path), chunks: []};
}
function fsyncSync() {}
function closeSync(fd) { if (fd && fd.__fd && !fd.closed) { fd.closed = true; call("fsWrite", fd.path, Buffer.concat(fd.chunks).toString("base64")); } }

const renameSync = (from, to) => call("fsRename", String(from), String(to));
const unlinkSync = path => call("fsRm", String(path), false, false);
const rmSync = (path, options = {}) => call("fsRm", String(path), !!options.recursive, !!options.force);
const mkdirSync = (path, options = {}) => call("fsMkdir", String(path), !!options.recursive);
const readdirSync = path => call("fsList", String(path));

function statSync(path, options = {}) {
  let s;
  try { s = call("fsStat", String(path)); }
  catch (error) { if (options.throwIfNoEntry === false && error.code === "ENOENT") return undefined; throw error; }
  return {isFile: () => s.file, isDirectory: () => s.dir, size: s.size, mtimeMs: s.mtime};
}

const promises = {
  stat: async path => statSync(path),
  open: async path => { throw errorWithCode("ENOENT", `ENOENT: ${path}`); }
};

module.exports = {existsSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync, renameSync, unlinkSync, rmSync, mkdirSync, readdirSync, statSync, promises};

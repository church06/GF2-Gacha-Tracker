// Builds the web part of the Android app into android/app/src/main/assets:
//  - copies the desktop UI (src/, assets/, data tables)
//  - bundles main.js + preload.js with native shims into android-host.js
//  - loads android-host.js first in index.html
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const out = path.join(root, "android", "app", "src", "main", "assets");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// Same file list as the desktop build (package.json build.files), minus the desktop-only bits.
const skip = new Set(["main.js", "preload.js", "package.json", "src/login-preload.js"]);
const copy = rel => {
  if (skip.has(rel)) return;
  const from = path.join(root, rel);
  if (!fs.existsSync(from)) return;
  const stat = fs.statSync(from);
  if (stat.isDirectory()) { for (const name of fs.readdirSync(from)) copy(path.posix.join(rel, name)); return; }
  fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true });
  fs.copyFileSync(from, path.join(out, rel));
};
for (const entry of pkg.build.files) copy(entry.replace(/\/\*\*\/\*$/, ""));

await build({
  entryPoints: [path.join(here, "entry.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outfile: path.join(out, "android-host.js"),
  alias: {
    electron: path.join(here, "shim-electron.js"),
    fs: path.join(here, "shim-fs.js"),
    crypto: path.join(here, "shim-crypto.js"),
    url: path.join(here, "shim-url.js"),
    path: "path-browserify"
  },
  inject: [path.join(here, "buffer-global.js")],
  define: { __dirname: JSON.stringify("/app"), "process.platform": JSON.stringify("android") },
  legalComments: "none",
  logLevel: "warning"
});

const indexPath = path.join(out, "src", "index.html");
const html = fs.readFileSync(indexPath, "utf8");
const marker = "<script src=\"overview-stats.js\"></script>";
if (!html.includes(marker)) throw new Error("index.html layout changed; update android-host/build.mjs");
fs.writeFileSync(indexPath, html.replace(marker, `<script src="../android-host.js"></script>\n  ${marker}`));

console.log(`Android web assets written to ${path.relative(root, out)}`);

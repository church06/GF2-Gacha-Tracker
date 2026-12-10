"use strict";
// Virtual paths (/app/..., /data/...) are served by WebViewAssetLoader on the app origin.
const ORIGIN = "https://appassets.androidplatform.net";
function pathToFileURL(path) {
  const clean = String(path).replace(/\\/g, "/");
  return new URL(ORIGIN + clean.split("/").map(part => encodeURIComponent(part)).join("/"));
}
module.exports = {pathToFileURL, URL, URLSearchParams};

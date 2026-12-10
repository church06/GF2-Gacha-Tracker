"use strict";
// Android host: runs the desktop main/preload code inside the app WebView, backed by native shims.
require("./fetch");
const {callAsync} = require("./native");

// Official login is handled by a native activity that loads the same HaoPlay page; it returns the raw account JSON.
Object.defineProperty(globalThis, "gf2NativeLogin", {value: region => callAsync("login", {region}), enumerable: false, writable: false, configurable: false});

require("../preload.js");
require("../main.js");

// The game log import is a desktop-only feature.
document.addEventListener("DOMContentLoaded", () => {
  const row = document.getElementById("importGameLogBtn")?.closest(".oneclick-row");
  if (row) row.classList.add("hidden");
});

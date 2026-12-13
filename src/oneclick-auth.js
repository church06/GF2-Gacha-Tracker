"use strict";
// GF2 one-click additions: HaoPlay JP email + OTP login, and an encrypted token vault.
// Tokens are never written to disk in plaintext: they live in memory and, only if the
// user opts in, in a file encrypted with Electron safeStorage (Windows DPAPI).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const API = "https://p4.17996api.net";
// HaoPlay 各區服：同一套 HaoPlay 帳號登入，換票時依區服使用不同的 zoneinfo 主機。
// 只有日服經過實測；其餘依公開工具的網域推測（gacha 網域多源一致，換票路徑未經實測）。
const REGIONS = {
  jp:   { label: "日服",              zoneinfo: "https://gf2-zoneinfo-jp.haoplay.com",   gacha: "https://gf2-gacha-record-jp.haoplay.com/list",   verified: true },
  kr:   { label: "韓服",              zoneinfo: "https://gf2-zoneinfo-kr.haoplay.com",   gacha: "https://gf2-gacha-record-kr.haoplay.com/list",   verified: false },
  asia: { label: "台港澳服",          zoneinfo: "https://gf2-zoneinfo-asia.haoplay.com", gacha: "https://gf2-gacha-record-asia.haoplay.com/list", verified: false },
  intl: { label: "國際服（HaoPlay）", zoneinfo: "https://gf2-zoneinfo-intl.haoplay.com", gacha: "https://gf2-gacha-record-intl.haoplay.com/list", verified: false }
};
function regionOf(key) {
  if (!Object.prototype.hasOwnProperty.call(REGIONS, key)) throw new Error("不支援的伺服器");
  return REGIONS[key];
}
const JP_GACHA_URL = REGIONS.jp.gacha;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0";
const TOP = "https://platform.17996cdn.net/assets/html/pages/pn_unity_sdk_bridge.html";
const md5 = s => crypto.createHash("md5").update(s, "utf8").digest("hex");
const SIG_KEY = md5(md5("") + "");

// Only official gacha-record endpoints may ever receive a token.
const OFFICIAL_GACHA_HOSTS = new Set([
  "gf2-gacha-record-jp.haoplay.com", "gf2-gacha-record-kr.haoplay.com", "gf2-gacha-record-asia.haoplay.com",
  "gf2-gacha-record-intl.haoplay.com", "gf2-gacha-record-us.sunborngame.com", "gf2-gacha-record.sunborngame.com"
]);
function isOfficialGachaUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && OFFICIAL_GACHA_HOSTS.has(u.hostname) && u.pathname === "/list" &&
      !u.username && !u.password && (u.port === "" || u.port === "443");
  } catch (_) { return false; }
}

// JS encodeURIComponent already matches the SDK's encoding.
function signedBody(pairs) {
  const parts = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  parts.push(`time=${Math.floor(Date.now() / 1000)}`, "sys=web", "tz=-540");
  const sig = crypto.createHmac("sha1", SIG_KEY).update(parts.join("&"), "utf8").digest("base64");
  parts.push(`sig=${encodeURIComponent(sig)}`);
  return parts.join("&");
}

async function postForm(endpoint, pairs) {
  const response = await fetch(`${API}/${endpoint}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" },
    body: signedBody(pairs)
  });
  if (!response.ok) throw new Error(`登入服務回應 HTTP ${response.status}`);
  return response.json();
}

function jwtPayload(jwt) {
  const part = String(jwt).split(".")[1] || "";
  return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
}

// Token format is "<base64url info>.<sig>", info.expires = unix seconds.
function tokenExpiresAt(token) {
  try {
    const info = String(token).split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    const exp = Number(JSON.parse(Buffer.from(info, "base64").toString("utf8")).expires);
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch (_) { return null; }
}

// Passport jwt (from email login or the official SDK login window) -> 7-day gacha token.
// The jwt itself is never stored; only the gacha token is returned.
async function exchangeJwt(jwt, regionKey = "jp") {
  const region = regionOf(regionKey);
  let uid;
  try { uid = jwtPayload(jwt).uid; } catch (_) { uid = null; }
  if (uid === null || uid === undefined || uid === "") throw new Error("登入憑證格式不正確");
  const response = await fetch(`${region.zoneinfo}/passport/xindong_login`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ os: 3, game_channel_id: 10001, uid: String(uid), game_name: "EXILIUM", jwt })
  });
  const hint = region.verified ? "" : "；此伺服器仍在測試，若持續失敗請改用「從遊戲日誌匯入」";
  if (!response.ok) throw new Error(`換取抽卡授權失敗（HTTP ${response.status}${hint}）`);
  const data = await response.json();
  if (data.code !== 0 || !data.data?.access_token) throw new Error(`換取抽卡授權失敗（代碼 ${Number(data.code)}${hint}）`);
  return { gachaUrl: region.gacha, accessToken: data.data.access_token };
}

// The SDK hands over an account object; find the passport jwt in it without assuming the field name.
// Only the known callback fields are checked, at most two levels deep (e.g. {jwt} or {profile:{token}}).
function findPassportJwt(account) {
  const KEYS = ["jwt", "token", "access_token"];
  const asJwt = value => {
    if (typeof value !== "string" || value.length > 8192 || value.split(".").length !== 3) return null;
    try { const p = jwtPayload(value); return p && p.uid !== undefined && p.uid !== null && p.uid !== "" ? value : null; } catch (_) { return null; }
  };
  if (!account || typeof account !== "object") return null;
  for (const key of KEYS) { const hit = asJwt(account[key]); if (hit) return hit; }
  for (const child of Object.values(account)) {
    if (!child || typeof child !== "object" || Array.isArray(child)) continue;
    for (const key of KEYS) { const hit = asJwt(child[key]); if (hit) return hit; }
  }
  return null;
}

const OFFICIAL_LOGIN_URL = "https://platform.17996cdn.net/assets/html/pages/pn_unity_sdk_bridge.html";
const LOGIN_APP_ID = 2088100;

class EmailLogin {
  constructor(deviceFile) { this.deviceFile = deviceFile; this.pending = null; }

  deviceGuid() {
    try { const g = JSON.parse(fs.readFileSync(this.deviceFile, "utf8")).guid; if (g) return g; } catch (_) {}
    const guid = crypto.randomUUID();
    fs.writeFileSync(this.deviceFile, JSON.stringify({ guid }));
    return guid;
  }

  common() {
    const guid = this.deviceGuid();
    return [["guid", guid], ["deviceid", guid], ["dev", UA], ["bundleid", "platform.17996cdn.net"],
      ["appid", "2088100"], ["l", "cn"], ["sdkver", "881"], ["top", TOP]];
  }

  async sendCode(email, accountId) {
    email = String(email || "").trim();
    if (this.lastSendAt && Date.now() - this.lastSendAt < 60 * 1000) throw new Error("發送太頻繁，請 60 秒後再試");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("請輸入正確的信箱");
    const init = await postForm("api/init", this.common());
    if (init.code !== 0 || !init.term) throw new Error(`初始化失敗（代碼 ${Number(init.code)}），可能是遊戲 SDK 已更新`);
    const send = await postForm("api/send", [...this.common(), ["term", init.term], ["provider", "email"], ["email", email], ["validate", "null"]]);
    this.lastSendAt = Date.now();
    if (String(send.ret) !== "0" && send.code !== 0) throw new Error(`發送驗證碼失敗（代碼 ${Number(send.code ?? send.ret)}），可能觸發了人機驗證，請稍後再試`);
    this.pending = { email, term: init.term, at: Date.now(), accountId };
  }

  async verify(code, accountId, regionKey = "jp") {
    regionOf(regionKey);
    code = String(code || "").trim();
    if (!this.pending) throw new Error("請先發送驗證碼");
    if (this.pending.accountId !== accountId) { this.pending = null; throw new Error("帳號已切換，請重新發送驗證碼"); }
    if (Date.now() - this.pending.at > 10 * 60 * 1000) { this.pending = null; throw new Error("驗證碼已逾時，請重新發送"); }
    if (!code) throw new Error("請輸入驗證碼");
    const { email, term } = this.pending;
    const login = await postForm("api/login", [...this.common(), ["term", term], ["code", code], ["openid", email], ["email", email], ["provider", "email"]]);
    if (login.code !== 0 || !login.jwt) throw new Error(`登入失敗（代碼 ${Number(login.code)}），請確認驗證碼`);
    this.pending = null;
    return exchangeJwt(login.jwt, regionKey);
  }
}

const DEFAULT_REMEMBER = true;
const MAX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;   // tokens without a readable expiry are kept at most 7 days

class TokenVault {
  constructor(file, safeStorage) {
    this.file = file; this.safeStorage = safeStorage;
    this.prefsFile = path.join(path.dirname(file), "login-prefs.json");   // non-secret: only the remember choice
    this.tokens = new Map();   // id -> {token, savedAt}
    this.rejectedEntries = new WeakSet(); // vault entries the record service rejected (memory only, never serialized)
    this.remember = DEFAULT_REMEMBER; this.loaded = false;
  }
  canEncrypt() { try { return this.safeStorage.isEncryptionAvailable(); } catch (_) { return false; } }
  stale(entry) {
    if (!entry?.token) return true;
    const exp = tokenExpiresAt(entry.token);
    return exp !== null ? exp < Date.now() + 5 * 60 * 1000 : Date.now() - (entry.savedAt || 0) > MAX_KEEP_MS;
  }
  load() {
    if (this.loaded) return;
    this.loaded = true;
    try { const prefs = JSON.parse(fs.readFileSync(this.prefsFile, "utf8")); if (typeof prefs.remember === "boolean") this.remember = prefs.remember; } catch (_) {}
    // leftovers of an interrupted write (encrypted, but still remove them)
    try {
      const dir = path.dirname(this.file), base = path.basename(this.file);
      for (const name of fs.readdirSync(dir)) if (name.startsWith(base + ".") && name.endsWith(".tmp")) fs.rmSync(path.join(dir, name), { force: true });
    } catch (_) {}
    if (!this.remember) { this.removeFile(); return; }
    if (!fs.existsSync(this.file) || !this.canEncrypt()) return;
    try {
      const data = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
      for (const [id, entry] of Object.entries(data.tokens || {})) {
        const e = typeof entry === "string" ? { token: entry, savedAt: Date.now() } : entry;
        if (!this.stale(e)) this.tokens.set(id, e);
      }
    } catch (_) { /* transient decrypt failure: keep the ciphertext untouched, just don't use it */ }
  }
  removeFile() { try { fs.rmSync(this.file, { force: true }); } catch (_) {} }
  persisted() { return this.remember && this.canEncrypt(); }
  persist() {
    this.load();
    for (const [id, e] of this.tokens) if (this.stale(e)) this.tokens.delete(id);
    if (this.persisted() && this.tokens.size) {
      const tmp = `${this.file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, this.safeStorage.encryptString(JSON.stringify({ tokens: Object.fromEntries(this.tokens) })), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
      } catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
    } else {
      this.removeFile();
    }
  }
  get(id) { this.load(); const e = this.tokens.get(id); if (e && this.stale(e)) { this.tokens.delete(id); return ""; } return e?.token || ""; }
  // Returns true when the vault changed.
  syncFromAccounts(accounts) {
    this.load();
    let changed = false;
    const ids = new Set();
    for (const account of accounts) {
      ids.add(account.id);
      const token = account.config?.accessToken || "";
      if (token && this.tokens.get(account.id)?.token !== token) { this.tokens.set(account.id, { token, savedAt: Date.now() }); changed = true; }
      if (!token && this.tokens.has(account.id)) { this.tokens.delete(account.id); changed = true; }
    }
    for (const id of [...this.tokens.keys()]) if (!ids.has(id)) { this.tokens.delete(id); changed = true; }
    if (changed) this.persist();
    return changed;
  }
  set(id, token) {
    this.load();
    const e = { token, savedAt: Date.now() };
    if (token && !this.stale(e) && this.tokens.get(id)?.token !== token) { this.tokens.set(id, e); this.persist(); }
  }
  setRemember(value) {
    this.load(); this.remember = !!value;
    fs.writeFileSync(this.prefsFile, JSON.stringify({ remember: this.remember }));
    this.persist();
  }
  clearAll() { this.load(); this.tokens.clear(); this.persist(); }
  // 伺服器已作廢的授權（紀錄服務回 token err）：只在記憶體裡標記，登入狀態顯示「已失效」；
  // 重新登入換到新 token 後標記自然不再適用。不刪除，避免影響既有的帳號核對流程。
  markRejected(id, token) { const e = this.tokens.get(id); if (e && e.token === token) this.rejectedEntries.add(e); }
  markAccepted(id, token) { const e = this.tokens.get(id); if (e && e.token === token) this.rejectedEntries.delete(e); }
  status(id) { const t = this.get(id); const e = t ? this.tokens.get(id) : null; const rejected = !!e && this.rejectedEntries.has(e); return { loggedIn: !!t && !rejected, rejected, expiresAt: t ? tokenExpiresAt(t) : null, remember: this.remember, persisted: this.persisted(), canEncrypt: this.canEncrypt() }; }
}

// Copy of the store with every accessToken blanked, for writing to disk.
function stripTokens(store) {
  return { ...store, accounts: store.accounts.map(a => ({ ...a, config: { ...(a.config || {}), accessToken: "" } })) };
}

// ---------- 從遊戲日誌匯入（國服 / Sunborn 海外服的遊戲會把抽卡網址與授權寫進 Player.log） ----------
// 只讀本機檔案，不登入、不會擠掉遊戲。回傳最新一筆「網址 + 授權」，不輸出任何內容到日誌。
function extractFromGameLog(text) {
  // 以「最後一個抽卡網址」為錨點，只在它附近找授權，避免拿到別的服務或別的帳號的 access_token。
  const urlPatterns = [/"k":"gacha_record_url","v":"([^"]{1,512})"/g, /"gacha_record_url":"([^"]{1,512})"/g];
  let anchor = null;
  for (const re of urlPatterns) {
    let m; re.lastIndex = 0;
    while ((m = re.exec(text))) if (!anchor || m.index > anchor.index) anchor = { index: m.index, url: m[1] };
  }
  if (!anchor) return null;
  const WINDOW = 256 * 1024;   // 錨點前後各 256 KB
  const from = Math.max(0, anchor.index - WINDOW), to = Math.min(text.length, anchor.index + WINDOW);
  const slice = text.slice(from, to);
  const tokenRe = /"access_token":"([^"]{16,4096})"/g;
  let best = null, m;
  while ((m = tokenRe.exec(slice))) {
    // 只接受遊戲授權的格式：<base64 JSON，含 expires>.<簽名>
    if (tokenExpiresAt(m[1]) === null) continue;
    const distance = Math.abs(from + m.index - anchor.index);
    if (!best || distance < best.distance) best = { token: m[1], distance };
  }
  if (!best) return null;
  const SLASH = String.fromCharCode(92) + "/";   // JSON 轉義的 \/
  return { gachaUrl: anchor.url.split(SLASH).join("/"), accessToken: best.token };
}

module.exports = { REGIONS, regionOf, extractFromGameLog, exchangeJwt, findPassportJwt, OFFICIAL_LOGIN_URL, LOGIN_APP_ID, EmailLogin, TokenVault, stripTokens, isOfficialGachaUrl, JP_GACHA_URL, tokenExpiresAt };

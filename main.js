const { app, BrowserWindow, ipcMain, dialog, Menu, shell, safeStorage, session } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const poolResolver = require("./src/pool-resolver");
const poolCatalog = require("./src/pool-catalog");
const {calendarFile, validateCatalogData} = require("./src/catalog-data-format");
const syncService = require("./src/sync-service");
const oneclick = require("./src/oneclick-auth");
let tokenVault;
let emailLogin;
let activeSync = null;
let pendingIdentityConfirmation = null;
let activeCatalogUpdate=false;
let calendarRefresh = null;
let launchUpdateCheck;


let dataDir;
let dataFile;
let configFile;
let accountsFile;
const bundledItemMapFile = path.join(__dirname, "itemMap.json");
const bundledSignatureMapFile = path.join(__dirname, "signatureMap.json");
const bundledCharacterArtMapFile = path.join(__dirname, "characterArtMap.json");
const bundledWeaponArtMapFile = path.join(__dirname, "weaponArtMap.json");
const bundledOutfitPoolMapFile = path.join(__dirname, "outfitPoolMap.json");
const bundledPoolMapFile = path.join(__dirname, "poolMap.generated.json");
let userItemMapFile;
let userSignatureMapFile;
let userCharacterArtMapFile;
let userWeaponArtMapFile;
let userOutfitPoolMapFile;
let userPoolMapFile;
let dataUpdateStateFile;
let legacyMirrorInitialized = false;
const dataUpdateManifestUrl =
  "https://raw.githubusercontent.com/shrsheng/GF2-Gacha-Tracker/refs/heads/main/data-update-manifest.json";

function initDataPaths() {
  dataDir = path.join(app.getPath("userData"), "data");
  dataFile = path.join(dataDir, "gacha.json");
  configFile = path.join(dataDir, "config.json");
  accountsFile = path.join(dataDir, "accounts.json");
  userItemMapFile = path.join(dataDir, "itemMap.json");
  userSignatureMapFile = path.join(dataDir, "signatureMap.json");
  userCharacterArtMapFile = path.join(dataDir, "characterArtMap.json");
  userWeaponArtMapFile = path.join(dataDir, "weaponArtMap.json");
  userOutfitPoolMapFile = path.join(dataDir, "outfitPoolMap.json");
  userPoolMapFile = path.join(dataDir, "poolMap.generated.json");
  dataUpdateStateFile = path.join(dataDir, "data-update-state.json");
  tokenVault = new oneclick.TokenVault(path.join(dataDir, "session.bin"), safeStorage);
  emailLogin = new oneclick.EmailLogin(path.join(dataDir, "device.json"));


}

function ensureDataFile() {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  recoverCatalogUpdate();

  if (!fs.existsSync(dataFile)) {
    writeJsonAtomic(dataFile, {version:1,records:[]});
  }

  if (!fs.existsSync(configFile)) {
    writeJsonAtomic(configFile, {gachaUrl:"",accessToken:""});
  }

  ensureAccountStore();

  // 新版以 accounts.json 保存多帳號；同時鏡像目前帳號到舊格式，
  // 讓使用者若暫時退回舊版，仍可讀取最近使用帳號的紀錄與設定。
  if (!legacyMirrorInitialized) {
    const store = readAccountStore();
    const account = Array.isArray(store.accounts)
      ? store.accounts.find(item => item.id === store.activeAccountId) || store.accounts[0]
      : null;
    try {writeLegacyCompatibilityFiles(account);} catch(error){console.warn("舊版相容檔更新失敗",error.code||"IO");}
    scrubPlaintextCopies();
    legacyMirrorInitialized = true;
  }
}

// 一鍵版：啟動時清掉備份、鏡像與中斷寫入留下的明文憑證（憑證先移入加密保管庫，抽卡紀錄不動）
function scrubPlaintextCopies() {
  const failures = [];
  for (const name of fs.readdirSync(dataDir)) {
    if (!/^(accounts|config|gacha)\.json(\..+)?$/.test(name) || name === "accounts.json") continue;
    const file = path.join(dataDir, name);
    try {
      if (name.endsWith(".tmp")) { fs.rmSync(file, {force: true}); continue; }
      const data = readJsonFile(file, null);
      if (!data || typeof data !== "object") continue;
      let changed = false;
      if (Array.isArray(data.accounts)) {
        for (const account of data.accounts) {
          const token = account?.config?.accessToken;
          if (!token) continue;
          if (typeof account.id === "string" && !tokenVault.get(account.id)) tokenVault.set(account.id, token);
          account.config.accessToken = ""; changed = true;
        }
      }
      if (typeof data.accessToken === "string" && data.accessToken) { data.accessToken = ""; changed = true; }
      if (changed) writeJsonAtomic(file, data);
    } catch (error) { failures.push(`${name}（${error.code || error.message}）`); }
  }
  if (failures.length) dialog.showMessageBox({type: "warning", title: "憑證清理未完成",
    message: "以下檔案可能仍含明文登入憑證，請關閉程式後手動刪除：", detail: failures.join(String.fromCharCode(10))}).catch(() => {});
}

function makeAccountKey(server, uid) {
  return `${String(server || "unknown").trim()}::${String(uid || "legacy").trim()}`;
}

function ensureAccountStore() {
  if (fs.existsSync(accountsFile)) return;
  if (fs.existsSync(accountsFile + ".bak")) {
    const restored = validateAccountStore(readJsonFile(accountsFile + ".bak", null));
    writeJsonAtomic(accountsFile, oneclick.stripTokens(restored));
    return;
  }
  const legacyData = readJsonFile(dataFile, { records: [] });
  const legacyConfig = readJsonFile(configFile, { gachaUrl: "", accessToken: "" });
  const account = {
    id: makeAccountKey("未設定", "legacy"),
    server: "未設定",
    uid: "legacy",
    name: "原有帳號",
    records: Array.isArray(legacyData.records) ? legacyData.records : [],
    externalAcquisitions: [],
    config: legacyConfig || { gachaUrl: "", accessToken: "" },
    createdAt: new Date().toISOString()
  };
  const initial={version:1,activeAccountId:account.id,accounts:[account]};
  tokenVault.syncFromAccounts(initial.accounts);
  writeJsonAtomic(accountsFile, oneclick.stripTokens(initial));
}

function writeFileAtomic(filePath, content) {
  const temporary = filePath + "." + crypto.randomUUID() + ".tmp";
  let handle;
  try {
    handle = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(handle,content);
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = undefined;
    fs.renameSync(temporary,filePath);
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function writeJsonAtomic(filePath,value) {
  writeFileAtomic(filePath,JSON.stringify(value,null,2));
}

function validateAccountStore(store) {
  if (!store || !Array.isArray(store.accounts) || !store.accounts.length ||
      store.accounts.some(account=>!account || typeof account.id!=="string" || !Array.isArray(account.records)) ||
      new Set(store.accounts.map(account=>account.id)).size!==store.accounts.length ||
      !store.accounts.some(account=>account.id===store.activeAccountId)) {
    throw new Error("帳號資料格式異常。請保留 accounts.json 與 accounts.json.bak 後進行恢復。");
  }
  return store;
}

function readAccountStore() {
  let store;
  try {store=validateAccountStore(readJsonFile(accountsFile,null));}
  catch (_) {throw new Error("無法讀取帳號資料。請保留 accounts.json 與 accounts.json.bak，避免覆蓋原始紀錄。");}
  // 舊版留下的明文憑證：移入加密保管庫後從檔案中抹除
  const plaintext=store.accounts.filter(account=>account.config?.accessToken);
  if (plaintext.length) {
    for (const account of plaintext) if (!tokenVault.get(account.id)) tokenVault.set(account.id,account.config.accessToken);
    writeJsonAtomic(accountsFile,oneclick.stripTokens(store));
  }
  for (const account of store.accounts) account.config={...(account.config||{gachaUrl:""}),accessToken:tokenVault.get(account.id)};
  return store;
}

function loadAccountStore() {
  ensureDataFile();
  const store = readAccountStore();
  store.accounts.forEach(account => {
    if (!Array.isArray(account.externalAcquisitions)) account.externalAcquisitions = [];
    if (!Number.isInteger(account.revision)) account.revision=0;
  });
  return store;
}

function saveAccountStore(store) {
  validateAccountStore(store);
  if (fs.existsSync(accountsFile)) {
    const previous=readAccountStore();
    writeJsonAtomic(accountsFile + ".bak",{...previous,accounts:previous.accounts.map(account=>({
      ...account,config:{gachaUrl:"",accessToken:""}
    }))});
  }
  tokenVault.syncFromAccounts(store.accounts);
  writeJsonAtomic(accountsFile,oneclick.stripTokens(store));
}

function writeLegacyCompatibilityFiles(account) {
  if (!account || !dataFile || !configFile) return;
  writeJsonAtomic(dataFile,{version:1,records:account.records});
  writeJsonAtomic(configFile,{gachaUrl:account.config?.gachaUrl||"",accessToken:""});
}

function saveAccountStoreAndMirror(store) {
  saveAccountStore(store);
  // The authoritative account store has committed. A legacy mirror failure
  // must not turn a successful commit into an ambiguous apparent failure.
  try {writeLegacyCompatibilityFiles(getActiveAccount(store));}
  catch(error){console.warn("舊版相容檔更新失敗",error.code||"IO");}
}

function assertNoSync() {
  if(activeSync) throw new Error("同步進行中，請等待或取消同步後再操作。");
  if(activeCatalogUpdate) throw new Error("資料表更新中，請稍後再操作。");
}

function requireExpectedAccount(store, expected) {
  const account=getActiveAccount(store);
  if(!account) throw new Error("尚未建立帳號");
  if(!expected || account.id!==expected.accountId || account.revision!==expected.revision) {
    throw new Error("帳號或資料已變更，請重新載入後再操作。");
  }
  return account;
}

function markAccountChanged(account) {
  account.revision=(account.revision||0)+1;
  delete account.syncState;
}

function syncEndpointKey(url) {
  return crypto.createHash("sha256").update(String(url||"")).digest("hex");
}

function validateRecordArray(records) {
  if (!Array.isArray(records) || records.some(record=>!record || typeof record!=="object" ||
    Array.isArray(record) || typeof record.time!=="string" || typeof record.source!=="string" || !record.source ||
    !Number.isFinite(Date.parse(record.time)) ||
    ["name","rarity","type"].some(key=>record[key]!=null && typeof record[key]!=="string") ||
    (record.summaryOnly && (!Number.isInteger(Number(record.pullCount)) || Number(record.pullCount)<=0)))) {
    throw new Error("抽卡紀錄格式錯誤，原有資料已保留。");
  }
}

function getActiveAccount(store = loadAccountStore()) {
  return store.accounts.find(account => account.id === store.activeAccountId) || store.accounts[0] || null;
}

const iconPath = path.join(__dirname, "assets", "icon.ico");


function createWindow() {
  const win = new BrowserWindow({
    width: 1000,
    height: 700,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.webContents.setWindowOpenHandler(() => ({action:"deny"}));
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.loadFile(path.join(__dirname, "src", "index.html"));
}

function compareCatalogVersions(left, right) {
  const parse = value => /^\d+(?:\.\d+)*$/.test(String(value || "")) ? String(value).split(".").map(Number) : null;
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0) ? 1 : -1;
  }
  return 0;
}

function preferManagedUserCatalog() {
  const installed=readJsonFile(dataUpdateStateFile,null);
  const bundled=readJsonFile(path.join(__dirname,"data-update-manifest.json"),null);
  return !!installed && (compareCatalogVersions(installed.version, bundled?.version) ?? -1) >= 0;
}

function loadItemMap() {
  const bundledMap = fs.existsSync(bundledItemMapFile)
    ? JSON.parse(fs.readFileSync(bundledItemMapFile, "utf-8"))
    : {};
  const userMap = userItemMapFile && fs.existsSync(userItemMapFile)
    ? JSON.parse(fs.readFileSync(userItemMapFile, "utf-8"))
    : {};

  // 使用者資料夾可能留有舊版 itemMap。保留線上更新內容，同時補入新版程式
  // 隨附但舊表缺少的物件，避免升級後仍顯示「未知道具」。
  return preferManagedUserCatalog()
    ? { ...bundledMap, ...userMap }
    : { ...userMap, ...bundledMap };
}

function readJsonFile(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function poolArchivePath(relativePath) {
  return path.join(__dirname, relativePath);
}

function mergeStoredPoolArchive(relativePath, incoming = null) {
  const bundled = readJsonFile(poolArchivePath(relativePath), {pools: []});
  const user = readJsonFile(path.join(dataDir, relativePath), {pools: []});
  return poolResolver.mergePools(bundled, user, incoming);
}

function savePoolArchive(relativePath, archive) {
  const destination = path.join(dataDir, relativePath);
  const content = JSON.stringify(archive, null, 2);
  if (fs.existsSync(destination) && fs.readFileSync(destination, "utf8") === content) return;
  writeFileAtomic(destination,content);
}

function mergeDataMap(bundledFile, userFile, nestedKeys = []) {
  const bundled = readJsonFile(bundledFile, {});
  const user = readJsonFile(userFile, {});
  const preferUser=preferManagedUserCatalog();
  const merged = preferUser?{...bundled,...user}:{...user,...bundled};
  nestedKeys.forEach(key => {
    const bundledGroup = bundled[key] || {};
    const userGroup = user[key] || {};
    merged[key] = preferUser?{...bundledGroup,...userGroup}:{...userGroup,...bundledGroup};
    Object.keys(merged[key]).forEach(entryKey => {
      const bundledEntry = bundledGroup[entryKey];
      const userEntry = userGroup[entryKey];
      if (bundledEntry && userEntry && typeof bundledEntry === "object" && typeof userEntry === "object" && !Array.isArray(bundledEntry) && !Array.isArray(userEntry)) {
        merged[key][entryKey] = preferUser?{...bundledEntry,...userEntry}:{...userEntry,...bundledEntry};
      }
    });
  });
  return merged;
}

function resolveDownloadedAsset(assetPath, preferUser) {
  if (typeof assetPath !== "string" || !assetPath.startsWith("../assets/")) return assetPath;
  const relativePath = assetPath.slice("../assets/".length);
  const downloadedPath = path.join(dataDir, "assets", relativePath);
  const bundledPath = path.join(__dirname, "assets", relativePath);
  if (!(preferUser || !fs.existsSync(bundledPath))) return assetPath;
  const image = fs.statSync(downloadedPath, {throwIfNoEntry: false});
  if (!image?.isFile()) return assetPath;
  const url = pathToFileURL(downloadedPath);
  url.searchParams.set("updated", String(image.mtimeMs));
  return url.href;
}

function resolveMapAssetPaths(value, preferUser = preferManagedUserCatalog()) {
  if (Array.isArray(value)) return value.map(child => resolveMapAssetPaths(child, preferUser));
  if (!value || typeof value !== "object") return resolveDownloadedAsset(value, preferUser);
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, resolveMapAssetPaths(child, preferUser)])
  );
}

function validateUpdatePath(relativePath) {
  const original = String(relativePath || "");
  const normalized = path.posix.normalize(original);
  if (!normalized || original.includes("\\") || original.includes(":") ||
      normalized.startsWith("../") || path.isAbsolute(normalized)) {
    throw new Error(`更新清單包含不安全路徑：${relativePath}`);
  }
  const mapFiles=new Set(["itemMap.json","signatureMap.json","characterArtMap.json","weaponArtMap.json",
    "outfitPoolMap.json","poolMap.generated.json","poolHistory.json",calendarFile]);
  if (!mapFiles.has(normalized) && !(normalized.startsWith("assets/") && /\.(png|webp|jpe?g)$/i.test(normalized))) {
    throw new Error(`不支援的更新檔案格式：${relativePath}`);
  }
  return normalized;
}

function readPoolCalendar() {
  const bundledVersion = readJsonFile(path.join(__dirname, "data-update-manifest.json"), null)?.version;
  const bundled = {version: bundledVersion, data: readJsonFile(path.join(__dirname, calendarFile), null)};
  const installed = readJsonFile(dataUpdateStateFile, null);
  const local = {version: installed?.calendarVersion, data: readJsonFile(path.join(dataDir, calendarFile), null)};
  const cached = readJsonFile(path.join(dataDir, "calendar-cache.json"), null);
  return [local, cached, bundled].filter(entry => entry?.version && poolCatalog.validateData(entry.data))
    .sort((a, b) => compareCatalogVersions(b.version, a.version) ?? 0)[0] || bundled;
}

async function refreshPoolCalendar() {
  const current = readPoolCalendar();
  const manifest = await downloadDataManifest();
  const file = manifest.calendar;
  if (file && file.path !== calendarFile) throw new Error("卡池時程路徑錯誤");
  if (!file || compareCatalogVersions(manifest.version, current.version) !== 1) return {changed: false};
  const url = new URL(file.url || calendarFile, manifest.baseUrl || new URL(".", dataUpdateManifestUrl));
  if (url.protocol !== "https:") throw new Error("時程更新網址必須使用 HTTPS");
  if (url.hostname !== "raw.githubusercontent.com") throw new Error("時程更新來源不是 GitHub，已拒絕");
  const response = await fetch(url.href, {cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000)});
  if (!response.ok) throw new Error(`下載卡池時程失敗（HTTP ${response.status}）`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > 2 * 1024 * 1024 || crypto.createHash("sha256").update(buffer).digest("hex") !== String(file.sha256 || "").toLowerCase()) {
    throw new Error("卡池時程校驗失敗");
  }
  const data = JSON.parse(buffer.toString("utf8"));
  validateCatalogData(calendarFile, data);
  if (compareCatalogVersions(manifest.version, readPoolCalendar().version) !== 1) return {changed: false};
  writeFileAtomic(path.join(dataDir, "calendar-cache.json"), JSON.stringify({version: manifest.version, data}));
  return {changed: true};
}

ipcMain.handle("load-pool-catalog", () => {
  ensureDataFile();
  return readPoolCalendar().data;
});

ipcMain.handle("refresh-pool-catalog", async () => {
  ensureDataFile();
  if (activeCatalogUpdate) return {changed: false};
  if (!calendarRefresh) calendarRefresh = refreshPoolCalendar().finally(() => { calendarRefresh = null; });
  return calendarRefresh;
});

function catalogUpdateJournalPath() {
  return path.join(dataDir,"catalog-update-journal.json");
}

function recoverCatalogUpdate() {
  const journalPath=catalogUpdateJournalPath();
  if(!fs.existsSync(journalPath)) return;
  const journal=readJsonFile(journalPath,null);
  if(!journal || !/^catalog-rollback-[a-f0-9-]+$/.test(journal.directory) || !Array.isArray(journal.files)) {
    throw new Error("資料表更新恢復資訊異常，請保留資料目錄。");
  }
  const rollback=path.join(dataDir,journal.directory);
  journal.files.forEach((entry,index)=>{
    const relative=entry.path==="data-update-state.json"?entry.path:validateUpdatePath(entry.path);
    const destination=path.join(dataDir,relative);
    if(entry.existed){
      fs.mkdirSync(path.dirname(destination),{recursive:true});
      writeFileAtomic(destination,fs.readFileSync(path.join(rollback,String(index))));
    } else if(fs.existsSync(destination)) fs.unlinkSync(destination);
  });
  fs.unlinkSync(journalPath);
  fs.rmSync(rollback,{recursive:true,force:true});
}

function commitCatalogUpdate(files,state) {
  const changes=[...files,{relativePath:"data-update-state.json",buffer:Buffer.from(JSON.stringify(state,null,2))}];
  const directory="catalog-rollback-"+crypto.randomUUID();
  const rollback=path.join(dataDir,directory);
  fs.mkdirSync(rollback);
  const journal={directory,files:[]};
  try {
    changes.forEach((file,index)=>{
      const destination=path.join(dataDir,file.relativePath);
      const existed=fs.existsSync(destination);
      if(existed) writeFileAtomic(path.join(rollback,String(index)),fs.readFileSync(destination));
      journal.files.push({path:file.relativePath,existed});
    });
    writeJsonAtomic(catalogUpdateJournalPath(),journal);
    for(const file of changes){
      const destination=path.join(dataDir,file.relativePath);
      fs.mkdirSync(path.dirname(destination),{recursive:true});
      writeFileAtomic(destination,file.buffer);
    }
    fs.unlinkSync(catalogUpdateJournalPath());
  } catch(error) {
    if(fs.existsSync(catalogUpdateJournalPath())) recoverCatalogUpdate();
    throw error;
  } finally {
    if(!fs.existsSync(catalogUpdateJournalPath())) fs.rmSync(rollback,{recursive:true,force:true});
  }
}

async function downloadDataManifest() {
  const response = await fetch(dataUpdateManifestUrl, { cache: "no-store", signal:AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`下載更新清單失敗（HTTP ${response.status}）`);
  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.files)) throw new Error("更新清單格式錯誤");
  return manifest;
}

function loadConfig() {
  const account = getActiveAccount();
  const config=account?.config||{};
  let credentialRejected=false;
  try {credentialRejected=!!account && tokenVault.status(account.id).rejected===true;} catch(_) {}
  return {gachaUrl:config.gachaUrl||"",hasAccessToken:!!config.accessToken,credentialRejected,
    verificationRequired:account?.syncVerificationRequired===true && account.records.length>0};
}

function saveConfig(config, expected) {
  assertNoSync();
  const store = loadAccountStore();
  const account = requireExpectedAccount(store,expected);
  const previousUrl=account.config?.gachaUrl;
  const previousToken=account.config?.accessToken;
  const nextConfig = {...account.config,...config};
  let syncUrl;
  try {syncUrl = new URL(nextConfig.gachaUrl);} catch (_) {throw new Error("同步網址格式錯誤");}
  if (syncUrl.protocol !== "https:") throw new Error("同步網址必須使用 HTTPS");
  if (!oneclick.isOfficialGachaUrl(nextConfig.gachaUrl)) throw new Error("同步網址不是官方抽卡紀錄服務，已拒絕儲存");
  if (typeof nextConfig.accessToken !== "string" || !nextConfig.accessToken.trim()) throw new Error("請輸入有效的同步授權憑證");
  // 一鍵版：只保留已知欄位，網址去掉查詢字串與片段，避免把夾帶的授權串存進設定
  // 查詢字串只保留官方網址用到的鍵（海外 / 國服日誌裡的網址會帶這些），其餘丟棄
  const keptQuery = new URLSearchParams();
  for (const [key, pattern] of [["game_channel_id", /^\d{1,16}$/], ["type_id", /^\d{1,16}$/], ["u", /^[^\s]{1,128}$/]]) {
    const value = syncUrl.searchParams.get(key);
    if (value !== null && pattern.test(value)) keptQuery.set(key, value);
  }
  const query = keptQuery.toString();
  account.config = {gachaUrl: syncUrl.origin + syncUrl.pathname + (query ? `?${query}` : ""), accessToken: nextConfig.accessToken.trim()};
  nextConfig.gachaUrl = account.config.gachaUrl;
  if(previousUrl!==account.config.gachaUrl || previousToken!==account.config.accessToken) {
    const nextUrl=account.config.gachaUrl;
    const previousRegion=poolResolver.serverKeyFromUrl(previousUrl);
    const sameEndpoint=previousUrl===nextUrl ||
      (previousRegion && previousRegion===poolResolver.serverKeyFromUrl(nextUrl));
    // Credential changes do not invalidate known history when the endpoint
    // remains in the same region. Treat the retained anchors as candidates
    // until the new credential is checked against the server.
    if(sameEndpoint && account.syncState?.endpoint===syncEndpointKey(previousUrl)) {
      account.syncState.endpoint=syncEndpointKey(nextUrl);
    } else {
      delete account.syncState;
    }
    account.revision++;
    account.syncVerificationRequired=account.records.length>0;
  }
  saveAccountStoreAndMirror(store);
}

function formatTime(timestamp) {
  const time = new Date(timestamp * 1000);

  return (
    time.getFullYear() + "-" +
    String(time.getMonth() + 1).padStart(2, "0") + "-" +
    String(time.getDate()).padStart(2, "0") + " " +
    String(time.getHours()).padStart(2, "0") + ":" +
    String(time.getMinutes()).padStart(2, "0") + ":" +
    String(time.getSeconds()).padStart(2, "0")
  );
}

function normalizeRemoteRecord(remote, poolType, serverKey = null, itemMap = loadItemMap()) {

  const itemId = String(remote.item_id ?? remote.item);
  const timestamp = remote.gacha_timestamp ?? remote.timestamp ?? remote.time;
  const itemInfo = itemMap[itemId];

  const sourceMap = {
    1: "常規採購",
    2: "卡池2",
    3: "定向採購",
    4: "軍備提升",
    5: "新手採購",
    6: "自選人形",
    7: "自選武器",
    8: "神秘箱",
    9: "新裝採購"
  };

  const itemName = itemInfo?.name || `未知道具(${itemId})`;
  let itemType = itemInfo?.type || "未知";
  if (poolType === 8) itemType = "神秘箱獎勵";
  if (poolType === 9) {
    if (itemName.startsWith("衣裝·")) itemType = "服裝";
    else if (itemName.startsWith("塗裝·")) itemType = "塗裝";
    else itemType = "服裝池獎勵";
  }

  return {
    pageOrder: remote.pageOrder,
    pageIndex: remote.pageIndex,
    nextKey: remote.nextKey,

    id: `${poolType}_${remote.pool_id}_${itemId}_${timestamp}_${remote.drawIndex ?? 0}`,
    drawIndex: remote.drawIndex ?? 0,

    itemId,
    poolId: remote.pool_id,
    poolType,
    itemNum: Number(remote.item_num ?? 1),
    rawTimestamp: timestamp,
    serverKey,
    ...(remote.selectedItemId != null || remote.selected_item_id != null
      ? {selectedItemId: remote.selectedItemId ?? remote.selected_item_id} : {}),
    time: formatTime(poolResolver.timestamp({rawTimestamp:timestamp})),
    source: sourceMap[poolType] || `卡池${poolType}`,
    type: itemType,
    name: itemName,
    rarity: itemInfo?.rarity || "未知"
  };
}

ipcMain.handle("load-config", () => {
  return loadConfig();
});

ipcMain.handle("save-config", (event, config, expected) => {
  saveConfig(config, expected);
  return true;
});

ipcMain.handle("update-item-map", async () => {
  assertNoSync();
  ensureDataFile();
  activeCatalogUpdate=true;
  try {
    const manifest=await downloadDataManifest();
    const bundledVersion=readJsonFile(path.join(__dirname,"data-update-manifest.json"),null)?.version;
    const installed = readJsonFile(dataUpdateStateFile, null);
    const installedVersion = installed?.version;
    if (compareCatalogVersions(manifest.version, manifest.version) === null) throw new Error("資料更新清單的版本格式錯誤");
    if ([bundledVersion,installedVersion].some(version => compareCatalogVersions(manifest.version,version) === -1)) {
      throw new Error("線上資料版本較舊，已保留目前的資料表");
    }
    const baseUrl=String(manifest.baseUrl||new URL(".",dataUpdateManifestUrl).href);
    if (new URL(baseUrl).hostname!=="raw.githubusercontent.com") throw new Error("資料更新來源不是 GitHub，已拒絕");
    const pendingFiles=[],paths=new Set();
    const archiveDigests = {};
    let totalBytes=0,unchangedCount=0;
    if (manifest.calendar && manifest.calendar.path !== calendarFile) throw new Error("卡池時程路徑錯誤");
    const entries = manifest.calendar ? [...manifest.files, manifest.calendar] : manifest.files;
    for (const file of entries) {
      const relativePath=validateUpdatePath(file.path);
      if(paths.has(relativePath)) throw new Error("資料更新清單含重複檔案");
      paths.add(relativePath);
      if(!/^[a-f0-9]{64}$/i.test(String(file.sha256||""))) throw new Error("資料更新清單缺少校驗值");
      const sourceHash = file.sha256.toLowerCase();
      const destination=path.join(dataDir,relativePath);
      const local=fs.existsSync(destination)?destination:path.join(__dirname,relativePath);
      const localHash = fs.existsSync(local) ? crypto.createHash("sha256").update(fs.readFileSync(local)).digest("hex") : null;
      const previousArchive = installed?.archiveDigests?.[relativePath];
      const archiveMatches = localHash && previousArchive?.source === sourceHash && previousArchive.stored === localHash;
      if (localHash === sourceHash || archiveMatches) {
        if (archiveMatches) archiveDigests[relativePath] = previousArchive;
        unchangedCount++;
        continue;
      }
      const fileUrl=new URL(file.url||relativePath,baseUrl);
      if(fileUrl.protocol!=="https:") throw new Error("資料更新網址必須使用 HTTPS");
      if(fileUrl.hostname!=="raw.githubusercontent.com") throw new Error("資料更新來源不是 GitHub，已拒絕");
      const response=await fetch(fileUrl.href,{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(30000)});
      if(!response.ok) throw new Error(`下載 ${relativePath} 失敗（HTTP ${response.status}）`);
      const buffer=Buffer.from(await response.arrayBuffer());
      totalBytes+=buffer.length;
      if(buffer.length>50*1024*1024||totalBytes>200*1024*1024) throw new Error("資料更新檔案超過大小限制");
      if(crypto.createHash("sha256").update(buffer).digest("hex")!==sourceHash) throw new Error(`${relativePath} 校驗失敗`);
      if(relativePath.endsWith(".json")) {
        validateCatalogData(relativePath, JSON.parse(buffer.toString("utf8")));
      }
      pendingFiles.push({relativePath,buffer,sourceHash});
    }

    // Validate every download before touching the active catalog. Periods
    // retain their historical archive; a journal permits recovery after I/O
    // failure or interruption during the multi-file commit.
    for(const file of pendingFiles){
      if(!["poolMap.generated.json","poolHistory.json"].includes(file.relativePath)) continue;
      const incoming=JSON.parse(file.buffer.toString("utf8"));
      if(!Array.isArray(incoming.pools)) throw new Error("卡池資料格式錯誤");
      file.buffer=Buffer.from(JSON.stringify(mergeStoredPoolArchive(file.relativePath,incoming),null,2));
      archiveDigests[file.relativePath] = {
        source: file.sourceHash,
        stored: crypto.createHash("sha256").update(file.buffer).digest("hex")
      };
    }
    const calendarVersion = paths.has(calendarFile) ? manifest.version : installed?.calendarVersion;
    commitCatalogUpdate(pendingFiles,{version:manifest.version||"unknown",updatedAt:new Date().toISOString(),files:[...paths],calendarVersion,archiveDigests});
    return {version:manifest.version||"unknown",count:Object.keys(loadItemMap()).length,
      fileCount:pendingFiles.length,unchangedCount,imageCount:pendingFiles.filter(file=>/\.(png|webp|jpe?g)$/i.test(file.relativePath)).length};
  } finally {
    activeCatalogUpdate=false;
  }
});

ipcMain.handle("load-records", () => {
  const account = getActiveAccount();
  return Array.isArray(account?.records) ? account.records : [];
});

ipcMain.handle("list-accounts", () => {
  const store = loadAccountStore();
  return {
    activeAccountId: store.activeAccountId,
    accounts: store.accounts.map(account => ({
      id: account.id,
      server: account.server,
      uid: account.uid,
      name: account.name,
      recordCount: Array.isArray(account.records) ? account.records.length : 0
    }))
  };
});

ipcMain.handle("create-account", (event, input) => {
  assertNoSync();
  const server = String(input?.server || "").trim();
  const uid = String(input?.uid || "").trim();
  const name = String(input?.name || "").trim() || uid;
  if (!server || !uid) throw new Error("伺服器與 UID 為必填");
  if (server.length > 30 || uid.length > 40 || name.length > 40) throw new Error("帳號資料過長");

  const store = loadAccountStore();
  const id = makeAccountKey(server, uid);
  if (store.accounts.some(account => account.id === id)) throw new Error("此伺服器與 UID 已存在");
  store.accounts.push({ id, server, uid, name, records: [], externalAcquisitions: [], config: { gachaUrl: "", accessToken: "" }, createdAt: new Date().toISOString() });
  store.activeAccountId = id;
  saveAccountStoreAndMirror(store);
  return id;
});

ipcMain.handle("update-active-account", (event, input) => {
  assertNoSync();
  const server = String(input?.server || "").trim();
  const uid = String(input?.uid || "").trim();
  const name = String(input?.name || "").trim() || uid;
  if (!server || !uid) throw new Error("伺服器與 UID 為必填");
  if (server.length > 30 || uid.length > 40 || name.length > 40) throw new Error("帳號資料過長");

  const store = loadAccountStore();
  const account = getActiveAccount(store);
  if (!account) throw new Error("尚未建立帳號");
  const nextId = makeAccountKey(server, uid);
  if (store.accounts.some(item => item !== account && item.id === nextId)) throw new Error("此伺服器與 UID 已存在");
  if(account.id!==nextId) {
    markAccountChanged(account);
    account.syncVerificationRequired=account.records.length>0;
  }
  account.id = nextId;
  account.server = server;
  account.uid = uid;
  account.name = name;
  store.activeAccountId = nextId;
  saveAccountStoreAndMirror(store);
  return nextId;
});

ipcMain.handle("update-account", (event, accountId, input) => {
  assertNoSync();
  const server = String(input?.server || "").trim();
  const uid = String(input?.uid || "").trim();
  const name = String(input?.name || "").trim() || uid;
  if (!server || !uid) throw new Error("伺服器與 UID 為必填");
  if (server.length > 30 || uid.length > 40 || name.length > 40) throw new Error("帳號資料過長");

  const store = loadAccountStore();
  const account = store.accounts.find(item => item.id === accountId);
  if (!account) throw new Error("找不到指定帳號");
  const nextId = makeAccountKey(server, uid);
  if (store.accounts.some(item => item !== account && item.id === nextId)) throw new Error("此伺服器與 UID 已存在");
  const wasActive = store.activeAccountId === account.id;
  if(account.id!==nextId) {
    markAccountChanged(account);
    account.syncVerificationRequired=account.records.length>0;
  }
  account.id = nextId;
  account.server = server;
  account.uid = uid;
  account.name = name;
  if (wasActive) store.activeAccountId = nextId;
  saveAccountStoreAndMirror(store);
  return nextId;
});

ipcMain.handle("delete-account", (event, accountId) => {
  assertNoSync();
  const store = loadAccountStore();
  if (store.accounts.length <= 1) throw new Error("至少需要保留一個帳號");
  const index = store.accounts.findIndex(account => account.id === accountId);
  if (index < 0) throw new Error("找不到指定帳號");
  const wasActive = store.activeAccountId === accountId;
  store.accounts.splice(index, 1);
  if (wasActive) store.activeAccountId = store.accounts[0].id;
  saveAccountStoreAndMirror(store);
  return { activeAccountId: store.activeAccountId, activeChanged: wasActive };
});

ipcMain.handle("switch-account", (event, accountId) => {
  loginGeneration++; if (emailLogin) emailLogin.pending = null;
  assertNoSync();
  const store = loadAccountStore();
  if (!store.accounts.some(account => account.id === accountId)) throw new Error("找不到指定帳號");
  store.activeAccountId = accountId;
  saveAccountStoreAndMirror(store);
  return true;
});

ipcMain.handle("load-signature-map", () => {
  return mergeDataMap(bundledSignatureMapFile, userSignatureMapFile);
});

ipcMain.handle("load-item-map", () => loadItemMap());

ipcMain.handle("load-character-art-map", () => {
  return resolveMapAssetPaths(mergeDataMap(
    bundledCharacterArtMapFile,
    userCharacterArtMapFile,
    ["roles", "wallpapers"]
  ));
});

ipcMain.handle("load-weapon-art-map", () => {
  return resolveMapAssetPaths(mergeDataMap(
    bundledWeaponArtMapFile,
    userWeaponArtMapFile,
    ["weapons"]
  ));
});

ipcMain.handle("load-outfit-pool-map", () => {
  return resolveMapAssetPaths(mergeDataMap(
    bundledOutfitPoolMapFile,
    userOutfitPoolMapFile,
    ["pools", "itemMatchers"]
  ));
});

function loadPoolMapForAccount(account) {
  const table = mergeStoredPoolArchive("poolMap.generated.json");
  const history = mergeStoredPoolArchive("poolHistory.json");
  savePoolArchive("poolMap.generated.json", table);
  savePoolArchive("poolHistory.json", history);
  return {...poolResolver.mergePools(table,history),
    server:account?.server,serverKey:poolResolver.serverKeyFromUrl(account?.config?.gachaUrl)};
}

ipcMain.handle("load-pool-map",()=>loadPoolMapForAccount(getActiveAccount()));

ipcMain.handle("load-account-snapshot",()=>{
  const account=getActiveAccount();
  return {accountId:account.id,revision:account.revision,records:account.records,
    externalAcquisitions:account.externalAcquisitions,poolMap:loadPoolMapForAccount(account),
    account:{server:account.server,uid:account.uid,name:account.name}};
});

ipcMain.handle("save-records", (event, records, expected, entries) => {
  assertNoSync();
  const store = loadAccountStore();
  const account = requireExpectedAccount(store,expected);
  validateRecordArray(records);
  if(entries!==undefined && !Array.isArray(entries)) throw new Error("額外取得格式錯誤");
  account.records = records;
  if(entries!==undefined) account.externalAcquisitions=entries;
  markAccountChanged(account);
  saveAccountStoreAndMirror(store);
  return {accountId:account.id,revision:account.revision};
});

ipcMain.handle("load-external-acquisitions", () => {
  const account = getActiveAccount();
  return Array.isArray(account?.externalAcquisitions) ? account.externalAcquisitions : [];
});

ipcMain.handle("save-external-acquisitions", (event, entries, expected) => {
  assertNoSync();
  const store = loadAccountStore();
  const account = requireExpectedAccount(store,expected);
  if(!Array.isArray(entries)) throw new Error("額外取得格式錯誤");
  account.externalAcquisitions = entries;
  account.revision++;
  saveAccountStoreAndMirror(store);
  return {accountId:account.id,revision:account.revision};
});

ipcMain.handle("export-records", async () => {
  const account=getActiveAccount();

  const result = await dialog.showSaveDialog({
    title: "匯出抽卡紀錄",
    defaultPath: "gf2-gacha-backup.json",
    filters: [
      { name: "JSON 檔案", extensions: ["json"] }
    ]
  });

  if (result.canceled) {
    return false;
  }

  fs.writeFileSync(result.filePath, JSON.stringify({ version: 3, account: { server: account.server, uid: account.uid, name: account.name }, records: account.records || [], externalAcquisitions: account.externalAcquisitions || [] }, null, 2), "utf-8");

  return true;
});

ipcMain.handle("sync-account", async (event, {mode="quick",expected,confirmedIdentity=false}={}) => {
  assertNoSync();
  const store=loadAccountStore();
  const account=requireExpectedAccount(store,expected);
  const {gachaUrl,accessToken}=account.config||{};
  if (!gachaUrl || !accessToken) throw new Error("請先完成同步設定");
  let url;
  try {url=new URL(gachaUrl);} catch (_) {throw new Error("同步網址格式錯誤");}
  if (url.protocol!=="https:") throw new Error("同步網址必須使用 HTTPS");
  if (!oneclick.isOfficialGachaUrl(gachaUrl)) throw new Error("同步網址不是官方抽卡紀錄服務，已停止同步");
  const server=poolResolver.serverKeyFromUrl(gachaUrl)||account.server;
  const endpoint=syncEndpointKey(gachaUrl);
  const verificationRequired=account.syncVerificationRequired===true && account.records.length>0;
  const manuallyConfirmed=verificationRequired && mode==="full" && confirmedIdentity===true &&
    pendingIdentityConfirmation?.accountId===account.id &&
    pendingIdentityConfirmation.revision===account.revision &&
    pendingIdentityConfirmation.endpoint===endpoint;
  if(confirmedIdentity===true && !manuallyConfirmed) throw new Error("請重新執行帳號驗證，再確認目前遊戲帳號。");
  pendingIdentityConfirmation=null;
  const controller=new AbortController();
  activeSync={accountId:account.id,controller,userCancelled:false};
  const started=Date.now();
  const result={accountId:account.id,addedCount:0,skippedCount:0,updatedCount:0,suspectedExtraCount:0,pages:0,
    networkMs:0,normalizeMs:0,saveMs:0,completed:[],failed:[],cancelled:false,stopReason:null,reusedPages:0,
    verification:{status:verificationRequired?"pending":"not-required",pages:0,canExtend:false,matchedPoolType:null,probes:[]}};
  const activePools=new Map();
  const report=()=>{
    if (!event?.sender?.isDestroyed?.()) event?.sender?.send?.("sync-progress",{
      activePools:[...activePools.values()],completed:result.completed.length,failed:result.failed.length,
      total:syncService.POOL_TYPES.length,verification:{...result.verification}
    });
  };
  const finish=()=>{
    result.completed.sort((a,b)=>a.poolType-b.poolType);
    result.failed.sort((a,b)=>a.poolType-b.poolType);
    result.cancelled=activeSync.userCancelled;
    result.elapsedMs=Date.now()-started;
    return {...result,revision:account.revision,recordsChanged:!!(result.addedCount||result.updatedCount)};
  };
  try {
    const catalogStart=Date.now();
    const itemMap=loadItemMap();
    result.catalogMs=Date.now()-catalogStart;
    if(account.syncState?.endpoint!==endpoint) account.syncState={endpoint,pools:{}};
    const states=account.syncState.pools||(account.syncState.pools={});
    const plans=new Map();
    const diagnostics=new Map();
    const pageCaches=new Map();
    for(const poolType of syncService.POOL_TYPES) {
      const anchor=states[poolType]?.anchor;
      const valid=Array.isArray(anchor) && anchor.length>=2 &&
        syncService.validateAnchor(anchor,account.records.filter(record=>Number(record.poolType)===poolType),server);
      plans.set(poolType,{anchor:valid?anchor:[],reason:valid?null:
        anchor?.length>=2?"本機同步基準已變更":"尚無快速同步基準"});
      diagnostics.set(poolType,{pages:0,elapsedMs:0});
    }

    // Independent pools have independent cursors. Both verification and data
    // collection use the same bounded worker count.
    async function runPools(types,task) {
      let next=0;
      async function worker() {
        while(!controller.signal.aborted && next<types.length) {
          const poolType=types[next++];
          try {
            await task(poolType);
          } catch(error) {
            controller.abort();
            throw error;
          } finally {
            activePools.delete(poolType);
            report();
          }
        }
      }
      const workers=Array.from({length:Math.min(syncService.POOL_CONCURRENCY,types.length)},()=>worker());
      const settled=await Promise.allSettled(workers);
      const rejected=settled.find(worker=>worker.status==="rejected");
      if(rejected) throw rejected.reason;
    }

    async function fetchForPool(poolType,anchor,verificationOnly=false) {
      const timing=diagnostics.get(poolType);
      const started=Date.now();
      const syncMode=verificationOnly?"verify":anchor.length?"quick":"full";
      activePools.set(poolType,{poolType,pages:timing.pages,count:0,elapsedMs:timing.elapsedMs,mode:syncMode});
      report();
      try {
        const fetched=await syncService.fetchPool({
          fetchImpl:fetch,
          url:gachaUrl,token:accessToken,poolType,signal:controller.signal,
          anchor,verificationOnly,probeBudget:mode==="quick"?syncService.VERIFICATION_PROBE_PAGES:0,
          pageCache:pageCaches.get(poolType),
          normalize:(remote,type)=>normalizeRemoteRecord(remote,type,server,itemMap),
          onRequest:duration=>{
            result.pages++;
            timing.pages++;
            result.networkMs+=duration;
            if(verificationOnly) result.verification.pages++;
          },
          onProgress:progress=>{
            activePools.set(poolType,{...progress,pages:timing.pages,elapsedMs:timing.elapsedMs+progress.elapsedMs,mode:syncMode});
            report();
          }
        });
        result.normalizeMs+=fetched.normalizeMs;
        result.reusedPages+=fetched.reusedPages;
        return fetched;
      } finally {
        timing.elapsedMs+=Date.now()-started;
      }
    }

    function recordFailure(poolType,error,failures) {
      if(controller.signal.aborted) return;
      const failure={poolType,message:syncService.errorMessage(error,controller.signal),kind:error.kind||"request"};
      if(["authorization","rate-limit"].includes(error.kind)) {
        // 伺服器已不認這個授權：標記為失效，登入狀態才會提示重新登入。
        if(error.kind==="authorization") {try {tokenVault.markRejected(account.id,accessToken);} catch(_) {}}
        result.failed.push(failure);
        result.stopReason=failure;
        controller.abort();
      } else failures.push(failure);
    }

    const staged=new Map();
    if(verificationRequired && !manuallyConfirmed) {
      const candidates=syncService.POOL_TYPES.filter(type=>syncService.isVerificationAnchor(plans.get(type).anchor))
        .sort((a,b)=>plans.get(b).anchor[0].time-plans.get(a).anchor[0].time);
      const probeFailures=[];
      result.verification.status="probing";
      // Do not write any records or new anchors while the credential is
      // unverified. A complete overlap provides evidence of the same history.
      await runPools(candidates,async poolType=>{
        pageCaches.set(poolType,new Map());
        try {
          staged.set(poolType,await fetchForPool(poolType,plans.get(poolType).anchor,true));
        } catch(error) {
          // Retry a failed probe from a clean cursor if another pool verifies.
          pageCaches.delete(poolType);
          recordFailure(poolType,error,probeFailures);
        }
      });
      result.verification.probes=candidates.filter(type=>staged.has(type)).map(type=>{
        const probe=staged.get(type);
        const reason=probe.mode==="quick"?"歷史紀錄一致":
          ({"probe-budget":"已達首次核對頁數","passed-boundary":"已超過原基準日期","unordered":"服務回傳順序異常"})[probe.verificationStop]||
            "未找到相符的歷史紀錄";
        return {poolType:type,pages:diagnostics.get(type).pages,reason};
      });
      if(controller.signal.aborted) {
        result.verification.status="pending";
        return finish();
      }
      const matchingPool=candidates.find(type=>staged.get(type)?.mode==="quick");
      if(matchingPool===undefined) {
        const canExtend=probeFailures.length>0 || [...staged.values()].some(pool=>pool.verificationStop==="probe-budget");
        result.verification.status="pending";
        result.verification.canExtend=canExtend;
        result.failed.push(...probeFailures);
        result.stopReason={kind:"identity-verification",message:!candidates.length
          ?"缺少可核對的歷史紀錄，請確認遊戲帳號後同步。"
          :canExtend?"暫未確認帳號一致，請繼續驗證。既有紀錄已保留。"
          :"未找到相符的歷史紀錄，請核對遊戲伺服器與 UID 後確認帳號。"};
        if(!canExtend) pendingIdentityConfirmation={accountId:account.id,revision:account.revision,endpoint};
        return finish();
      }
      result.verification.status="verified-history";
      result.verification.matchedPoolType=matchingPool;
    } else if(manuallyConfirmed) {
      result.verification.status="confirmed-user";
    }

    function commitPool(poolType,fetched,reason) {
      if(fetched.verificationStop) throw new Error("帳號驗證分頁尚未完整，無法儲存");
      // Commit synchronously using the latest shared account records. Workers
      // never write from stale snapshots or interleave account-store writes.
      const saveStart=Date.now();
      const merged=fetched.records.length
        ? poolResolver.mergeRecords(account.records,fetched.records,server,true)
        : {records:account.records,addedCount:0,updatedCount:0,skippedCount:0,suspectedExtraCount:0};
      const changed=merged.addedCount||merged.updatedCount;
      const oldAnchor=states[poolType]?.anchor;
      const verificationChanged=account.syncVerificationRequired===true;
      states[poolType]={anchor:fetched.anchor,lastSuccess:new Date().toISOString()};
      account.records=merged.records;
      if(verificationChanged) account.syncVerificationRequired=false;
      if(changed) account.revision++;
      // Keep each completed pool durable, so a later failure or cancellation
      // cannot discard successful pools. No unchanged record list is rewritten
      // merely to update the displayed time.
      if(changed || verificationChanged || JSON.stringify(oldAnchor)!==JSON.stringify(fetched.anchor)) saveAccountStoreAndMirror(store);
      result.saveMs+=Date.now()-saveStart;
      result.addedCount+=merged.addedCount;
      result.skippedCount+=merged.skippedCount;
      result.updatedCount+=merged.updatedCount;
      result.suspectedExtraCount+=merged.suspectedExtraCount;
      result.completed.push({poolType,mode:fetched.mode,count:fetched.count,reason,
        ...diagnostics.get(poolType)});
      pageCaches.delete(poolType);
    }

    await runPools(syncService.POOL_TYPES,async poolType=>{
      const plan=plans.get(poolType);
      const anchor=mode==="full"?[]:plan.anchor;
      const probe=staged.get(poolType);
      let fetched;
      try {
        if(probe && !probe.verificationStop && (mode!=="full" || probe.mode==="full")) {
          fetched=probe;
          result.reusedPages+=probe.pages;
        } else {
          fetched=await fetchForPool(poolType,anchor);
        }
      } catch(error) {
        recordFailure(poolType,error,result.failed);
        return;
      }
      if(controller.signal.aborted) return;
      const reason=fetched.mode==="quick"?null:mode==="full"?"使用者指定完整校驗":
        !fetched.count?"卡池無可讀取紀錄":plan.reason||
        (fetched.ordered?"未找到相符的歷史紀錄":"服務回傳順序異常");
      commitPool(poolType,fetched,reason);
    });
    const finished=finish();
    // 這個授權剛被伺服器接受：解除先前的「已失效」標記。
    if(result.completed.length && result.stopReason?.kind!=="authorization") {try {tokenVault.markAccepted(account.id,accessToken);} catch(_) {}}
    return finished;
  } finally {
    activeSync=null;
  }
});

ipcMain.handle("cancel-sync",()=>{
  if(!activeSync || activeSync.controller.signal.aborted) return false;
  activeSync.userCancelled=true;
  activeSync.controller.abort();
  return true;
});

async function checkAppUpdate() {
  const currentVersion = app.getVersion();
  // 一鍵版：不提示更新到上游版本（上游版本沒有登入功能）
  return {currentVersion,latestVersion:currentVersion,releaseName:"",releaseUrl:"",hasUpdate:false};

  const response = await fetch(
    "https://api.github.com/repos/shrsheng/GF2-Gacha-Tracker/releases/latest",
    {
      headers: {
        "User-Agent": "GF2-Gacha-Tracker"
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw new Error("Failed to check latest release");
  }

  const release = await response.json();

  const latestVersion = String(release.tag_name || "")
    .replace(/^v/i, "")
    .trim();

  return {
    currentVersion,
    latestVersion,
    releaseName: release.name || release.tag_name,
    releaseUrl: release.html_url,
    hasUpdate: isNewerVersion(latestVersion, currentVersion)
  };
}

// ---------- 一鍵版：信箱驗證碼登入 ----------
let loginGeneration = 0;
function assertAppSender(event) {
  const norm = value => { try { return decodeURIComponent(value).split(String.fromCharCode(92)).join("/").toLowerCase(); } catch (_) { return ""; } };
  const url = norm(event.senderFrame?.url || "");
  const expected = norm(pathToFileURL(path.join(__dirname, "src")).href) + "/";
  if (event.senderFrame !== event.sender.mainFrame || !url.startsWith(expected)) {
    throw new Error("拒絕來源不明的請求");
  }
}
ipcMain.handle("email-login-send", async (event, email) => {
  assertAppSender(event);
  ensureDataFile();
  await emailLogin.sendCode(email, getActiveAccount().id);
  return true;
});
ipcMain.handle("email-login-verify", async (event, code, expected, region = "jp") => {
  assertAppSender(event);
  oneclick.regionOf(region);
  ensureDataFile();
  const generation = loginGeneration;
  const config = await emailLogin.verify(code, getActiveAccount().id, region);
  if (generation !== loginGeneration) throw new Error("登入已被取消（期間清除了登入憑證），請重新登入");
  saveConfig(config, expected);
  return tokenVault.status(getActiveAccount().id);
});
// ---------- 一鍵版：官方登入視窗（Google / Apple / 信箱，與遊戲內登入相同） ----------
let officialLoginWin = null;
const LOGIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36";
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
// 登入流程中允許「頁面導覽 / 新視窗」前往的網域（子資源不受此限）：發行商 SDK 與 Google / Apple / Facebook 身分提供者
const LOGIN_NAV_DOMAINS = ["17996cdn.net", "17996cdn.com", "17995cdn.com", "17996api.net", "17996api.com", "haoplay.com", "weplaysoft.com",
  "google.com", "gstatic.com", "googleusercontent.com", "googleapis.com", "youtube.com", "apple.com", "cdn-apple.com", "facebook.com", "fbcdn.net"];
function isAllowedLoginNavigation(raw) {
  let url; try { url = new URL(raw); } catch (_) { return false; }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (/(^|\.)google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) return true;   // Google 各國網域（登入時同步 Cookie 用）
  return LOGIN_NAV_DOMAINS.some(domain => host === domain || host.endsWith("." + domain));
}
function isOfficialBridgeUrl(raw) {
  try { const u = new URL(raw), o = new URL(oneclick.OFFICIAL_LOGIN_URL); return u.origin === o.origin && u.pathname === o.pathname; }
  catch (_) { return false; }
}
function lockDownLoginContents(contents, onBlocked) {
  const guard = (e, url) => { if (!isAllowedLoginNavigation(url)) { e.preventDefault(); onBlocked(url); } };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("will-frame-navigate", e => { if (!isAllowedLoginNavigation(e.url)) { e.preventDefault(); onBlocked(e.url); } });
}
// Android：登入頁由原生畫面開啟（同一個官方頁面），回傳帳號 JSON 後在這裡換票並寫入
let nativeLoginBusy = false;
async function nativeOfficialLogin(expected, region) {
  if (nativeLoginBusy) throw new Error("登入視窗已開啟");
  nativeLoginBusy = true;
  const accountId = getActiveAccount().id;
  const generation = loginGeneration;
  try {
    // The native side performs the JWT exchange; only the gacha token reaches this code.
    const result = await globalThis.gf2NativeLogin(region);
    const config = {gachaUrl: String(result?.gachaUrl || ""), accessToken: String(result?.accessToken || "")};
    if (!oneclick.isOfficialGachaUrl(config.gachaUrl) || config.gachaUrl !== oneclick.REGIONS[region].gacha || !config.accessToken) throw new Error("登入結果格式不正確");
    if (generation !== loginGeneration || getActiveAccount().id !== accountId) throw new Error("登入已取消");
    saveConfig(config, expected);
    return tokenVault.status(accountId);
  } finally { nativeLoginBusy = false; }
}
ipcMain.handle("official-login-start", (event, expected, region = "jp") => {
  assertAppSender(event);
  oneclick.regionOf(region);
  ensureDataFile();
  if (typeof globalThis.gf2NativeLogin === "function") return nativeOfficialLogin(expected, region);
  if (officialLoginWin && !officialLoginWin.isDestroyed()) { officialLoginWin.focus(); throw new Error("登入視窗已開啟"); }
  const accountId = getActiveAccount().id;
  const generation = loginGeneration;
  // 每次登入使用全新的記憶體 session（不加 persist: 前綴 → 不落盤），互不干擾
  const partition = `gf2-official-login-${crypto.randomUUID()}`;
  const ses = session.fromPartition(partition);
  ses.setUserAgent(LOGIN_UA);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on("will-download", e => e.preventDefault());
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      width: 520, height: 760, title: "官方登入", autoHideMenuBar: true,
      parent: BrowserWindow.fromWebContents(event.sender) || undefined,
      webPreferences: { partition, preload: path.join(__dirname, "src", "login-preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    officialLoginWin = win;
    let state = "waiting";   // waiting → exchanging → done
    let blockedHost = "";
    const onBlocked = url => { try { blockedHost = new URL(url).hostname; } catch (_) { blockedHost = "未知網址"; } };
    const timer = setTimeout(() => finish(new Error("登入逾時（10 分鐘），請重新登入")), LOGIN_TIMEOUT_MS);
    const cancelled = () => state === "done" || generation !== loginGeneration || getActiveAccount().id !== accountId;
    const finish = (error, value) => {
      if (state === "done") return;
      state = "done";
      clearTimeout(timer);
      ipcMain.removeListener("official-login-ready", onReady);
      ipcMain.removeListener("official-login-result", onResult);
      for (const child of win.isDestroyed() ? [] : win.getChildWindows()) if (!child.isDestroyed()) child.destroy();
      if (!win.isDestroyed()) win.destroy();
      if (officialLoginWin === win) officialLoginWin = null;
      // 清除完成後才回報結果，避免殘留；失敗也不影響結果
      Promise.allSettled([ses.clearStorageData(), ses.clearCache(), ses.clearAuthCache()]).then(() => {
        if (error) reject(error); else resolve(value);
      });
    };
    const fromLoginPage = e => !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame &&
      isOfficialBridgeUrl(e.senderFrame.url);
    const onReady = e => {
      if (!fromLoginPage(e)) return;
      setTimeout(() => { if (!win.isDestroyed()) win.webContents.executeJavaScript("PnJS.signIn()", true).catch(() => {}); }, 800);
    };
    const onResult = async (e, raw) => {
      if (!fromLoginPage(e) || state !== "waiting") return;   // 只處理第一個結果
      state = "exchanging";
      try {
        if (typeof raw !== "string" || raw.length > 64 * 1024) throw new Error("登入結果格式不正確");
        let account; try { account = JSON.parse(raw); } catch (_) { throw new Error("登入結果格式不正確"); }
        const jwt = oneclick.findPassportJwt(account);
        if (!jwt) throw new Error("登入結果中找不到通行證憑證");
        const config = await oneclick.exchangeJwt(jwt, region);
        // 換票期間若已關窗 / 逾時 / 切換帳號 / 清除登入，一律作廢，不寫入
        if (cancelled()) throw new Error("登入已取消");
        saveConfig(config, expected);
        finish(null, tokenVault.status(accountId));
      } catch (error) { finish(error); }
    };
    ipcMain.on("official-login-ready", onReady);
    ipcMain.on("official-login-result", onResult);
    win.on("closed", () => {
      if (officialLoginWin === win) officialLoginWin = null;
      finish(new Error(blockedHost ? `已關閉登入視窗（曾阻擋前往 ${blockedHost}）` : "已關閉登入視窗"));
    });
    lockDownLoginContents(win.webContents, onBlocked);
    // Google / Apple 登入會開新視窗：只允許白名單網域，沿用同一個記憶體 session，不載入 preload
    const openHandler = ({url}) => {
      if (!isAllowedLoginNavigation(url)) { onBlocked(url); return {action: "deny"}; }
      return {action: "allow", overrideBrowserWindowOptions: {width: 520, height: 720, parent: win, autoHideMenuBar: true,
        webPreferences: {partition, contextIsolation: true, sandbox: true, nodeIntegration: false}}};
    };
    win.webContents.setWindowOpenHandler(openHandler);
    win.webContents.on("did-create-window", child => {
      lockDownLoginContents(child.webContents, onBlocked);
      child.webContents.setWindowOpenHandler(openHandler);
    });
    win.loadURL(oneclick.OFFICIAL_LOGIN_URL).catch(error => finish(new Error(`無法開啟官方登入頁（${error.code || "網路錯誤"}）`)));
  });
});
// ---------- 一鍵版：從遊戲日誌匯入（國服 / Sunborn 海外服） ----------
ipcMain.handle("import-game-log", async (event, expected) => {
  assertAppSender(event);
  ensureDataFile();
  const base = path.join(app.getPath("home"), "AppData", "LocalLow", "SunBorn");
  const TAIL = 32 * 1024 * 1024;   // 只讀檔尾 32 MB：只需要最新一筆
  const candidates = [];
  for (const game of ["EXILIUM", "少女前线2：追放"]) {
    for (const name of ["Player.log", "Player-prev.log"]) {
      const file = path.join(base, game, name);
      try { const stat = await fs.promises.stat(file); if (stat.isFile()) candidates.push({file, mtime: stat.mtimeMs, size: stat.size}); } catch (_) {}
    }
  }
  if (!candidates.length) throw new Error("找不到遊戲日誌。請先開啟遊戲，進入「採購 → 記錄」頁後再試");
  candidates.sort((a, b) => b.mtime - a.mtime);
  let sawExpired = false;
  for (const {file, size} of candidates) {
    let text = "";
    try {
      const handle = await fs.promises.open(file, "r");
      try {
        const length = Math.min(size, TAIL);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        text = buffer.toString("utf8");
      } finally { await handle.close(); }
    } catch (_) { continue; }
    const found = oneclick.extractFromGameLog(text);
    text = "";
    if (!found) continue;
    if (!oneclick.isOfficialGachaUrl(found.gachaUrl)) continue;
    const exp = oneclick.tokenExpiresAt(found.accessToken);
    if (exp !== null && exp < Date.now() + 5 * 60 * 1000) { sawExpired = true; continue; }
    saveConfig(found, expected);
    return tokenVault.status(getActiveAccount().id);
  }
  if (sawExpired) throw new Error("日誌中的授權已過期。請重新開啟遊戲並進入「採購 → 記錄」頁後再試");
  throw new Error("日誌中沒有找到抽卡網址與授權（日服遊戲不會寫入，請改用「官方登入」）。其他伺服器請先進入「採購 → 記錄」頁後再試");
});
ipcMain.handle("list-regions", () => Object.entries(oneclick.REGIONS).map(([key, r]) => ({key, label: r.label, verified: r.verified, gacha: r.gacha})));
ipcMain.handle("login-status", () => tokenVault.status(getActiveAccount().id));
ipcMain.handle("set-remember-login", (event, value) => {
  assertAppSender(event);
  tokenVault.setRemember(value === true);
  return tokenVault.status(getActiveAccount().id);
});
ipcMain.handle("clear-login", (event) => {
  assertAppSender(event);
  assertNoSync();
  loginGeneration++;
  const store = loadAccountStore();
  // 清除授權，並從網址移除 u（海外服為帳號信箱）
  const withoutUser = url => { try { const u = new URL(url); u.searchParams.delete("u"); return u.href; } catch (_) { return url || ""; } };
  store.accounts.forEach(account => { account.config = {...(account.config || {}), gachaUrl: withoutUser(account.config?.gachaUrl), accessToken: ""}; });
  saveAccountStoreAndMirror(store);
  tokenVault.clearAll();
  emailLogin.pending = null;
  return tokenVault.status(getActiveAccount().id);
});

ipcMain.handle("check-app-update", checkAppUpdate);

ipcMain.handle("check-launch-updates", () => {
  ensureDataFile();
  launchUpdateCheck ??= Promise.allSettled([downloadDataManifest(), checkAppUpdate()]).then(([data, release]) => {
    const bundled = readJsonFile(path.join(__dirname, "data-update-manifest.json"), null)?.version;
    const installed = readJsonFile(dataUpdateStateFile, null)?.version;
    const versions = [bundled, installed].filter(version => compareCatalogVersions(version, version) === 0);
    const hasDataUpdate = data.status === "fulfilled" && versions.length > 0
      && versions.every(version => compareCatalogVersions(data.value.version, version) === 1);
    return {hasDataUpdate, hasAppUpdate: release.status === "fulfilled" && release.value.hasUpdate};
  });
  return launchUpdateCheck;
});

ipcMain.handle("open-external-url", async (event, url) => {
  let release;
  try {release = new URL(url);} catch (_) {throw new Error("更新連結格式錯誤");}
  if (release.protocol !== "https:" || release.hostname !== "github.com" ||
      !/^\/shrsheng\/GF2-Gacha-Tracker\/releases(?:\/|$)/i.test(release.pathname)) {
    throw new Error("更新連結並非 GF2GT 官方專案的 GitHub Releases");
  }
  await shell.openExternal(release.href);
  return true;
});

function isNewerVersion(latest, current) {
  const parse=value=>String(value).match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  const a=parse(latest),b=parse(current);
  if(!a||!b) return false;
  for(let i=1;i<=3;i++){
    if(Number(a[i])!==Number(b[i])) return Number(a[i])>Number(b[i]);
  }
  if(!a[4]||!b[4]) return !a[4]&&!!b[4];
  const left=a[4].split("."),right=b[4].split(".");
  for(let i=0;i<Math.max(left.length,right.length);i++){
    if(left[i]===right[i]) continue;
    if(left[i]===undefined||right[i]===undefined) return left[i]!==undefined;
    const ln=/^\d+$/.test(left[i]),rn=/^\d+$/.test(right[i]);
    if(ln&&rn) return Number(left[i])>Number(right[i]);
    if(ln!==rn) return rn;
    return left[i]>right[i];
  }
  return false;
}

ipcMain.handle("import-records", async () => {
  const result = await dialog.showOpenDialog({
    title: "匯入抽卡紀錄 JSON",
    filters: [
      { name: "JSON 檔案", extensions: ["json"] }
    ],
    properties: ["openFile"]
  });

  if (result.canceled) {
    return null;
  }

  const filePath = result.filePaths[0];
  const raw = fs.readFileSync(filePath, "utf-8");

  return JSON.parse(raw);
});

ipcMain.handle("backup-records-before-import", () => {
  ensureDataFile();

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    app.getPath("userData"),
    `records-before-import-${stamp}.json`
  );

  const store=loadAccountStore();
  writeJsonAtomic(backupPath,{...store,accounts:store.accounts.map(({config,syncState,...account})=>account)});
  return backupPath;
});

ipcMain.handle("export-manual-template", async () => {
  const result = await dialog.showSaveDialog({
    title: "下載手動紀錄模板",
    defaultPath: "gf2-manual-import-template.json",
    filters: [{ name: "JSON 檔案", extensions: ["json"] }]
  });

  if (result.canceled) {
    return false;
  }

  const template = [
    {
      time: "2025-01-01 12:00:00",
      source: "定向採購",
      type: "人形",
      name: "維普蕾",
      rarity: "橙色",
      pullCount: 65
    },
    {
      time: "2025-01-02 12:00:00",
      source: "定向採購",
      type: "人形",
      name: "M200",
      rarity: "橙色",
      pullCount: 70
    }
  ];

  fs.writeFileSync(
    result.filePath,
    JSON.stringify(template, null, 2),
    "utf-8"
  );

  return true;
});

ipcMain.handle("import-manual-records", async () => {
  const result = await dialog.showOpenDialog({
    title: "匯入手動抽卡紀錄 JSON",
    filters: [{ name: "JSON 檔案", extensions: ["json"] }],
    properties: ["openFile"]
  });

  if (result.canceled) {
    return null;
  }

  const filePath = result.filePaths[0];
  const raw = fs.readFileSync(filePath, "utf-8");

  return JSON.parse(raw);
});

const hasInstanceLock=typeof app.requestSingleInstanceLock!=="function" || app.requestSingleInstanceLock();
if(!hasInstanceLock) app.quit();
if(hasInstanceLock) app.whenReady().then(() => {
  Menu.setApplicationMenu(null);

  try {
    initDataPaths();
    ensureDataFile();
    createWindow();
  } catch(error) {
    dialog.showErrorBox("GF2GT 資料載入失敗",error.message);
    app.quit();
  }
});

app.on("second-instance", () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

app.on("window-all-closed", () => {
  app.quit();
});

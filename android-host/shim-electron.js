"use strict";
// Electron API subset used by main.js / preload.js, mapped onto one in-page "process" on Android.
const {call, callAsync} = require("./native");

const handlers = new Map();
const rendererListeners = new Map();
const mainListeners = new Map();

const senderFrame = { get url() { return location.href; } };
const sender = {
  mainFrame: senderFrame,
  isDestroyed: () => false,
  send: (channel, ...args) => { for (const fn of rendererListeners.get(channel) || []) { try { fn({}, ...args); } catch (e) { console.error(e); } } }
};

const ipcMain = {
  handle: (channel, fn) => { handlers.set(channel, fn); },
  on: (channel, fn) => { if (!mainListeners.has(channel)) mainListeners.set(channel, new Set()); mainListeners.get(channel).add(fn); },
  removeListener: (channel, fn) => { mainListeners.get(channel)?.delete(fn); }
};

const ipcRenderer = {
  invoke(channel, ...args) {
    const handler = handlers.get(channel);
    if (!handler) return Promise.reject(new Error(`No handler registered for '${channel}'`));
    // Same error shape as Electron so the renderer's message clean-up keeps working.
    return Promise.resolve().then(() => handler({sender, senderFrame}, ...args))
      .catch(error => { throw new Error(`Error invoking remote method '${channel}': ${String(error)}`); });
  },
  on(channel, fn) { if (!rendererListeners.has(channel)) rendererListeners.set(channel, new Set()); rendererListeners.get(channel).add(fn); },
  removeListener(channel, fn) { rendererListeners.get(channel)?.delete(fn); }
};

const contextBridge = { exposeInMainWorld: (key, value) => { globalThis[key] = value; } };

const app = {
  getPath: name => name === "userData" ? "/data" : "/nonexistent",
  getVersion: () => call("appVersion"),
  whenReady: () => Promise.resolve(),
  requestSingleInstanceLock: () => true,
  on() {}, quit() {}
};

class BrowserWindow {
  constructor() { this.webContents = {setWindowOpenHandler() {}, on() {}}; }
  loadFile() {} loadURL() { return Promise.resolve(); } focus() {} close() {} destroy() {}
  isDestroyed() { return false; } getChildWindows() { return []; }
  static getAllWindows() { return []; }
  static fromWebContents() { return null; }
}

const Menu = { setApplicationMenu() {} };
const shell = { openExternal: url => callAsync("openUrl", {url: String(url)}) };

const dialog = {
  async showSaveDialog(options = {}) {
    const result = await callAsync("pickSave", {name: options.defaultPath || "export.json"});
    return result ? {canceled: false, filePath: result} : {canceled: true};
  },
  async showOpenDialog() {
    const result = await callAsync("pickOpen", {});
    return result ? {canceled: false, filePaths: [result]} : {canceled: true, filePaths: []};
  },
  async showMessageBox(options = {}) { alert([options.message, options.detail].filter(Boolean).join("\n\n")); return {response: 0}; },
  showErrorBox(title, content) { alert(`${title}\n\n${content}`); }
};

const safeStorage = {
  isEncryptionAvailable: () => call("ksAvailable"),
  encryptString: text => Buffer.from(call("ksEncrypt", String(text)), "base64"),
  decryptString: buffer => call("ksDecrypt", Buffer.from(buffer).toString("base64"))
};

const session = { fromPartition: () => { throw new Error("Not available on Android"); } };

module.exports = {app, BrowserWindow, ipcMain, ipcRenderer, contextBridge, dialog, Menu, shell, safeStorage, session};

"use strict";
// Preload for the official HaoPlay login window (sandboxed, context-isolated).
// It only provides the globals the official SDK page expects and forwards the login result.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("AppId", 2088100);
contextBridge.exposeInMainWorld("Language", "cn");
contextBridge.exposeInMainWorld("VCode", "");
contextBridge.exposeInMainWorld("GUID", "");
contextBridge.exposeInMainWorld("OnInited", () => ipcRenderer.send("official-login-ready"));
contextBridge.exposeInMainWorld("HPSDKLoginSuccess", result => ipcRenderer.send("official-login-result", String(result)));

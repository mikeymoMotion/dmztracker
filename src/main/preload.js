'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  init: () => ipcRenderer.invoke('init'),
  saveState: (s) => ipcRenderer.invoke('save-state', s),
  scanCapture: () => ipcRenderer.invoke('scan-capture'),
  scanBytes: (bytes, source) => ipcRenderer.invoke('scan-bytes', { bytes, source }),
  scanFile: (p) => ipcRenderer.invoke('scan-file', p),
  notify: (title, body) => ipcRenderer.invoke('notify', { title, body }),
  exportState: () => ipcRenderer.invoke('export-state'),
  importState: () => ipcRenderer.invoke('import-state'),
  openDataFolder: () => ipcRenderer.invoke('open-data-folder'),
  teachIcon: (icon) => ipcRenderer.invoke('teach-icon', icon),
  resetStashRead: () => ipcRenderer.invoke('reset-stash-read'),
  openLog: () => ipcRenderer.invoke('open-log'),
  lastWatch: () => ipcRenderer.invoke('last-watch'),
  onWatchStatus: (fn) => ipcRenderer.on('watch-status', (_e, s) => fn(s)),
  onScanResult: (fn) => ipcRenderer.on('scan-result', (_e, r) => fn(r)),
  onScanStatus: (fn) => ipcRenderer.on('scan-status', (_e, s) => fn(s)),
});

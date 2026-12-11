const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('livedeck', {
  copy: text => ipcRenderer.invoke('copy', text),
  openDataFolder: () => ipcRenderer.invoke('open-data-folder'),
  openMediaFolder: () => ipcRenderer.invoke('open-media-folder'),
  showFile: file => ipcRenderer.invoke('show-file', file),
  version: () => ipcRenderer.invoke('version'),
  recorder: (cmd, arg) => ipcRenderer.invoke('recorder', cmd, arg),
});

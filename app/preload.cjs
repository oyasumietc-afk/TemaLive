const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('livedeck', {
  copy: text => ipcRenderer.invoke('copy', text),
  openDataFolder: () => ipcRenderer.invoke('open-data-folder'),
  openMediaFolder: () => ipcRenderer.invoke('open-media-folder'),
  showFile: file => ipcRenderer.invoke('show-file', file),
  restart: () => ipcRenderer.invoke('restart'),
  chooseProfile: mode => ipcRenderer.invoke('choose-profile', mode),
  closeWithoutSaving: () => ipcRenderer.invoke('close-without-saving'),
  version: () => ipcRenderer.invoke('version'),
  recorder: (cmd, arg) => ipcRenderer.invoke('recorder', cmd, arg),
});

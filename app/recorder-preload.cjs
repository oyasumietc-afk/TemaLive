// 録画用ウィンドウ（public/recorder.html）とアプリ本体の連絡口
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('recHost', {
  state: patch => ipcRenderer.invoke('rec:state', patch),
  rect: () => ipcRenderer.invoke('rec:rect'),
  save: (kind, seconds, data, id) => ipcRenderer.invoke('rec:save', { kind, seconds, data, id }),
  onCommand: cb => ipcRenderer.on('rec:cmd', (e, msg) => cb(msg)),
});

const { app, BrowserWindow, ipcMain, shell, clipboard, dialog, session } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { GiftNameCollector } = require('./giftnames.cjs');
const { ViewerRecorder } = require('./recorder.cjs');

const PORT = Number(process.env.LIVEDECK_PORT) || 21213;
let local, win, collector, recorder, quitting = false;

if (process.env.LIVEDECK_TEST_DATA) app.setPath('userData', path.resolve(process.env.LIVEDECK_TEST_DATA));
else {
  // 0.9.0 までの名前は LiveDeck。その保存先（%APPDATA%\LiveDeck）に記録があれば、移さずにそのまま使い続ける
  const fs = require('node:fs');
  const oldDir = path.join(app.getPath('appData'), 'LiveDeck');
  if (!fs.existsSync(path.join(app.getPath('userData'), 'data')) && fs.existsSync(path.join(oldDir, 'data'))) app.setPath('userData', oldDir);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    const { createServer } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'server.mjs')).href);
    const dataDir = path.join(app.getPath('userData'), 'data');
    try {
      local = await createServer({ dir: dataDir, port: PORT });
    } catch (error) {
      const msg = error && error.code === 'EADDRINUSE'
        ? `ポート ${PORT} が他のアプリで使われているため起動できません。\nTemaLiveが既に起動していないか、タスクマネージャーで確認してください。`
        : `起動できませんでした。\n${error && error.message}`;
      dialog.showErrorBox('TemaLive を起動できません', msg);
      app.quit();
      return;
    }
    collector = new GiftNameCollector(local.engine);
    recorder = new ViewerRecorder({ engine: local.engine, dataDir: local.store.dir, publicUrl: local.url });
    const origin = new URL(local.url).origin;
    const sameOrigin = url => { try { return new URL(url).origin === origin; } catch { return false; } };

    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));

    win = new BrowserWindow({
      width: 1360, height: 900, minWidth: 960, minHeight: 640, backgroundColor: '#14121c', title: 'TemaLive', show: false,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.removeMenu();
    win.webContents.on('will-navigate', (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (sameOrigin(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 700, height: 500, autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
      if (/^https:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    const trusted = e => { if (!sameOrigin(e.senderFrame?.url ?? '')) throw new Error('UNTRUSTED'); };
    ipcMain.handle('copy', (e, text) => { trusted(e); clipboard.writeText(String(text).slice(0, 2000)); return true; });
    ipcMain.handle('open-data-folder', e => { trusted(e); return shell.openPath(local.store.dir); });
    ipcMain.handle('open-media-folder', e => { trusted(e); return shell.openPath(path.join(local.store.dir, 'media')); });
    ipcMain.handle('show-file', (e, file) => { trusted(e); const f = path.resolve(String(file)); if (f.startsWith(path.resolve(local.store.dir))) shell.showItemInFolder(f); return true; });
    ipcMain.handle('version', e => { trusted(e); return app.getVersion(); });
    ipcMain.handle('recorder', (e, cmd, arg) => { trusted(e); return recorder.command(String(cmd), arg); });

    win.once('ready-to-show', () => win.show());
    await win.loadURL(local.url);
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (local && !quitting) {
      event.preventDefault();
      quitting = true;
      try { collector?.close(); } catch {}
      try { recorder?.close(); } catch {}
      local.close().catch(() => {}).finally(() => app.quit());
    }
  });
}

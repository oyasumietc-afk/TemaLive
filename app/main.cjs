const { app, BrowserWindow, ipcMain, shell, clipboard, dialog, session } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { GiftNameCollector } = require('./giftnames.cjs');
const { ViewerRecorder } = require('./recorder.cjs');

const PORT = Number(process.env.LIVEDECK_PORT) || 21213;
let local, win, collector, recorder, quitting = false, closed = false, restarting = false, loading = false, skipSave = () => {};

if (process.env.LIVEDECK_TEST_DATA) app.setPath('userData', path.resolve(process.env.LIVEDECK_TEST_DATA));
else {
  // 0.9.0 までの名前は LiveDeck。その保存先（%APPDATA%\LiveDeck）に記録があれば、移さずにそのまま使い続ける
  const fs = require('node:fs');
  const oldDir = path.join(app.getPath('appData'), 'LiveDeck');
  if (!fs.existsSync(path.join(app.getPath('userData'), 'data')) && fs.existsSync(path.join(oldDir, 'data'))) app.setPath('userData', oldDir);
}

// ギフト画像を表示する大きさまで縮めて PNG にする（縮められない形式なら null で、元の画像を使う）
function shrinkImage(buf, size) {
  const { nativeImage } = require('electron');
  const img = nativeImage.createFromBuffer(buf);
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  if (!width || !height) return null;
  const k = Math.min(1, size / Math.max(width, height));
  const out = k < 1 ? img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'best' }) : img;
  return out.toPNG();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    const { createServer } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'server.mjs')).href);
    // 前回の更新でダウンロードしたインストーラーを片付ける（まだ使われていれば消せないので、そのときは次回）
    try { require('node:fs').rmSync(path.join(app.getPath('temp'), 'TemaLive-update'), { recursive: true, force: true }); } catch {}
    const dataDir = path.join(app.getPath('userData'), 'data');
    // プロファイルの読み込みに時間がかかるときは、読み込んでいることを知らせる小さな窓を出す
    let splash = null, splashTimer = null;
    const onLoading = on => {
      clearTimeout(splashTimer);
      if (!on) { const s = splash; splash = null; loading = false; if (s) setImmediate(() => s.destroy()); return; }
      loading = true;
      splashTimer = setTimeout(() => {
        splash = new BrowserWindow({ width: 420, height: 130, frame: false, resizable: false, backgroundColor: '#14121c', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
        splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#14121c;color:#fff;font:15px sans-serif">プロファイルを読み込んでいます…</body>'));
      }, 800);
    };
    try {
      // 確認用：テストのデータで動かすときだけ、古い版のふりをして更新の流れを試せる
      const testVersion = process.env.LIVEDECK_TEST_DATA && process.env.LIVEDECK_TEST_VERSION;
      local = await createServer({ dir: dataDir, port: PORT, onUpdate: u => askUpdate(u), resizeImage: shrinkImage, onLoading, ...(testVersion ? { appVersion: testVersion } : {}) });
    } catch (error) {
      const msg = error && error.code === 'EADDRINUSE'
        ? `ポート ${PORT} が他のアプリで使われているため起動できません。\nTemaLiveが既に起動していないか、タスクマネージャーで確認してください。`
        : `起動できませんでした。\n${error && error.message}`;
      dialog.showErrorBox('TemaLive を起動できません', msg);
      app.quit();
      return;
    }
    collector = new GiftNameCollector(local.engine);
    recorder = new ViewerRecorder({ engine: local.engine, clips: local.clips, dataDir: local.store.dir, publicUrl: local.url });
    const origin = new URL(local.url).origin;
    const sameOrigin = url => { try { return new URL(url).origin === origin; } catch { return false; } };

    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));

    win = new BrowserWindow({
      width: 1360, height: 900, minWidth: 960, minHeight: 640, backgroundColor: '#14121c', title: 'TemaLive', show: false,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.removeMenu();
    // 本体の窓を閉じたら、ほかの窓（ギフト名を集める隠れた窓・視聴画面・プレビュー）が残っていても必ず終える
    win.on('closed', () => { win = null; app.quit(); });
    // プロファイルのファイルへ書き戻す間は、窓を出したままにして進み具合を見せる
    win.on('close', e => { if (!closed && local.profile.linked) { e.preventDefault(); app.quit(); } });
    win.webContents.on('will-navigate', (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (sameOrigin(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 700, height: 500, autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
      if (/^https:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    const trusted = e => { if (!sameOrigin(e.senderFrame?.url ?? '')) throw new Error('UNTRUSTED'); };
    ipcMain.handle('copy', (e, text) => { trusted(e); clipboard.writeText(String(text).slice(0, 50000)); return true; });
    ipcMain.handle('open-data-folder', e => { trusted(e); return shell.openPath(local.store.dir); });
    ipcMain.handle('open-media-folder', e => { trusted(e); return shell.openPath(path.join(local.store.dir, 'media')); });
    ipcMain.handle('show-file', (e, file) => { trusted(e); const f = path.resolve(String(file)); if (f.startsWith(path.resolve(local.store.dir))) shell.showItemInFolder(f); return true; });
    ipcMain.handle('restart', e => { trusted(e); restarting = true; app.relaunch(); app.quit(); });   // 入れ替えたデータで開き直す
    ipcMain.handle('close-without-saving', e => { trusted(e); skipSave(); });
    ipcMain.handle('choose-profile', async (e, mode) => {
      trusted(e);
      if (process.env.LIVEDECK_TEST_DATA && process.env.LIVEDECK_TEST_PROFILE) return process.env.LIVEDECK_TEST_PROFILE;   // 確認用
      const filters = [{ name: 'TemaLive のプロファイル', extensions: ['temalive'] }];
      if (mode === 'create') { const r = await dialog.showSaveDialog(win, { title: 'プロファイルのファイルを置く場所を選ぶ', defaultPath: 'TemaLiveプロファイル.temalive', filters }); return r.canceled ? null : r.filePath; }
      const r = await dialog.showOpenDialog(win, { title: 'プロファイルのファイルを選ぶ', filters, properties: ['openFile'] });
      return r.canceled ? null : r.filePaths[0];
    });
    ipcMain.handle('version', e => { trusted(e); return app.getVersion(); });
    ipcMain.handle('recorder', (e, cmd, arg) => { trusted(e); return recorder.command(String(cmd), arg); });

    win.once('ready-to-show', () => win.show());
    await win.loadURL(local.url);
  });

  // ===== 起動したときの「最新版があります」 =====
  // アプリを開いて最初に見つかったときだけ聞く（配信中に急に出ないよう、そのあとの定期確認では聞かない。左下のリンクは出る）
  let asked = false;
  async function askUpdate(u) {
    if (asked || u?.state !== 'available' || !win || win.isDestroyed()) return;
    asked = true;
    if (!win.isVisible()) await new Promise(r => win.once('show', r));
    const { response } = await dialog.showMessageBox(win, {
      type: 'info', title: 'TemaLive', noLink: true, defaultId: 0, cancelId: 1,
      buttons: ['いま更新する', 'あとで更新する'],
      message: '最新版があります。更新しますか？',
      detail: `いまの版：${u.version}\n新しい版：${u.latest}\n\n「いま更新する」を押すと、新しい版をダウンロードして入れ替え、終わったら自動で開き直します。設定や記録はそのまま残ります。`,
    });
    if (response !== 0) return;
    if (!u.installer) { shell.openExternal(u.url); return; }   // インストーラーが見つからないときはダウンロードのページを開く
    await runUpdate(u);
  }

  async function runUpdate(u) {
    const { downloadInstaller } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'update.mjs')).href);
    const send = (state, percent = 0) => { try { local.engine.broadcast({ kind: 'updateProgress', state, percent, latest: u.latest }); } catch {} };
    let last = -1;
    try {
      send('downloading', 0);
      const file = await downloadInstaller(u.installer, path.join(app.getPath('temp'), 'TemaLive-update'), {
        onProgress: p => { const pc = Math.floor(p * 100); if (pc !== last) { last = pc; win?.setProgressBar(p); send('downloading', pc); } },
      });
      win?.setProgressBar(-1);
      send('installing', 100);
      if (local.profile.linked) await local.profile.save().catch(() => {});   // 入れ替えが始まる前に書き戻す（できなくても、このパソコンには残っている）
      // 表示なしで入れ替えて（/S）、終わったら新しい版を開く（--force-run）。前と同じ場所に入る
      const { spawn } = require('node:child_process');
      spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => app.quit(), 500);
    } catch (error) {
      win?.setProgressBar(-1);
      send('failed');
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', title: 'TemaLive', noLink: true, defaultId: 0, cancelId: 1, buttons: ['ダウンロードのページを開く', '閉じる'],
        message: '更新できませんでした',
        detail: `インターネットの接続を確かめて、あとでもう一度試してください。ダウンロードのページから入れることもできます。\n（${error?.message ?? error}）`,
      });
      if (response === 0) shell.openExternal(u.url);
    }
  }

  // プロファイルのファイルへ書き戻してから終わる。できなかったら、もう一度試すか、そのまま閉じるかを聞く
  async function saveProfile() {
    if (!local.profile.linked) return;
    for (;;) {
      const r = await Promise.race([local.profile.finish(), new Promise(ok => { skipSave = () => ok({ ok: true }); })]);
      if (r.ok || restarting || !win || win.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', title: 'TemaLive', noLink: true, defaultId: 0, cancelId: r.conflict ? 0 : 1, buttons: r.conflict ? ['閉じる'] : ['もう一度試す', 'このまま閉じる'],
        message: r.conflict ? 'プロファイルのファイルが、ほかのところで先に更新されています' : 'プロファイルのファイルに保存できませんでした',
        detail: r.conflict ? '勝手に上書きしないよう、保存せずに閉じます。このパソコンのデータは残っています。次に開いたときに、どちらを使うか選べます。'
          : `${r.message}。\n\nこのまま閉じても、このパソコンのデータは残っています。次に TemaLive を開いて閉じるときに、もう一度保存します。それまでは、別のパソコンで使わないでください。`,
      });
      if (r.conflict || response !== 0) return;
    }
  }

  // 読み込みの小さな窓だけを閉じたときは、終わらせない
  app.on('window-all-closed', () => { if (!loading && local) app.quit(); });
  app.on('before-quit', event => {
    // 後片付け（記録を閉じるなど）が済むまでは終わらせない。片付けで窓が閉じて、もう一度ここへ来ても待つ
    if (!local || closed) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    try { collector?.close(); } catch {}
    try { recorder?.close(); } catch {}
    // 万一片付けが止まっても、見えないまま残らないようにする
    saveProfile().catch(() => {}).then(() => Promise.race([local.close(), new Promise(r => setTimeout(r, 8000))])).catch(() => {}).finally(() => { closed = true; app.quit(); });
  });
}

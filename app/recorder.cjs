// ギフト演出の録画。
// TikTokの録画・アーカイブにはギフトの演出が映らないため、PCで見たときの視聴画面（TikTok公式のライブ画面）を
// TemaLive の別ウィンドウで開き、そのウィンドウの映像と音を録る。
//   ・今から○分：ボタンを押してから録る
//   ・さかのぼり：準備をオンにしている間、直近の数分をメモリにため続け、ボタンで○分前からを保存する
//   ・高額ギフトの自動録画：視聴画面を開いている間、直近をため続け、高額ギフトの前後を切り出す（いつ・どれだけは src/clips.mjs が決める）
// 録画そのもの（映像の取り込み・圧縮・MP4化）は見えない録画用ウィンドウ（public/recorder.html）が行い、
// ここはウィンドウの管理と、ファイルの保存、ダッシュボードへの状態の通知を受け持つ。
const { BrowserWindow, session, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// 視聴画面のうち、配信の映像の枠（ギフトの演出が重なる所）の位置
const PLAYER_RECT = `(() => {
  const vids = [...document.querySelectorAll('video')].map(v => [v, v.getBoundingClientRect()])
    .filter(([, r]) => r.width > 120 && r.height > 120).sort((a, b) => b[1].width * b[1].height - a[1].width * a[1].height);
  if (!vids.length) return null;
  const [video] = vids[0];
  // 映像は枠より大きく描かれて切り取られていることがあるので、実際に見えている部分を求める
  let L = 0, T = 0, R = innerWidth, B = innerHeight;
  const clip = q => { L = Math.max(L, q.left); T = Math.max(T, q.top); R = Math.min(R, q.right); B = Math.min(B, q.bottom); };
  clip(video.getBoundingClientRect());
  for (let p = video.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflow !== 'visible') clip(p.getBoundingClientRect());
  // 映像の枠（ギフトの演出が重なる所）まで広げる。コメント欄・入力欄・横の一覧を含む所までは広げない
  const w0 = R - L, h0 = B - T;
  for (let p = video.parentElement; p && p !== document.body; p = p.parentElement) {
    const q = p.getBoundingClientRect();
    if (q.width > w0 * 1.3 + 40 || q.height > h0 * 1.3 + 40 || p.querySelector('textarea, input, [contenteditable="true"]')) break;
    L = Math.min(L, q.left); T = Math.min(T, q.top); R = Math.max(R, q.right); B = Math.max(B, q.bottom);
  }
  L = Math.max(0, L); T = Math.max(0, T); R = Math.min(innerWidth, R); B = Math.min(innerHeight, B);
  return R - L > 16 && B - T > 16 ? { x: L, y: T, w: R - L, h: B - T, vw: innerWidth, vh: innerHeight } : null;
})()`;

const LENGTHS = [30, 60, 120, 180, 300];
const MAX_PRE = 60;   // 自動録画でギフトの前にさかのぼる最長の秒数（src/clips.mjs の CLIP_TIERS と合わせる）
const stamp = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;

class ViewerRecorder {
  constructor({ engine, clips = null, dataDir, publicUrl }) {
    this.engine = engine; this.clips = clips;
    this.dir = path.join(dataDir, 'recordings');
    this.url = publicUrl;
    this.viewer = null; this.rec = null; this.recReady = null;
    const saved = engine.store.get('recorder', {}) ?? {};
    this.prefs = { length: LENGTHS.includes(saved.length) ? saved.length : 120 };
    this.st = { viewer: false, account: '', armed: false, capturing: false, buffered: 0, recording: null, saving: false, error: '', files: [] };

    // 視聴画面はログイン状態を残せる専用のセッション（ほかと共有しない）
    this.viewSes = session.fromPartition('persist:livedeck-viewer');
    this.viewSes.setPermissionRequestHandler((wc, p, cb) => cb(false));
    // TikTokの裏方の仕組み（service worker）は、ウィンドウを閉じても動き続けてメモリを使うので読み込ませない
    this.viewSes.webRequest.onBeforeRequest({ urls: ['*://*.tiktok.com/sw.js*'] }, (d, cb) => cb({ cancel: true }));
    this.viewSes.clearStorageData({ storages: ['serviceworkers'] }).catch(() => {});
    // 録画用ウィンドウが「画面の取り込み」を求めたら、視聴画面だけを渡す
    this.recSes = session.fromPartition('livedeck-recorder');
    // 録画用ウィンドウには「画面の取り込み」だけを許す（取り込める先は下の handler で視聴画面に限る）
    const isRec = wc => !!this.rec && !this.rec.isDestroyed() && wc === this.rec.webContents;
    this.recSes.setPermissionRequestHandler((wc, p, cb) => cb(isRec(wc) && (p === 'display-capture' || p === 'media')));
    this.recSes.setPermissionCheckHandler((wc, p) => isRec(wc) && (p === 'display-capture' || p === 'media'));
    this.recSes.setDisplayMediaRequestHandler((req, cb) => {
      if (!this.rec || this.rec.isDestroyed() || req.frame !== this.rec.webContents.mainFrame || !this.viewer || this.viewer.isDestroyed()) return cb({});
      const frame = this.viewer.webContents.mainFrame;
      cb(req.audioRequested ? { video: frame, audio: frame } : { video: frame });
    });

    const fromRec = e => this.rec && !this.rec.isDestroyed() && e.sender === this.rec.webContents;
    ipcMain.handle('rec:state', (e, patch) => {
      if (!fromRec(e)) return;
      const was = this.st.capturing;
      this.#set(patch ?? {});
      if (typeof patch?.capturing === 'boolean' && patch.capturing !== was) this.#audio(patch.capturing);
      if (typeof patch?.capturing === 'boolean') this.clips?.setRecorder({ ready: patch.capturing && !!this.clips?.prefs.auto });
    });
    ipcMain.handle('rec:rect', async e => {
      if (!fromRec(e)) return null;
      if (!this.viewer || this.viewer.isDestroyed()) return null;
      try { return await this.viewer.webContents.executeJavaScript(PLAYER_RECT, true); } catch { return null; }
    });
    ipcMain.handle('rec:save', async (e, { kind, seconds, data, id }) => {
      if (!fromRec(e)) return null;
      const buf = Buffer.from(data);
      if (kind === 'clip') return this.clips ? this.clips.saved(String(id), buf, seconds) : null;
      if (!buf.length) throw new Error('録画が空でした');
      await fs.promises.mkdir(this.dir, { recursive: true });
      const name = `ギフト演出_${stamp(new Date())}_${kind === 'back' ? 'さかのぼり' : '録画'}${Math.round(seconds)}秒.mp4`;
      const file = path.join(this.dir, name);
      await fs.promises.writeFile(file, buf);
      this.st.files = [{ name, file, at: Date.now(), seconds: Math.round(seconds), size: buf.length }, ...this.st.files].slice(0, 10);
      this.engine.log('info', `ギフト演出の録画を保存しました：${name}`);
      this.#emit();
      return file;
    });

    // 高額ギフトの自動録画
    if (clips) {
      clips.setRecorder({ available: true, ready: false });
      clips.on('capture', c => { this.#toRec({ cmd: 'clip', ...c }); });
      clips.on('prefs', () => this.#syncAuto());
      clips.on('kept', f => { this.st.files = [f, ...this.st.files].slice(0, 10); this.#emit(); });
    }
  }
  // 自動録画がオンで視聴画面が開いていれば、直近の映像をため続ける
  #syncAuto() {
    const on = !!this.clips?.prefs.auto && !!this.viewer && !this.viewer.isDestroyed();
    if (!on && !this.rec) { this.clips?.setRecorder({ ready: false }); return; }
    this.#toRec({ cmd: 'auto', on, pre: MAX_PRE });
    if (!on) this.clips?.setRecorder({ ready: false });
  }
  async #toRec(msg) {
    if (!this.viewer || this.viewer.isDestroyed()) return;
    try { const rec = await this.#recorder(); rec.webContents.send('rec:cmd', msg); } catch {}
  }

  view() {
    return { ...this.st, prefs: this.prefs, lengths: LENGTHS, available: true };
  }
  // 視聴画面の音：録画していない間はPCから鳴らさない（配信に入らないように）。
  // 録画中は取り込みの仕組みがPCでの再生を止めるので、ここで消音を外し、TikTokの再生も音ありにする（初めは消音で始まるため）
  #audio(on) {
    clearInterval(this.unmuteTimer); this.unmuteTimer = null;
    if (!this.viewer || this.viewer.isDestroyed()) return;
    const wc = this.viewer.webContents;
    wc.setAudioMuted(!on);
    if (!on) return;
    const unmute = () => { if (!wc.isDestroyed()) wc.executeJavaScript("for (const v of document.querySelectorAll('video')) { v.muted = false; if (v.volume < 1) v.volume = 1; }", true).catch(() => {}); };
    unmute(); this.unmuteTimer = setInterval(unmute, 3000);
  }
  #set(patch) { Object.assign(this.st, patch); this.#emit(); }
  #emit() { this.engine.broadcast({ kind: 'recorder', recorder: this.view() }); }

  async command(cmd, arg) {
    switch (cmd) {
      case 'state': return this.view();
      case 'open': return this.#openViewer(String(arg ?? '').replace(/^@/, '').trim() || this.engine.status.user || this.engine.settings.account);
      case 'close': this.#closeViewer(); return this.view();
      case 'prefs': {
        if (LENGTHS.includes(Number(arg?.length))) this.prefs.length = Number(arg.length);
        this.engine.store.set('recorder', this.prefs);
        this.#emit();
        return this.view();
      }
      case 'arm': case 'record': case 'stop': case 'saveBack': {
        if (!this.viewer || this.viewer.isDestroyed()) throw new Error('先に「視聴画面を開く」を押してください');
        const rec = await this.#recorder();
        rec.webContents.send('rec:cmd', { cmd, on: !!arg, seconds: this.prefs.length });
        if (cmd === 'arm' && this.clips?.prefs.auto) rec.webContents.send('rec:cmd', { cmd: 'auto', on: true, pre: MAX_PRE });
        return this.view();
      }
      case 'folder': await fs.promises.mkdir(this.dir, { recursive: true }); return shell.openPath(this.dir);
      case 'show': { const f = this.st.files.find(x => x.name === arg); if (f) shell.showItemInFolder(f.file); return true; }
      default: throw new Error('不明な操作です');
    }
  }

  #openViewer(account) {
    if (!account) throw new Error('TikTokのユーザーIDを入れてください');
    if (this.viewer && !this.viewer.isDestroyed()) {
      if (this.st.account !== account) { this.viewer.loadURL(this.#liveUrl(account)).catch(() => {}); this.#set({ account }); }
      this.viewer.show(); this.viewer.focus();
      return this.view();
    }
    this.viewer = new BrowserWindow({
      width: 1280, height: 820, title: `TikTok 視聴画面（TemaLive・ギフト演出の録画用）@${account}`, autoHideMenuBar: true, backgroundColor: '#000000',
      webPreferences: { session: this.viewSes, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.viewer.on('page-title-updated', e => e.preventDefault());
    this.viewer.webContents.setAudioMuted(true);
    this.viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.viewer.on('closed', () => {
      this.viewer = null; clearInterval(this.unmuteTimer);
      if (this.rec && !this.rec.isDestroyed()) {
        // 録画用ウィンドウも片付けてメモリを返す（次に使うときにまた作る）
        const rec = this.rec; rec.webContents.send('rec:cmd', { cmd: 'shutdown' });
        setTimeout(() => { if (!rec.isDestroyed()) rec.destroy(); }, 1500);
      }
      this.#set({ viewer: false, armed: false, capturing: false, buffered: 0, recording: null });
      this.clips?.setRecorder({ ready: false });
    });
    this.viewer.loadURL(this.#liveUrl(account)).catch(() => {});
    this.#set({ viewer: true, account, error: '' });
    this.#syncAuto();
    return this.view();
  }
  #liveUrl(account) { return `https://www.tiktok.com/@${encodeURIComponent(account)}/live?lang=ja-JP`; }
  #closeViewer() { if (this.viewer && !this.viewer.isDestroyed()) this.viewer.close(); }

  #recorder() {
    if (this.rec && !this.rec.isDestroyed()) return this.recReady;
    this.rec = new BrowserWindow({
      show: false, width: 400, height: 300,
      webPreferences: { session: this.recSes, preload: path.join(__dirname, 'recorder-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.rec.on('closed', () => { this.rec = null; this.recReady = null; });
    this.rec.webContents.on('console-message', e => { const m = String(e?.message ?? ''); if (/^\[rec\]/.test(m)) console.log(m); });
    const win = this.rec;
    this.recReady = win.loadURL(new URL('recorder.html', this.url).href).then(() => win);
    return this.recReady;
  }

  close() {
    this.#closeViewer();
    if (this.rec && !this.rec.isDestroyed()) this.rec.destroy();
    for (const ch of ['rec:state', 'rec:rect', 'rec:save']) ipcMain.removeHandler(ch);
  }
}

module.exports = { ViewerRecorder, PLAYER_RECT };

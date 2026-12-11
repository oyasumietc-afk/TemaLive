// ギフトの日本語名を、TikTok公式のライブ画面（日本語表示・ログインなし）から集める。
// TemaLive が受け取る通知ではギフト名が英語で届くため、公式画面のコメント欄に表示された
// 「〇〇が フィンガーハート を2個送りました」の名前と、その横のギフト画像のファイル名を読み、
// 画像のファイル名で記録済みのギフトと突き合わせる（突き合わせは engine.harvestGiftNames）。
// 画面に表示された内容を読むだけで、TikTokへの問い合わせは公式画面そのものが行うものに限る。
const { BrowserWindow, session } = require('electron');

// 公式画面の中で実行して、表示中のギフトの名前と画像のファイル名を返す
const SCAN = `(() => {
  const out = [];
  for (const n of document.querySelectorAll('[data-index]')) {
    const t = n.innerText || '';
    const m = t.match(/(?:^|\\n)が\\n([^\\n]{1,40})\\nを(?:[\\d,]+個)?送りました/);
    if (!m) continue;
    const img = [...n.querySelectorAll('img')].reverse().find(i => /webcast/.test(i.src) && /[0-9a-f]{32}/.test(i.src.split('/').pop()) && !/badge|gifter/.test(i.src));
    if (!img) continue;
    out.push({ hash: img.src.split('/').pop().match(/[0-9a-f]{32}/)[0], name: m[1].trim() });
  }
  return out;
})()`;

// 映像・音声は読み込まない（通信を減らすため）
const MEDIA = /\.(flv|m3u8|ts|mp4|m4s)(\?|$)|pull-[^/]*\.tiktokcdn|\/stage\/stream-|live_stream|stream-[^/]*\.tiktokcdn/i;

class GiftNameCollector {
  constructor(engine) {
    this.engine = engine;
    this.win = null; this.account = ''; this.seen = new Set(); this.timer = null; this.reloadTimer = null;
    this.ses = session.fromPartition('livedeck-giftnames'); // ほかと共有しない、保存しないセッション
    this.ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: MEDIA.test(d.url) || d.resourceType === 'media' }));
    this.ses.setPermissionRequestHandler((wc, p, cb) => cb(false));
    this.onBroadcast = msg => { if (msg.kind === 'status' || msg.kind === 'giftNameCollect') this.sync(); };
    engine.on('broadcast', this.onBroadcast);
    this.sync();
  }

  want() {
    const s = this.engine.settings, st = this.engine.status;
    return s.collectGiftNames && st.state === 'live' && st.user ? st.user : '';
  }

  sync() {
    const account = this.want();
    if (account && account === this.account && this.win) return;
    this.stop();
    if (account) this.start(account);
  }

  start(account) {
    this.account = account;
    this.win = new BrowserWindow({
      show: false, width: 1280, height: 900,
      webPreferences: { session: this.ses, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, images: true },
    });
    this.win.webContents.setAudioMuted(true);
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win.on('closed', () => { this.win = null; });
    this.win.loadURL(`https://www.tiktok.com/@${encodeURIComponent(account)}/live?lang=ja-JP`).catch(() => {});
    this.timer = setInterval(() => this.scan(), 3000);
    // 画面を長く開いていると重くなるので、30分ごとに開き直す
    this.reloadTimer = setInterval(() => { try { this.win?.webContents.reload(); } catch {} }, 30 * 60 * 1000);
    this.engine.log?.('info', 'ギフトの日本語名を集め始めました');
  }

  async scan() {
    if (!this.win || this.win.isDestroyed()) return;
    let items;
    try { items = await this.win.webContents.executeJavaScript(SCAN, true); } catch { return; }
    const fresh = (Array.isArray(items) ? items : []).filter(i => i && /^[0-9a-f]{32}$/.test(i.hash) && typeof i.name === 'string' && !this.seen.has(i.hash + i.name));
    if (!fresh.length) return;
    for (const i of fresh) this.seen.add(i.hash + i.name);
    try { this.engine.harvestGiftNames(fresh); } catch {}
  }

  stop() {
    clearInterval(this.timer); clearInterval(this.reloadTimer); this.timer = this.reloadTimer = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null; this.account = '';
  }

  close() { this.stop(); this.engine.off('broadcast', this.onBroadcast); }
}

module.exports = { GiftNameCollector, SCAN };

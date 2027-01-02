// ローカルHTTPサーバー：管理画面・OBS用オーバーレイ・API・リアルタイム通知（WebSocket。更新前から開いたままの画面には SSE）
import http from 'node:http';
import { readFile, stat, readdir, mkdir, unlink, rename } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join, extname, resolve, basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store, SCHEMA_VERSION } from './db.mjs';
import { Engine } from './engine.mjs';
import { ObsClient } from './obs.mjs';
import { GOAL_METRICS } from './goals.mjs';
import { TRIGGER_EVENTS, ACTION_TYPES } from './triggers.mjs';
import { MEDIA_EXT, safeMediaName, exportBundle, importBundle } from './portable.mjs';
import { ProfileFile, startProfile } from './profile-file.mjs';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { createUpdateChecker } from './update.mjs';
import { createGiftIconCache } from './gifticons.mjs';
import { GiftClips, PENDING_NAME } from './clips.mjs';

const PKG = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')); } catch { return {}; } })();
const APP_VERSION = PKG.version ?? '';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
// 録画用ウィンドウが使うMP4の組み立て部品（node_modules から配る）
const VENDOR = { '/vendor/mp4-muxer.mjs': fileURLToPath(import.meta.resolve('mp4-muxer')) };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm', '.gif': 'image/gif', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const MAX_UPLOAD = 300 * 1024 * 1024;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 表計算ソフトの数式として実行されないようにする
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows, cols) => '﻿' + [cols.map(c => csvCell(c[1])).join(','), ...rows.map(r => cols.map(c => csvCell(typeof c[0] === 'function' ? c[0](r) : r[c[0]])).join(','))].join('\r\n');
const ts = ms => (ms ? new Date(ms).toLocaleString('ja-JP') : '');

const TEST_USERS = [['1001', 'さくら', 'sakura_test'], ['1002', 'ゆうと', 'yuto_test'], ['1003', 'みなみ', 'minami_test'], ['1004', 'Ken', 'ken_test'], ['1005', 'あおい', 'aoi_test']];

export async function createServer({ dir, port = 21213, host = '127.0.0.1', updateCheck = true, appVersion = APP_VERSION, onUpdate = () => {}, resizeImage = null, connectionFactory, onLoading = () => {} } = {}) {
  const start = await startProfile(dir, { schemaVersion: SCHEMA_VERSION, appVersion, onLoading });   // 記録を開く前に、プロファイルのファイルから最新のデータを読み込む
  const store = new Store(dir);
  const mediaDir = join(dir, 'media');
  const icons = createGiftIconCache({ dir: join(dir, 'gift-icons'), resize: resizeImage });
  await mkdir(mediaDir, { recursive: true });
  const obs = new ObsClient();
  const engine = new Engine({ store, obs, ...(connectionFactory ? { connectionFactory } : {}) });   // connectionFactory は試験用
  const clients = new Set();
  const clips = new GiftClips({ engine, dir: join(dir, 'recordings') });   // 高額ギフトの自動録画（録るのはアプリ版の録画の仕組み）
  const profile = new ProfileFile({ engine, mediaDir, start, schemaVersion: SCHEMA_VERSION, appVersion });
  const notice = start.notice;   // 起動したときに一度だけ出すお知らせ
  if (notice) engine.log(notice.ok ? 'info' : 'error', notice.text);
  let decoRank = false;   // 季節の演出に飾りランキングを出しているか

  engine.overlayClientCount = () => [...clients].filter(c => c.role === 'alerts').length;
  const send = (c, msg) => { try { if (c.ws) c.ws.send(JSON.stringify(msg)); else c.res.write(`data: ${JSON.stringify(msg)}\n\n`); } catch {} };
  const roleOf = url => { const r = url.searchParams.get('role'); return ['alerts', 'goal', 'feed', 'ranking', 'jar', 'deco'].includes(r) ? r : 'dashboard'; };
  const welcome = c => { clients.add(c); send(c, { kind: 'hello', status: engine.publicStatus(), goals: engine.goalViews(), counters: engine.counters, obs: obs.status(), ranking: engine.rankingView(), decoRank }); };
  engine.on('broadcast', msg => { for (const c of clients) if (c.role === 'dashboard' || ['goals', 'goalReached', 'alert', 'event', 'counters', 'ranking', 'jarReload', 'decoRank'].includes(msg.kind)) send(c, msg); });
  obs.on('status', s => engine.broadcast({ kind: 'obs', obs: s }));
  // 新しい版のお知らせ（配布先が決まっているときだけ、起動して少ししてから・6時間ごとに確かめる）
  const updates = createUpdateChecker({ version: appVersion, repo: PKG.temalive?.updateRepo, onChange: u => { engine.broadcast({ kind: 'update', update: u }); onUpdate(u); } });
  if (updateCheck) updates.start();
  if (engine.settings.obs.autoConnect) obs.connect({ url: engine.settings.obs.url, password: engine.settings.obs.password });

  const meta = { goalMetrics: GOAL_METRICS, triggerEvents: TRIGGER_EVENTS, actionTypes: ACTION_TYPES };
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  async function body(req, limit = 1e6) {
    let size = 0; const chunks = [];
    for await (const ch of req) { size += ch.length; if (size > limit) throw new HttpError(413, 'データが大きすぎます'); chunks.push(ch); }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'JSONの形式が正しくありません'); }
  }
  const json = (res, data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
  const csv = (res, name, content) => { res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` }); res.end(content); };

  // ファイルを流す。途中で読むのをやめられたら、ファイルも閉じる（開いたままだと、差し替えや削除ができない）
  const sendFile = (stream, res) => pipeline(stream, res).catch(() => {});
  async function serveFile(req, res, file, { download = false } = {}) {
    let st; try { st = await stat(file); } catch { throw new HttpError(404, 'ファイルがありません'); }
    if (!st.isFile()) throw new HttpError(404, 'ファイルがありません');
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
    if (download) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(file))}`;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
      start = Math.max(0, start); end = Math.min(st.size - 1, end);
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return sendFile(createReadStream(file, { start, end }), res);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    return sendFile(createReadStream(file), res);
  }


  function testPayload(b) {
    const pick = TEST_USERS[Math.floor(Math.random() * TEST_USERS.length)];
    const [uid, nick, handle] = b.nickname ? ['t-' + String(b.nickname).slice(0, 20), String(b.nickname).slice(0, 20), 'test'] : pick;
    const user = { id: uid, nickname: nick, displayId: handle };
    const common = { msgId: 'test-' + randomUUID() };
    switch (b.type) {
      case 'gift': {
        const coins = Math.max(0, Math.min(1e6, Number(b.coins) || 1));
        const name = String(b.giftName || 'バラ').slice(0, 40);
        // 実際に届いたことのあるギフト名なら、その画像とIDを使う（瓶の演出の確認用）
        const labelId = store.giftIdByLabel(name);
        const known = labelId ? store.db.prepare('SELECT * FROM gift_icons WHERE gift_id=?').get(labelId) ?? { gift_id: labelId } : store.giftIconByName(name);
        const id = String(b.giftId || known?.gift_id || 'test-' + name);
        return ['gift', { common, user, giftId: id, repeatCount: Math.max(1, Math.min(1000, Number(b.count) || 1)), repeatEnd: 1, groupId: '',
          gift: { id, name: known?.name || name, diamondCount: coins, type: 0, ...(known?.url ? { image: { urlList: [known.url] } } : {}), ...(b.random ? { isRandomGift: true } : {}) } }];
      }
      case 'like': return ['like', { common, user, count: Math.max(1, Math.min(10000, Number(b.count) || 15)) }];
      case 'follow': return ['follow', { common, user }];
      case 'share': return ['share', { common, user }];
      case 'member': return ['member', { common, user }];
      case 'chat': return ['chat', { common, user, content: String(b.comment || 'こんにちは！').slice(0, 200) }];
      case 'roomUser': return ['roomUser', { total: Math.max(0, Number(b.viewers) || 10) }];
      default: throw new HttpError(400, '不明なテスト種別です');
    }
  }

  // 再生中などで使われているファイルは、少し待ってやり直す。それでもだめなら、そのことを伝える
  async function whenFree(fn) {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        if (i >= 4) throw new HttpError(409, 'このファイルはいま使われています（再生中など）。再生が終わってから、もう一度試してください');
        await new Promise(r => setTimeout(r, 250));
      }
    }
  }

  async function api(req, res, url) {
    const p = url.pathname, m = req.method;
    const seg = p.split('/').slice(2); // ['sessions', id, ...]
    if (m !== 'GET' && m !== 'HEAD' && req.headers['x-livedeck'] !== '1') throw new HttpError(403, 'Forbidden');

    if (p === '/api/update' && m === 'GET') return json(res, updates.status());
    if (p === '/api/update/check' && m === 'POST') return json(res, await updates.check());
    if (p === '/api/state' && m === 'GET') return json(res, {
      status: engine.publicStatus(), settings: engine.publicSettings(), counters: engine.counters, recent: engine.recent,
      goals: engine.goalViews(), triggers: engine.triggers, obs: obs.status(), logs: engine.logs, meta, port, dataDir: dir, ranking: engine.rankingView(), decoRank, clips: clips.view(), version: APP_VERSION, notice, profileFile: profile.view(),
    });
    if (p === '/api/connect' && m === 'POST') { const b = await body(req); engine.connect(b.user); return json(res, { ok: true }); }
    if (p === '/api/disconnect' && m === 'POST') { engine.disconnect(); return json(res, { ok: true }); }
    if (p === '/api/test-session/end' && m === 'POST') { engine.endTestSession(); return json(res, { ok: true }); }
    if (p === '/api/test-event' && m === 'POST') { const b = await body(req); const [type, payload] = testPayload(b); engine.ingest(type, payload, { test: true, visitor: b.visitorType || null }); return json(res, { ok: true }); }
    if (p === '/api/settings' && m === 'POST') return json(res, engine.saveSettings(await body(req)));
    if (p === '/api/profiles' && m === 'GET') return json(res, engine.listProfiles());
    if (p === '/api/profile' && m === 'POST') { const b = await body(req); return json(res, { settings: engine.saveSettings({ account: String(b.account ?? '') }), goals: engine.goalViews(), triggers: engine.triggers }); }
    if (p === '/api/profile/copy' && m === 'POST') { const b = await body(req); return json(res, engine.copyProfile(String(b.from ?? ''), { goals: b.goals !== false, triggers: b.triggers !== false })); }
    if (p === '/api/goals' && m === 'PUT') return json(res, engine.setGoals((await body(req)).goals));
    if (seg[0] === 'goals' && seg[2] === 'adjust' && m === 'POST') { const b = await body(req); const r = engine.adjustGoal(seg[1], { delta: Number(b.delta), reset: !!b.reset }); if (!r) throw new HttpError(404, '目標がありません'); return json(res, r); }
    if (p === '/api/triggers' && m === 'PUT') return json(res, engine.setTriggers((await body(req)).triggers));
    if (seg[0] === 'triggers' && seg[2] === 'test' && m === 'POST') { if (!engine.testTrigger(seg[1])) throw new HttpError(404, 'トリガーがありません（先に保存してください）'); return json(res, { ok: true }); }
    if (p === '/api/queue/clear' && m === 'POST') { engine.runner.clear(); return json(res, { ok: true }); }
    // 季節の演出に「飾りランキング」を出す・消す（アプリを閉じるまで覚えておく）
    if (p === '/api/clips' && m === 'GET') return json(res, clips.view());
    if (p === '/api/clips/prefs' && m === 'POST') return json(res, clips.setPrefs(await body(req)));
    if (p === '/api/clips/review' && m === 'POST') return json(res, clips.setReview((await body(req)).open !== false));
    if (p === '/api/clips/keep' && m === 'POST') { const r = await clips.keep(String((await body(req)).id ?? '')); return json(res, { ok: true, name: r.name, clips: clips.view() }); }
    if (p === '/api/clips/discard' && m === 'POST') { await clips.discard(String((await body(req)).id ?? '')); return json(res, { ok: true, clips: clips.view() }); }
    if (p === '/api/deco/rank' && m === 'POST') { const b = await body(req); decoRank = b.show == null ? !decoRank : !!b.show; engine.broadcast({ kind: 'decoRank', show: decoRank }); return json(res, { show: decoRank }); }
    if (p === '/api/overlay/ended' && m === 'POST') { const b = await body(req); engine.runner.mediaEnded(String(b.playId ?? '')); return json(res, { ok: true }); }

    // OBS
    if (p === '/api/obs/connect' && m === 'POST') {
      const b = await body(req);
      engine.saveSettings({ obs: { url: b.url, password: typeof b.password === 'string' && b.password !== '' ? b.password : undefined, autoConnect: b.autoConnect } });
      if (b.clearPassword) engine.saveSettings({ obs: { password: '' } });
      obs.connect({ url: engine.settings.obs.url, password: engine.settings.obs.password });
      return json(res, { ok: true, settings: engine.publicSettings() });
    }
    if (p === '/api/obs/disconnect' && m === 'POST') { obs.disconnect(); return json(res, { ok: true }); }
    if (p === '/api/obs/scenes' && m === 'GET') return json(res, { scenes: await obs.scenes() });
    if (p === '/api/obs/items' && m === 'GET') return json(res, { items: await obs.sceneItems(url.searchParams.get('scene') ?? '') });
    if (p === '/api/obs/inputs' && m === 'GET') return json(res, { inputs: await obs.inputs() });

    // 記録
    if (p === '/api/sessions' && m === 'GET') return json(res, { sessions: store.listSessions({ limit: Math.min(500, Number(url.searchParams.get('limit')) || 100), offset: Number(url.searchParams.get('offset')) || 0, mode: url.searchParams.get('mode') || undefined, account: url.searchParams.get('account') || undefined }) });
    if (seg[0] === 'sessions' && seg[1]) {
      const id = seg[1];
      if (!seg[2] && m === 'GET') { const d = store.sessionDetail(id); if (!d) throw new HttpError(404, '記録がありません'); return json(res, d); }
      if (!seg[2] && m === 'DELETE') { if (engine.session?.id === id) throw new HttpError(409, '記録中の配信は削除できません'); store.deleteSession(id); engine.recordsChanged(); return json(res, { ok: true }); }
      if (seg[2] === 'title' && m === 'POST') { store.renameSession(id, (await body(req)).title); return json(res, { ok: true }); }
      if (seg[2] === 'events' && m === 'GET') return json(res, { events: store.sessionEvents(id, { type: url.searchParams.get('type') || undefined, userId: url.searchParams.get('user') || undefined, limit: Math.min(2000, Number(url.searchParams.get('limit')) || 300), offset: Number(url.searchParams.get('offset')) || 0 }) });
      if (seg[2] === 'listeners' && m === 'GET') { const d = store.sessionListeners(id); if (!d) throw new HttpError(404, '記録がありません'); return json(res, d); }
      if (seg[2] === 'listeners.csv' && m === 'GET') {
        const d = store.sessionListeners(id); if (!d) throw new HttpError(404, '記録がありません');
        const rows = d.listeners.sort((a, b) => b.coins - a.coins || b.likes - a.likes);
        return csv(res, `temalive-listeners-${d.session.account}-${new Date(d.session.started).toISOString().slice(0, 10)}.csv`, toCsv(rows, [
          ['nickname', '名前'], ['handle', '@ID'], ['userId', 'ユーザーID'], ['coins', 'コイン'], ['gifts', 'ギフト個数'], ['likes', 'いいね'], ['comments', 'コメント数'],
          [r => (r.follows ? 'フォロー' : ''), 'フォロー'], ['shares', 'シェア'], [r => (r.isNew ? '初見' : ''), '初見'], [r => ts(r.firstAt), '最初の反応'], [r => ts(r.lastAt), '最後の反応']]));
      }
      if (seg[2] === 'csv' && m === 'GET') {
        const s = store.session(id); if (!s) throw new HttpError(404, '記録がありません');
        const rows = store.sessionEvents(id, { limit: 1e7 }).reverse();
        return csv(res, `livedeck-${s.account}-${new Date(s.started).toISOString().slice(0, 10)}.csv`, toCsv(rows, [
          [r => ts(r.at), '日時'], ['type', '種類'], ['nickname', '名前'], ['user_id', 'ユーザーID'], ['gift_name', 'ギフト'], ['count', '個数・回数'], ['unit_coins', '単価コイン'], ['coins', 'コイン'], ['comment', 'コメント'], [r => (r.random > 0 ? 'ランダム' : ''), 'ランダムギフト'], ['memo', 'メモ'], [r => (r.test ? 'テスト' : ''), '備考']]));
      }
    }
    if (p === '/api/accounts' && m === 'GET') return json(res, { accounts: store.accounts() });
    if (p === '/api/listeners' && m === 'GET') {
      const q = url.searchParams;
      const rows = store.listListeners({ account: q.get('account') ?? '', q: q.get('q') ?? '', sort: q.get('sort') ?? 'coins', limit: Math.min(1000, Number(q.get('limit')) || 200), offset: Number(q.get('offset')) || 0 });
      // よく使うスタンプ（上位3つ）を付ける
      const byAccount = {};
      for (const r of rows) (byAccount[r.account] ??= []).push(r.user_id);
      for (const [acc, ids] of Object.entries(byAccount)) { const top = store.topEmotes(acc, ids); for (const r of rows) if (r.account === acc) r.topEmotes = top[r.user_id] ?? []; }
      return json(res, { listeners: rows });
    }
    if (p === '/api/listeners/csv' && m === 'GET') {
      const rows = store.listListeners({ account: url.searchParams.get('account') ?? '', limit: 1e7 });
      return csv(res, 'livedeck-listeners.csv', toCsv(rows, [['nickname', '名前'], ['handle', '@ID'], ['user_id', 'ユーザーID'], ['account', '配信アカウント'], ['coins', '累計コイン'], ['gifts', 'ギフト個数'], ['likes', 'いいね'], ['comments', 'コメント数'], ['sessions', '来訪配信数'], [r => ts(r.follow_since), 'フォローした日'], [r => ts(r.heart_since), 'ハートミーした日'], ['member_level', 'メンバーレベル'], ['gifter_level', 'ギフターレベル'], [r => ts(r.first_seen), '初来訪'], [r => ts(r.last_seen), '最終来訪'], ['note', 'メモ']]));
    }
    if (p === '/api/listeners/detail' && m === 'GET') { const d = store.listenerDetail(url.searchParams.get('account') ?? '', url.searchParams.get('user') ?? ''); if (!d) throw new HttpError(404, 'リスナーが見つかりません'); return json(res, d); }
    if (p === '/api/listeners/note' && m === 'POST') { const b = await body(req); store.setListenerNote(String(b.account ?? ''), String(b.user ?? ''), b.note); return json(res, { ok: true }); }
    if (p === '/api/listeners/info' && m === 'POST') {
      const b = await body(req), info = {};
      const date = v => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isFinite(n) || n < Date.UTC(2016, 0, 1) || n > Date.now() + 86400000) throw new HttpError(400, '日付が正しくありません'); return Math.floor(n); };
      if ('followSince' in b) info.followSince = date(b.followSince);
      if ('heartSince' in b) info.heartSince = date(b.heartSince);
      if (!store.setListenerInfo(String(b.account ?? ''), String(b.user ?? ''), info)) throw new HttpError(404, 'リスナーが見つかりません');
      return json(res, { ok: true, profile: store.listenerDetail(String(b.account ?? ''), String(b.user ?? ''))?.profile });
    }
    if (p === '/api/listeners/delete' && m === 'POST') { const b = await body(req), account = String(b.account ?? ''), user = String(b.user ?? ''); store.deleteListener(account, user); engine.recordsChanged({ removedUser: account === engine.session?.account ? user : null }); return json(res, { ok: true }); }
    if (p === '/api/jar' && m === 'GET') return json(res, engine.jarState());
    if (p === '/api/random' && m === 'GET') return json(res, engine.randomState(url.searchParams.get('session') || undefined));
    if (seg[0] === 'events' && seg[1] && seg[2] === 'random' && m === 'POST') { const b = await body(req); return json(res, engine.setRandom(seg[1], { random: b.random === undefined ? undefined : !!b.random, memo: b.memo })); }
    if (p === '/api/jar/clear' && m === 'POST') { engine.clearJar(); return json(res, { ok: true }); }
    if (p === '/api/gifts' && m === 'GET') return json(res, url.searchParams.get('unseen') === '1' ? store.unseenGifts() : store.knownGifts());
    if (p === '/api/gifts/status' && m === 'GET') return json(res, { version: APP_VERSION, ...engine.giftDiagnostics() });
    if (p === '/api/export' && m === 'GET') {
      const bundle = await exportBundle({ engine, mediaDir, includeMedia: url.searchParams.get('media') === '1', appVersion: APP_VERSION });
      const name = `livedeck-settings-${new Date().toISOString().slice(0, 10)}.json`;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename=${name}`, 'cache-control': 'no-store' });
      return res.end(JSON.stringify(bundle, null, 1));
    }
    if (p === '/api/import' && m === 'POST') {
      const q = url.searchParams;
      const bundle = await body(req, 150 * 1024 * 1024);
      return json(res, await importBundle({ engine, mediaDir, bundle, mode: q.get('mode') === 'replace' ? 'replace' : 'merge', applySettings: q.get('settings') !== '0', overwriteMedia: q.get('overwriteMedia') === '1' }));
    }
    // プロファイルのファイル（別のパソコンでも同じデータを使う）
    if (p === '/api/profile-file' && m === 'GET') return json(res, await profile.status());
    if (seg[0] === 'profile-file' && m === 'POST') {
      const b = await body(req);
      switch (seg[1]) {
        case 'create': return json(res, await profile.create(b.path));
        case 'open': return json(res, await profile.open(b.path));
        case 'apply': await profile.apply(String(b.id ?? '')); return json(res, { ok: true });
        case 'cancel': await profile.cancel(); return json(res, { ok: true });
        case 'save': return json(res, await profile.save());
        case 'resolve': return json(res, await profile.resolve(b.use === 'here' ? 'here' : 'file'));
        case 'unlink': await profile.unlink(); return json(res, { ok: true });
        case 'undo': await profile.undo(); return json(res, { ok: true });
      }
    }
    if (p === '/api/backup' && m === 'POST') return json(res, { file: store.backup() });

    // 素材ファイル
    if (p === '/api/media' && m === 'GET') {
      const names = (await readdir(mediaDir)).filter(n => MEDIA_EXT.has(extname(n).toLowerCase()));
      const files = await Promise.all(names.map(async n => ({ name: n, size: (await stat(join(mediaDir, n))).size })));
      return json(res, { files: files.sort((a, b) => a.name.localeCompare(b.name, 'ja')) });
    }
    if (p === '/api/media' && m === 'POST') {
      const name = safeMediaName(url.searchParams.get('name'));
      const tmp = join(mediaDir, `.upload-${randomUUID()}`);
      let size = 0;
      const limited = async function* (src) { for await (const ch of src) { size += ch.length; if (size > MAX_UPLOAD) throw new HttpError(413, 'ファイルが大きすぎます（300MBまで）'); yield ch; } };
      try {
        await pipeline(req, limited, createWriteStream(tmp));
        await whenFree(() => rename(tmp, join(mediaDir, name)));
      } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
      return json(res, { name, size });
    }
    if (p === '/api/media' && m === 'DELETE') { const f = join(mediaDir, safeMediaName(url.searchParams.get('name'))); await whenFree(() => unlink(f)).catch(e => { if (e.code !== 'ENOENT') throw e; }); return json(res, { ok: true }); }
    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');
      const url = new URL(req.url, `http://${req.headers.host}`);
      const p = url.pathname;
      if (p.startsWith('/api/')) return await api(req, res, url);
      if (p === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        const c = { res, role: roleOf(url) };
        welcome(c);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
        req.on('close', () => { clearInterval(ping); clients.delete(c); });
        return;
      }
      if (p.startsWith('/clips/')) {   // 確認待ちの録画（見て決めるため）
        const name = decodeURIComponent(p.slice(7));
        if (!PENDING_NAME.test(name)) throw new HttpError(404, 'ファイルがありません');
        return await serveFile(req, res, join(clips.pendingDir, name));
      }
      if (p.startsWith('/media/')) {
        const name = safeMediaName(decodeURIComponent(p.slice(7)));
        return await serveFile(req, res, join(mediaDir, name));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (VENDOR[p]) return await serveFile(req, res, VENDOR[p]);
      if (p === '/gift-icon') {
        // ギフト画像の小さな写し（取れなければ元の画像の場所へ回す）
        const u = url.searchParams.get('u') ?? '';
        try {
          const icon = await icons.get(u, Number(url.searchParams.get('s')) || 56);
          res.writeHead(200, { 'content-type': icon.type, 'cache-control': 'public, max-age=604800, immutable', 'access-control-allow-origin': '*' });
          return res.end(req.method === 'HEAD' ? undefined : icon.body);
        } catch (e) {
          if (e.message === 'ICON_URL') throw new HttpError(400, 'Bad icon url');
          res.writeHead(302, { location: u, 'cache-control': 'no-store' }); return res.end();
        }
      }
      const routes = { '/': 'index.html', '/overlay/goal': 'overlay/goal.html', '/overlay/alerts': 'overlay/alerts.html', '/overlay/feed': 'overlay/feed.html', '/overlay/ranking': 'overlay/ranking.html', '/overlay/jar': 'overlay/jar.html', '/overlay/deco': 'overlay/deco.html' };
      const rel = routes[p] ?? decodeURIComponent(p).replace(/^\/+/, '');
      const file = resolve(PUBLIC, rel);
      if (!file.startsWith(resolve(PUBLIC))) throw new HttpError(403, 'Forbidden');
      return await serveFile(req, res, file);
    } catch (error) {
      if (req.destroyed && !req.complete) return;   // 送っている途中で相手がやめた（返事の相手がいない）
      const status = error.status ?? 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) json(res, { error: status === 500 ? `内部エラー: ${error.message}` : error.message }, status);
      else res.end();
    }
  });

  // 知らせの WebSocket。画面をいくつ開いても、画像や音の読み込みを止めない（理由は public/overlay/live.js）
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const { host = '', origin } = req.headers;
    let url = null; try { url = new URL(req.url, `http://${host}`); } catch {}
    // このアプリの画面からの接続だけを受ける（ほかのサイトのページからはつながせない）
    if (!allowedHosts.has(host) || url?.pathname !== '/events' || (origin && ![...allowedHosts].some(h => origin === `http://${h}`))) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    wss.handleUpgrade(req, socket, head, ws => {
      const c = { ws, role: roleOf(url) };
      let alive = true;
      const ping = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 20000);
      ws.on('pong', () => { alive = true; });
      ws.on('error', () => {});
      ws.on('close', () => { clearInterval(ping); clients.delete(c); });
      welcome(c);
    });
  });

  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  return {
    url: `http://127.0.0.1:${port}/`, port, store, engine, obs, updates, clips, profile,
    async close() {
      updates.stop(); profile.close(); clips.close(); engine.close(); obs.disconnect();
      for (const c of clients) { try { if (c.ws) c.ws.terminate(); else c.res.end(); } catch {} }
      // 動画の読み込みなどが途中で止まっていても、待たずに切って終わる
      const done = new Promise(r => server.close(r));
      server.closeAllConnections();
      await done;
      store.close();
    },
  };
}

// `node src/server.mjs` で単体起動（ブラウザで確認する開発用）
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.env.LIVEDECK_DATA ?? join(process.cwd(), '.data');
  const app = await createServer({ dir, port: Number(process.env.PORT) || 21213 });
  console.log(`TemaLive: ${app.url}  (data: ${dir})`);
  const stop = async () => { const r = await app.profile.finish(); if (!r.ok) console.error(r.message); await app.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

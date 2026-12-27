// 全体の点検（2026-12-28）で見つかった不具合が、また起きないようにするテスト
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { Store } from '../src/db.mjs';
import { Engine } from '../src/engine.mjs';
import { TikTokConnection } from '../src/connector.mjs';
import { giftMatches } from '../src/goals.mjs';
import { sanitizeTrigger, ActionRunner } from '../src/triggers.mjs';
import { safeMediaName, importBundle } from '../src/portable.mjs';
import { GiftClips, MAX_CLIP_MS } from '../src/clips.mjs';
import { createServer } from '../src/server.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('時間内にならなかった'); await sleep(20); } };
class FakeConn extends EventEmitter { refreshGifts() {} close() { this.emit('closed', 'user'); } }
let n = 0;
const common = id => ({ msgId: id ?? 'r' + ++n });
const user = (id = '1') => ({ id, nickname: 'U' + id, displayId: 'h' + id });
const gift = (o = {}) => ({ common: common(o.msg), user: user(o.u), giftId: o.id ?? '5655', repeatCount: o.n ?? 1, repeatEnd: o.end ?? 1, groupId: o.group ?? '',
  gift: { id: o.id ?? '5655', name: o.name ?? 'Rose', diamondCount: o.coins ?? 1, type: o.group ? 1 : 0, ...(o.img ? { image: { urlList: [o.img] } } : {}) } });

function setup(factory) {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-r-')), store = new Store(dir);
  let conn;
  const engine = new Engine({ store, obs: {}, connectionFactory: factory ?? (() => (conn = new FakeConn())) });
  return { dir, store, engine, conn: () => conn,
    live(account = 'streamer') { engine.connect(account); conn.emit('connected', {}); },
    viewers: v => engine.ingest('roomUser', { total: v }),
    goal: () => engine.goalViews()[0].progress,
    done() { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const run = fn => async () => { const t = setup(); try { await fn(t); } finally { t.done(); } };
/** 時刻を進めながら試す */
async function withClock(fn) { const real = Date.now; let off = 0; Date.now = () => real() + off; try { await fn(ms => { off += ms; }); } finally { Date.now = real; } }

test('先に集めた日本語名を当てはめたギフトも、画面の集計・目標・表示名に入る', run(t => {
  const hash = '0123456789abcdef0123456789abcdef';
  t.live();
  t.engine.harvestGiftNames([{ hash, name: 'バラ' }]);
  t.engine.setGoals([{ id: 'g', title: 'g', metric: 'gift', gift: 'バラ', target: 100 }]);
  const v = t.engine.ingest('gift', gift({ n: 5, img: `https://p16.example.com/img/${hash}~x.png` }));
  assert.equal(v.giftLabel, 'バラ');
  assert.equal(t.engine.counters.gifts, 5);
  assert.equal(t.store.sessionTotals(t.engine.session.id).gifts, 5);
  assert.equal(t.goal().current, 5);
  assert.equal(t.engine.settings.giftNamesAuto['5655'], 'バラ');
}));

test('連打の終わりの通知が2回届いても、二重に数えない。同じ番号でも時間がたてば新しい連打', () => withClock(async tick => {
  const t = setup();
  try {
    t.live();
    const g = o => t.engine.ingest('gift', gift({ group: 'G', ...o }));
    g({ n: 1, end: 0 }); g({ n: 5, end: 0 });
    g({ n: 5, end: 1, msg: 'END' }); g({ n: 5, end: 1, msg: 'END' });   // 同じ通知がもう一度
    g({ n: 5, end: 1 });                                                // 番号の違う終わりの通知
    g({ n: 3, end: 0 });                                                // 遅れて届いた途中経過
    assert.equal(t.engine.counters.gifts, 5);
    tick(120_000);
    g({ n: 2, end: 1 });
    assert.equal(t.engine.counters.gifts, 7);
  } finally { t.done(); }
}));

test('受信の部品が落ちたら、記録を続けたまま自動で再接続する', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-w-')), file = join(dir, 'w.mjs');
  writeFileSync(file, "import { parentPort } from 'node:worker_threads'; parentPort.postMessage({ kind: 'connected' }); setTimeout(() => { throw new Error('x'); }, 50);");
  const t = setup(o => new TikTokConnection({ ...o, workerUrl: pathToFileURL(file) }));
  try {
    t.engine.connect('streamer');
    await until(() => t.engine.status.state === 'reconnecting');
    assert.ok(t.engine.session, '記録は続いている');
  } finally { t.done(); rmSync(dir, { recursive: true, force: true }); }
});

test('つながってもすぐ切れるときは間を空けていき、長くつながった後なら1回目から', () => withClock(async tick => {
  const t = setup();
  const cut = () => { t.conn().emit('closed', 'disconnected'); return t.engine.reconnectAttempt; };
  try {
    t.live();
    const seen = [];
    for (let i = 0; i < 7; i++) {
      seen.push(cut()); clearTimeout(t.engine.reconnectTimer);
      assert.equal(t.engine.status.state, 'reconnecting'); assert.ok(t.engine.session);
      t.engine.status.state = 'idle'; t.engine.reconnectTimer = null;
      const keep = t.engine.reconnectAttempt; t.engine.connect('streamer'); t.engine.reconnectAttempt = keep; t.conn().emit('connected', {});
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 5, 5]);
    tick(61_000);
    assert.equal(cut(), 1);
  } finally { t.done(); }
}));

test('配信をまたぐ「初見」の目標は、同じ人がまた来ても減らない', () => withClock(async tick => {
  const t = setup();
  try {
    t.engine.saveSettings({ account: 'streamer' });
    t.engine.setGoals([{ id: 'g', title: 'g', metric: 'newcomers', target: 100, scope: 'total' }]);
    const first = [];
    for (const [users, want] of [[['1', '2', '3'], 3], [['1', '2', '3'], 3], [['3', '4'], 4]]) {
      tick(86_400_000); t.live(); first.push(t.engine.session.id);
      for (const u of users) t.engine.ingest('member', { common: common(), user: user(u) });
      assert.equal(t.goal().current, want); t.engine.disconnect(); assert.equal(t.goal().current, want);
    }
    assert.deepEqual(first.map(id => t.store.sessionNewcomers(id)), [3, 0, 1]);
  } finally { t.done(); }
}));

test('同時視聴の目標：途中で作っても人数どおりに出て、達成は1回だけ', () => withClock(async tick => {
  const t = setup();
  try {
    const hits = []; t.engine.on('broadcast', m => { if (m.kind === 'goalReached') hits.push(m.goalId + m.target); });
    t.engine.saveSettings({ account: 'streamer' });
    tick(1000); t.live(); t.viewers(300); t.viewers(80); tick(1000);
    const goals = [{ id: 'all', title: 'a', metric: 'viewers', target: 100, scope: 'total' }, { id: 'one', title: 'b', metric: 'viewers', target: 100 }];
    t.engine.setGoals(goals);
    const cur = () => t.engine.goalViews().map(g => g.progress.current);
    t.viewers(95); assert.deepEqual(cur(), [95, 95]);
    for (const v of [99, 100, 99, 101, 98, 102, 90]) t.viewers(v);
    assert.deepEqual(hits.sort(), ['all100', 'one100']);
    assert.deepEqual(cur(), [102, 90], '配信をまたぐ目標は、いちばん多かった人数');
    // リセットしても、いまの人数で数え、すでに届いている分の演出は出さない
    t.viewers(120); t.engine.adjustGoal('one', { reset: true }); t.engine.adjustGoal('all', { reset: true });
    assert.deepEqual(cur(), [120, 120]); assert.equal(hits.length, 2);
    // 目標値を上げたら、また達成できる
    t.engine.setGoals(goals.map(g => ({ ...g, target: 150 }))); t.viewers(140); t.viewers(151); t.viewers(140); t.viewers(155);
    assert.equal(hits.length, 4);
    // 配信が終わっても、数え始める前の300人は入らない。次の配信の最大は入る
    t.engine.disconnect(); assert.equal(cur()[0], 155);
    tick(1000); t.live(); t.engine.ingest('member', { common: common(), user: user() }); t.viewers(170); t.viewers(20); assert.equal(cur()[0], 170);
    t.engine.disconnect(); assert.equal(cur()[0], 170);
  } finally { t.done(); }
}));

test('目標の「数えるもの」を変えたら、前のリセットや達成の印を引き継がない', run(t => {
  t.live();
  const g = { id: 'g', title: 'g', metric: 'likes', target: 5000 };
  t.engine.setGoals([g]);
  t.engine.ingest('like', { common: common(), user: user(), count: 9000 });
  t.engine.adjustGoal('g', { reset: true });
  t.engine.setGoals([{ ...g, title: '名前だけ変える' }]); assert.equal(t.goal().current, 0, '名前を変えただけならリセットは残る');
  t.engine.setGoals([{ ...g, metric: 'coins' }]);
  t.engine.ingest('gift', gift({ coins: 500, n: 2 }));
  assert.equal(t.goal().current, 1000);
}));

test('過去の配信・リスナーを消したら、集計と目標にすぐ反映する', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-s-')), port = 20000 + Math.floor(Math.random() * 20000);
  const app = await createServer({ dir, port, updateCheck: false });
  const call = (path, method, body) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-livedeck': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.status);
  try {
    let conn; app.engine.connectionFactory = () => (conn = new FakeConn());
    app.engine.saveSettings({ account: 'streamer' });
    app.engine.setGoals([{ id: 't', title: 't', metric: 'coins', target: 1e5, scope: 'total' }]);
    const live = () => { app.engine.connect('streamer'); conn.emit('connected', {}); }, now = () => app.engine.goalViews()[0].progress.current;
    await sleep(5); live(); app.engine.ingest('gift', gift({ coins: 700 })); const id = app.engine.session.id; app.engine.disconnect();
    assert.equal(now(), 700);
    assert.equal(await call('/api/sessions/' + id, 'DELETE'), 200); assert.equal(now(), 0);
    live(); app.engine.ingest('gift', gift({ coins: 50, u: '1' })); app.engine.ingest('gift', gift({ coins: 20, u: '2' }));
    assert.equal(await call('/api/listeners/delete', 'POST', { account: 'streamer', user: '1' }), 200);
    assert.equal(app.engine.counters.coins, 20); assert.equal(now(), 20);
    assert.deepEqual(app.engine.recent.map(v => v.userId), ['2']);
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('接続できないまま閉じたら、空の記録を残さない', run(t => {
  t.engine.connect('streamer'); assert.equal(t.store.listSessions().length, 1);
  t.engine.close(); assert.equal(t.store.listSessions().length, 0);
}));

test('追加できた素材の名前は、トリガーでも必ず選べる', () => {
  for (const f of ['拍手.mp3', 'やったー!.mp3', '♪ベル.mp3', '[SE]太鼓.mp3', '音&光.mp4', '効果音,1.wav', "it's.mp3", '한국.mp3', '🎉.mp3', '100%.mp3', 'a+b#c.webm', '長'.repeat(200) + '.mp3', '🎉'.repeat(90) + '.mp3']) {
    const name = safeMediaName(f);
    assert.ok(name.length <= 120 && name.endsWith(f.slice(f.lastIndexOf('.'))), name); assert.ok(name.isWellFormed());
    assert.equal(safeMediaName(name), name);
    assert.equal(sanitizeTrigger({ actions: [{ type: 'overlay_media', file: name }] }).actions[0].file, name);
  }
  for (const f of ['', 'x.exe', '.mp3', null]) assert.equal(sanitizeTrigger({ actions: [{ type: 'overlay_media', file: f }] }).actions[0].file, '');
  assert.equal(sanitizeTrigger({ actions: [{ type: 'overlay_media', file: '../../evil.mp3' }] }).actions[0].file, 'evil.mp3');
});

test('名前にカンマが入るギフトも、名前で指定できる（目標・トリガー・集計外・演出）', run(t => {
  const name = 'Go, Agent Honey!';
  assert.ok(giftMatches(name, name, '9')); assert.ok(giftMatches(`Rose, ${name}, 77`, name, '9')); assert.ok(giftMatches('9', name, '9'));
  assert.ok(!giftMatches('Go', name, '9')); assert.ok(!giftMatches('Agent Honey!, Go', name, '9')); assert.ok(!giftMatches(name, 'Go', '1') === false);
  assert.ok(giftMatches('', name, '9')); assert.ok(!giftMatches('Rose', '', ''));
  t.engine.saveSettings({ excludedGifts: `Rose, ${name}` });
  assert.ok(t.store.isExcludedGift(name, '9')); assert.ok(t.store.isExcludedGift('rose', '5655')); assert.ok(!t.store.isExcludedGift('Lion', '1')); assert.ok(!t.store.isExcludedGift('', ''));
  const box = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../public/overlay/live.js', import.meta.url), 'utf8'), box);
  const only = 'rose,go,agent honey!'.split(',');
  assert.ok(box.giftAccepts([], { giftName: 'x' })); assert.ok(box.giftAccepts(only, { giftName: name })); assert.ok(box.giftAccepts(only, { giftId: '1', giftLabel: 'Rose' })); assert.ok(!box.giftAccepts(only, { giftName: 'Lion', giftId: '1' }));
}));

test('設定を「追加」で読み込んでも、今ある日本語名と集計から外すギフトは残る', run(async t => {
  const bundle = { format: 'livedeck-settings', version: 1, goals: [], triggers: [], media: [], settings: { giftNamesJa: { 5655: 'ばら', 2: 'に' }, excludedGifts: 'rose, Lion' } };
  t.engine.saveSettings({ giftNamesJa: { 1: 'いち', 5655: 'バラ' }, excludedGifts: 'Rose' });
  await importBundle({ engine: t.engine, mediaDir: t.dir, bundle, mode: 'merge' });
  assert.deepEqual({ ...t.engine.settings.giftNamesJa }, { 1: 'いち', 2: 'に', 5655: 'ばら' }); assert.equal(t.engine.settings.excludedGifts, 'Rose, Lion');
  await importBundle({ engine: t.engine, mediaDir: t.dir, bundle, mode: 'replace' });
  assert.deepEqual({ ...t.engine.settings.giftNamesJa }, { 2: 'に', 5655: 'ばら' }); assert.equal(t.engine.settings.excludedGifts, 'rose, Lion');
}));

test('配信の時間ごとの集計は、1分に1行', () => withClock(async tick => {
  const t = setup();
  try {
    t.live();
    for (let i = 0; i < 30; i++) { t.engine.ingest('like', { common: common(), user: user(), count: 2 }); tick(4000); }
    const rows = t.store.sessionDetail(t.engine.session.id).timeline;
    assert.ok(rows.length <= 3); assert.ok(rows.every(r => Number.isInteger(r.minute))); assert.equal(rows.reduce((a, r) => a + r.likes, 0), 60);
  } finally { t.done(); }
}));

test('シーンの切り替えが重なっても、初めのシーンへ1回だけ戻る。テスト実行は発動の制限に数えない', async () => {
  const calls = []; let now = '雑談';
  const obs = { currentScene: async () => now, switchScene: async s => { now = s; calls.push(s); } };
  const r = new ActionRunner({ obs, broadcast() {}, log() {} });
  const t = (id, scene, sec) => sanitizeTrigger({ id, queue: false, cooldown: 60, actions: [{ type: 'obs_scene', scene, returnAfter: sec }] });
  r.fire(t('a', '花火', 0.2), {}); await sleep(80); r.fire(t('b', '紙吹雪', 0.3), {}); await sleep(600);
  assert.deepEqual(calls, ['花火', '紙吹雪', '雑談']);
  // 戻さない切り替えをしたら、待っていた「戻す」は取りやめる
  r.fire(t('c', '花火', 0.1), {}); await sleep(30); r.fire(t('d', '終了画面', 0), {}); await sleep(250);
  assert.equal(now, '終了画面');
  assert.equal(r.fire(t('e', '花火', 0), {}, 1, { ignoreCooldown: true }), 1); assert.equal(r.fire(t('e', '花火', 0), {}), 1); assert.equal(r.fire(t('e', '花火', 0), {}), 0);
});

test('自動録画：録り終えて切り出している最中のギフトは別の1本にし、1本は5分まで', () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-c-'));
  let now = 1e12; const engine = Object.assign(new EventEmitter(), { store: { get: () => ({ auto: true }), set() {} }, session: {}, log() {}, broadcast() {} });
  const c = new GiftClips({ engine, dir, now: () => now }), ids = []; c.on('capture', x => ids.push(x.id));
  try {
    c.setRecorder({ available: true, ready: true });
    const g = () => c.onGift({ unitCoins: 5000, count: 1 });
    g(); now += 30_500; g();
    assert.notEqual(ids[0], ids[1]); assert.equal(c.active.size, 2); assert.equal(c.active.get(ids[0]).gifts.length, 1);
    for (let i = 0; i < 40; i++) { now += 20_000; g(); }
    for (const a of c.active.values()) assert.ok(a.end - a.start <= MAX_CLIP_MS);
  } finally { c.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('素材：再生を途中でやめた後も差し替えられ、読み込みが止まっていてもすぐ終了できる', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-m-')), port = 20000 + Math.floor(Math.random() * 20000);
  const app = await createServer({ dir, port, updateCheck: false }), base = `http://127.0.0.1:${port}`, media = join(dir, 'media');
  let stuck, closed = false;
  try {
    writeFileSync(join(media, 'a.mp4'), Buffer.alloc(30e6));
    for (let i = 0; i < 3; i++) await new Promise(ok => { const q = http.get(base + '/media/a.mp4', res => res.once('data', () => { q.destroy(); ok(); })); q.on('error', () => {}); });
    const up = await fetch(base + '/api/media?name=a.mp4', { method: 'POST', headers: { 'x-livedeck': '1' }, body: Buffer.alloc(1000) });
    assert.equal(up.status, 200, await up.text());
    assert.deepEqual((await (await fetch(base + '/api/media')).json()).files, [{ name: 'a.mp4', size: 1000 }]);
    assert.equal((await fetch(base + '/media/a.mp4', { headers: { range: 'bytes=0-9' } }).then(r => r.arrayBuffer())).byteLength, 10);
    assert.equal((await fetch(base + '/api/media?name=a.mp4', { method: 'DELETE', headers: { 'x-livedeck': '1' } })).status, 200);
    assert.ok(!existsSync(join(media, 'a.mp4')));
    // 送るのを途中でやめたら、書きかけを残さない
    await new Promise(ok => { const q = http.request(base + '/api/media?name=b.mp4', { method: 'POST', headers: { 'x-livedeck': '1', 'content-length': 1e6 } }); q.on('error', ok); q.write(Buffer.alloc(1000)); setTimeout(() => q.destroy(new Error('stop')), 100); });
    await until(() => !readdirSync(media).length);
    writeFileSync(join(media, 'big.mp4'), Buffer.alloc(60e6));
    await new Promise(ok => { stuck = http.get(base + '/media/big.mp4', res => { res.pause(); res.on('error', () => {}); ok(); }); stuck.on('error', () => {}); });
    await sleep(200);
    await Promise.race([app.close().then(() => { closed = true; }), sleep(3000)]);
    assert.ok(closed, '読み込みの途中でも終わる');
  } finally { stuck?.destroy(); if (!closed) await app.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

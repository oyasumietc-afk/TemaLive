import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../src/db.mjs';
import { Engine } from '../src/engine.mjs';
import { normalize } from '../src/normalize.mjs';
import { obsAuth } from '../src/obs.mjs';
import { progress } from '../src/goals.mjs';
import { timesToFire, sanitizeTrigger } from '../src/triggers.mjs';

const user = (id, nickname = 'A') => ({ id, nickname, displayId: 'h' + id, avatarThumb: { urlList: ['https://example.com/a.jpg'] } });
let msg = 0;
const common = () => ({ msgId: String(++msg) });

class FakeConn extends EventEmitter { close() { this.emit('closed', 'user'); } }
class FakeObs {
  constructor() { this.calls = []; }
  async setItemEnabled(scene, source, on) { this.calls.push(['enable', scene, source, on]); }
  async restartMedia(s) { this.calls.push(['restart', s]); }
  async mediaDurationMs() { return 50; }
  async currentScene() { return 'Main'; }
  async switchScene(s) { this.calls.push(['scene', s]); }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-'));
  const store = new Store(dir);
  const obs = new FakeObs();
  let conn;
  const engine = new Engine({ store, obs, connectionFactory: () => (conn = new FakeConn()) });
  return { dir, store, obs, engine, conn: () => conn, done: () => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('normalize: proto v3 の項目を読む', () => {
  const g = normalize('gift', { common: { msgId: '9' }, user: user('5', 'さくら'), giftId: '5655', repeatCount: 3, repeatEnd: 0, groupId: 'g1', gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 1 } });
  assert.equal(g.giftName, 'Rose'); assert.equal(g.coins, 1); assert.equal(g.repeatCount, 3); assert.equal(g.streakable, true); assert.equal(g.handle, 'h5');
  assert.equal(normalize('like', { user: user('5'), count: 12, total: '3456' }).count, 12);
  assert.equal(normalize('chat', { user: user('5'), content: 'やあ' }).comment, 'やあ');
  assert.equal(normalize('roomUser', { total: '88' }).viewers, 88);
  assert.equal(normalize('gift', { user: user('5') }), null);
});

test('連打ギフトは差分だけ数え、重複通知は無視する', () => {
  const t = setup();
  try {
    t.engine.connect('streamer');
    t.conn().emit('connected', {});
    const base = { user: user('7', 'ゆう'), giftId: '5655', groupId: 'G', gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 1 } };
    t.engine.ingest('gift', { ...base, common: common(), repeatCount: 1, repeatEnd: 0 });
    t.engine.ingest('gift', { ...base, common: common(), repeatCount: 5, repeatEnd: 0 });
    const dup = common();
    t.engine.ingest('gift', { ...base, common: dup, repeatCount: 8, repeatEnd: 1 });
    t.engine.ingest('gift', { ...base, common: dup, repeatCount: 8, repeatEnd: 1 });
    t.engine.ingest('gift', { common: common(), user: user('8', 'B'), giftId: '1', repeatCount: 1, repeatEnd: 1, gift: { id: '1', name: 'Lion', diamondCount: 29999, type: 0 } });
    assert.equal(t.engine.counters.gifts, 9);
    assert.equal(t.engine.counters.coins, 8 + 29999);
    assert.equal(t.engine.counters.gifters, 2);
    const id = t.engine.session.id;
    t.engine.disconnect();
    const d = t.store.sessionDetail(id);
    assert.equal(d.totals.coins, 30007);
    assert.equal(d.topGifters[0].nickname, 'B');
    const listeners = t.store.listListeners({ account: 'streamer' });
    assert.equal(listeners.length, 2);
    assert.equal(listeners.find(l => l.user_id === '7').gifts, 8);
    const detail = t.store.listenerDetail('streamer', '7');
    assert.equal(detail.totals.coins, 8); assert.equal(detail.perSession.length, 1);
  } finally { t.done(); }
});

test('目標：step型は到達ごとに次の目標へ進み、目標達成トリガーが動く', async () => {
  const t = setup();
  try {
    t.engine.setGoals([{ id: 'g1', title: 'いいね', metric: 'likes', target: 100, mode: 'step', step: 100 }]);
    t.engine.setTriggers([{ id: 't1', name: '達成', event: 'goal', goalId: 'g1', actions: [{ type: 'obs_scene', scene: 'Celebrate' }] }]);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('like', { common: common(), user: user('1'), count: 60 });
    assert.equal(t.engine.goalViews()[0].progress.target, 100);
    t.engine.ingest('like', { common: common(), user: user('2'), count: 150 });
    const p = t.engine.goalViews()[0].progress;
    assert.equal(p.current, 210); assert.equal(p.target, 300); assert.equal(p.level, 2);
    await sleep(20);
    assert.deepEqual(t.obs.calls.filter(c => c[0] === 'scene').length, 2);
    t.engine.adjustGoal('g1', { reset: true });
    assert.equal(t.engine.goalViews()[0].progress.current, 0);
    t.engine.adjustGoal('g1', { delta: 5 });
    assert.equal(t.engine.goalViews()[0].progress.current, 5);
  } finally { t.done(); }
});

test('トリガー：特定ギフト・いいね○回ごと・コメントのキーワード', () => {
  const tg = sanitizeTrigger({ event: 'gift', gift: 'バラ, 5655', perCount: true, maxRepeat: 3 });
  assert.equal(timesToFire(tg, { type: 'gift', giftName: 'Rose', giftId: '5655', count: 10, unitCoins: 1 }), 3);
  assert.equal(timesToFire(tg, { type: 'gift', giftName: 'バラ', giftId: 'x', count: 1, unitCoins: 1 }), 1);
  assert.equal(timesToFire(tg, { type: 'gift', giftName: 'Lion', giftId: '1', count: 1, unitCoins: 1 }), 0);
  const min = sanitizeTrigger({ event: 'gift', minCoins: 100 });
  assert.equal(timesToFire(min, { type: 'gift', giftName: 'x', count: 1, unitCoins: 99 }), 0);
  const likes = sanitizeTrigger({ event: 'likes', every: 100 });
  assert.equal(timesToFire(likes, { type: 'like' }, { likesBefore: 95, likesAfter: 210 }), 2);
  const kw = sanitizeTrigger({ event: 'comment', keyword: '!se' });
  assert.equal(timesToFire(kw, { type: 'chat', comment: 'えい !SE' }), 1);
  assert.equal(progress({ metric: 'coins', target: 1000, mode: 'once' }, { coins: 250 }, {}).pct, 25);
});

test('OBSのソース表示→再生→自動で非表示、クールダウン', async () => {
  const t = setup();
  try {
    t.engine.setTriggers([{ id: 'se', name: 'SE', event: 'follow', cooldown: 10, queue: false, actions: [{ type: 'obs_source', scene: 'Main', source: 'ドラム', duration: 0.05 }] }]);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('follow', { common: common(), user: user('1') });
    t.engine.ingest('follow', { common: common(), user: user('2') }); // クールダウン中
    await sleep(150);
    assert.deepEqual(t.obs.calls, [['enable', 'Main', 'ドラム', false], ['enable', 'Main', 'ドラム', true], ['restart', 'ドラム'], ['enable', 'Main', 'ドラム', false]]);
  } finally { t.done(); }
});

test('テスト送信は配信中の集計・リスナー記録に混ざらない', () => {
  const t = setup();
  try {
    t.engine.ingest('like', { common: common(), user: user('1'), count: 10 }, { test: true });
    assert.equal(t.engine.session.mode, 'test'); assert.equal(t.engine.counters.likes, 10);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    assert.equal(t.engine.session.mode, 'live'); assert.equal(t.engine.counters.likes, 0);
    t.engine.ingest('like', { common: common(), user: user('1'), count: 10 }, { test: true });
    assert.equal(t.engine.counters.likes, 0);
    assert.equal(t.store.listListeners({}).length, 0);
  } finally { t.done(); }
});

test('obs-websocket v5 の認証文字列', () => {
  // 公式ドキュメントの手順: base64(sha256(base64(sha256(password+salt))+challenge))
  assert.equal(obsAuth('supersecretpassword', 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=', '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY='), '1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4=');
});

// 高額ギフトの自動録画：いつ・どれだけ録るか、確認待ち、配信後の確認、保存・削除
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../src/db.mjs';
import { Engine } from '../src/engine.mjs';
import { GiftClips, tierFor } from '../src/clips.mjs';

class FakeConn extends EventEmitter { close() { this.emit('closed', 'user'); } }
let n = 0;
const gift = (coins, nickname = 'みかん', id = '1') => ({ common: { msgId: 'g' + ++n }, user: { id, nickname, displayId: 'h' + id }, giftId: 'x' + coins, repeatCount: 1, repeatEnd: true, gift: { name: 'G' + coins, diamondCount: coins, type: 2 } });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-c-'));
  const store = new Store(dir);
  let conn; const engine = new Engine({ store, obs: {}, connectionFactory: () => (conn = new FakeConn()) });
  let t = 1_000_000;
  const clips = new GiftClips({ engine, dir: join(dir, 'recordings'), now: () => t });
  const captures = []; clips.on('capture', c => captures.push(c));
  return { dir, store, engine, clips, captures, conn: () => conn, tick: ms => { t += ms; }, done: () => { clips.close(); engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('1つ5,000コイン以上は前後30秒、1万以上は前後1分。それ未満やオフのときは録らない', () => {
  assert.equal(tierFor(4999), null);
  assert.deepEqual([tierFor(5000).pre, tierFor(9999).post, tierFor(10000).pre, tierFor(34999).post], [30, 30, 60, 60]);
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.conn().emit('event', 'gift', gift(5000));
    assert.equal(t.captures.length, 0, 'オフのときは録らない');
    t.clips.setPrefs({ auto: true }); t.clips.setRecorder({ available: true, ready: false });
    t.conn().emit('event', 'gift', gift(5000));
    assert.equal(t.clips.missed, 1, '視聴画面が開いていないと録れない（ログで知らせる）');
    t.clips.setRecorder({ available: true, ready: true });
    t.conn().emit('event', 'gift', gift(4999));
    assert.equal(t.captures.length, 0);
    t.conn().emit('event', 'gift', gift(5000));
    assert.deepEqual(t.captures.map(c => [c.pre, c.post]), [[30, 30]]);
    // 20秒後に1万コイン：前の1本に重なるので1本にまとめる
    t.tick(20_000); t.conn().emit('event', 'gift', gift(10000, 'りんご', '2'));
    assert.equal(t.captures[1].id, t.captures[0].id);
    assert.equal(t.clips.active.get(t.captures[0].id).gifts.length, 2);
    // 2分半後：前の1本の終わり（ギフトの1分後）から、さかのぼる1分より離れているので別の1本
    t.tick(150_000); t.conn().emit('event', 'gift', gift(29999));
    assert.notEqual(t.captures[2].id, t.captures[0].id);
    assert.deepEqual([t.captures[2].pre, t.captures[2].post], [60, 60]);
  } finally { t.done(); }
});

test('録れた動画は確認待ちになり、配信が終わって録り終えたら確認の画面を出す。保存・削除・再起動後も残る', async () => {
  const t = setup();
  try {
    t.clips.setPrefs({ auto: true }); t.clips.setRecorder({ available: true, ready: true });
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.conn().emit('event', 'gift', gift(5000, 'み/か:ん'));
    t.tick(200_000); t.conn().emit('event', 'gift', gift(10000, 'りんご', '2'));
    const [a, b] = t.captures.map(c => c.id);
    await t.clips.saved(a, Buffer.from('mp4-a'), 61);
    t.engine.disconnect();                       // 配信が終わった
    assert.equal(t.clips.review, false, 'まだ録っている途中の1本があるので待つ');
    await t.clips.saved(b, Buffer.from('mp4-bb'), 121);
    assert.equal(t.clips.review, true);
    const v = t.clips.view();
    assert.equal(v.pending.length, 2); assert.match(v.pending[0].url, /^\/clips\/clip-/);
    // 1本目を保存：名前に日時・送った人・ギフト。使えない文字は除く
    const kept = await t.clips.keep(a);
    assert.match(kept.name, /^高額ギフト_\d{8}_\d{6}_みかん_G5000\.mp4$/);
    assert.ok(existsSync(kept.file));
    // 再起動しても確認待ちは残る
    const again = new GiftClips({ engine: t.engine, dir: join(t.dir, 'recordings') });
    assert.deepEqual(again.pending.map(p => p.id), [b]);
    again.close();
    await t.clips.discard(b);
    assert.equal(t.clips.review, false);
    assert.deepEqual(readdirSync(join(t.dir, 'recordings', '確認待ち')), []);
    await assert.rejects(() => t.clips.discard(b), /もうありません/);
  } finally { t.done(); }
});

test('録っている途中で視聴画面が閉じられ、保存されなかった分はあきらめる', async () => {
  const t = setup();
  try {
    t.clips.setPrefs({ auto: true }); t.clips.setRecorder({ available: true, ready: true });
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.conn().emit('event', 'gift', gift(5000));
    t.clips.failed(t.captures[0].id);
    assert.equal(t.clips.active.size, 0); assert.equal(t.clips.open, null);
  } finally { t.done(); }
});

test('録画用ウィンドウが「録れなかった」と知らせてきたら録画中から外し、配信後の確認を止めない', async () => {
  const t = setup();
  try {
    t.clips.setPrefs({ auto: true }); t.clips.setRecorder({ available: true, ready: true });
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.conn().emit('event', 'gift', gift(5000));
    t.tick(200_000); t.conn().emit('event', 'gift', gift(5000));
    const [a, b] = t.captures.map(c => c.id);
    await t.clips.saved(a, Buffer.from('mp4'), 60);
    t.engine.disconnect();
    assert.equal(t.clips.review, false);
    assert.equal(await t.clips.saved(b, Buffer.alloc(0), 0), null);   // 録れなかった
    assert.equal(t.clips.active.size, 0);
    assert.equal(t.clips.review, true, '録れた1本の確認が出る');
    assert.equal(await t.clips.saved(b, Buffer.from('late'), 60), null, 'あきらめた後に届いた分は使わない');
    assert.equal(t.clips.pending.length, 1);
  } finally { t.done(); }
});

test('ブラウザで開いている（録画の仕組みが無い）ときは、高額ギフトが来ても何もしない', () => {
  const t = setup();
  try {
    t.clips.setPrefs({ auto: true });
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.conn().emit('event', 'gift', gift(10000));
    assert.equal(t.clips.missed, 0); assert.equal(t.captures.length, 0);
  } finally { t.done(); }
});

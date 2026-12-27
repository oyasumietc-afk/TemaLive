// 新しいギフト・知らないギフト・読み取れない通知
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { deserializeMessage, TikTokLiveConnection } from 'tiktok-live-connector';
import { Store } from '../src/db.mjs';
import { Engine } from '../src/engine.mjs';
import { inspectMessages, giftListOf } from '../src/receive.mjs';
import { salvageGift } from '../src/rawgift.mjs';

let msg = 0;
const common = () => ({ msgId: 'n' + ++msg });
const user = (id = '7', nickname = 'ゆう') => ({ id, nickname, displayId: 'h' + id });
class FakeConn extends EventEmitter { refreshed = 0; refreshGifts() { this.refreshed++; } close() { this.emit('closed', 'user'); } }
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-g-'));
  const store = new Store(dir);
  let conn;
  const engine = new Engine({ store, obs: {}, connectionFactory: () => (conn = new FakeConn()) });
  engine.connect('streamer');
  return { dir, store, engine, conn: () => conn, gift: p => engine.ingest('gift', { common: common(), user: user(), ...p }), done: () => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const run = fn => () => { const t = setup(); try { fn(t); } finally { t.done(); } };

/** ギフトの通知のバイト列。broken=true は途中の項目（10番）を壊す */
function giftBytes({ giftId = '99001', count = 3, name = 'New Gift', coins = 20, broken = false } = {}) {
  const w = new BinaryWriter();
  w.uint32(10).fork().uint32(16).int64('555').join();
  w.uint32(16).int64(giftId); w.uint32(40).int32(count);
  w.uint32(58).fork().uint32(8).int64('42').uint32(26).string('さくら').uint32(306).string('sakura').join();
  if (broken) w.uint32(82).fork().uint32(10).uint32(127).join();   // 長さだけあって中身が無い
  w.uint32(72).int32(1); w.uint32(88).int64('77');
  w.uint32(122).fork().uint32(40).int64(giftId).uint32(88).int32(1).uint32(96).int32(coins).uint32(130).string(name).join();
  return w.finish();
}

test('一覧で覚えた名前とコイン数を、足りない通知に補う', run(t => {
  t.conn().emit('giftList', giftListOf([{ id: 99001, name: 'New Gift', diamond_count: 20, type: 1, image: { url_list: ['https://p16-webcast.tiktokcdn.com/x.png'] } }, { id: 0, name: 'x' }, { id: 5, name: '' }]));
  assert.equal(t.store.catalog.size, 1);
  assert.equal(t.store.unseenGifts()[0].name, 'New Gift');
  const v = t.gift({ giftId: '99001', repeatCount: 2, repeatEnd: 1, groupId: '1' });
  assert.equal(v.giftName, 'New Gift'); assert.equal(v.coins, 40); assert.equal(v.flags, undefined);
  assert.equal(t.conn().refreshed, 0);
  assert.equal(t.store.unseenGifts().length, 0);
}));

test('知らないギフトも個数を数え、一覧で分かったら記録と集計を直す', run(t => {
  const v = t.gift({ giftId: '99002', repeatCount: 4, repeatEnd: 1, groupId: '1' });
  t.gift({ giftId: '99002', repeatCount: 1, repeatEnd: 1, groupId: '2' });
  assert.equal(v.giftName, '不明なギフト（ID 99002）'); assert.equal(v.count, 4);
  assert.equal(t.engine.counters.gifts, 5); assert.equal(t.engine.counters.coins, 0);
  assert.equal(t.conn().refreshed, 1);   // 同じギフトで何度も取り直さない
  assert.equal(t.engine.giftDiagnostics().unknown[0].count, 5);
  t.conn().emit('giftList', [{ id: '99002', name: 'Brand New', coins: 30, type: 1, icon: null }]);
  assert.equal(t.engine.counters.coins, 150); assert.equal(t.engine.counters.gifts, 5);
  assert.equal(t.engine.recent[0].giftName, 'Brand New');
  const d = t.store.sessionDetail(t.engine.session.id);
  assert.equal(d.giftBreakdown[0].giftName, 'Brand New'); assert.equal(d.totals.coins, 150);
  assert.equal(t.engine.rankingView().coins[0].coins, 150);
  assert.equal(t.store.unknownGifts().length, 0);
}));

test('初めてのギフトは届いた通知から覚え、テスト送信からは覚えない', run(t => {
  t.gift({ giftId: '99003', repeatCount: 1, repeatEnd: 1, gift: { name: 'Fresh', diamondCount: 9, type: 0 } });
  assert.equal(t.store.catalogGift('99003').coins, 9);
  assert.equal(t.gift({ giftId: '99003', repeatCount: 1, repeatEnd: 1 }).coins, 9);
  t.engine.ingest('gift', { common: common(), user: user(), giftId: 'test-x', repeatCount: 1, gift: { name: 'x', diamondCount: 1, type: 0 } }, { test: true });
  assert.equal(t.store.catalogGift('test-x'), null);
}));

test('コイン0の正しいギフトは不明にしない', run(t => {
  t.conn().emit('giftList', [{ id: '99004', name: 'Free', coins: 0, type: 1, icon: null }]);
  assert.equal(t.gift({ giftId: '99004', repeatCount: 1, repeatEnd: 1, gift: { name: 'Free', diamondCount: 0, type: 1 } }).flags, undefined);
}));

test('連打の番号が無いギフト：途中経過・終わり・投げ直しを正しく数える', run(t => {
  const g = { giftId: '5655', groupId: '0', gift: { name: 'Rose', diamondCount: 1, type: 1 } };
  for (const [n, end] of [[1, 0], [2, 0], [5, 0], [5, 1]]) t.gift({ ...g, repeatCount: n, repeatEnd: end });
  assert.equal(t.engine.counters.gifts, 5);
  t.gift({ ...g, repeatCount: 1, repeatEnd: 0 }); t.gift({ ...g, repeatCount: 1, repeatEnd: 0 });   // 終わりの合図なしで2回
  assert.equal(t.engine.counters.gifts, 7);
  const same = common(); t.engine.ingest('gift', { ...g, user: user('8'), common: same, repeatCount: 3 }); t.engine.ingest('gift', { ...g, user: user('8'), common: same, repeatCount: 3 });
  assert.equal(t.engine.counters.gifts, 10);
}));

test('送った人が分からないギフトも数える（人数・ランキングには入れない）', run(t => {
  t.engine.ingest('gift', { common: common(), giftId: '5655', repeatCount: 2, repeatEnd: 1, gift: { name: 'Rose', diamondCount: 1, type: 1 } });
  assert.equal(t.engine.counters.gifts, 2); assert.equal(t.engine.counters.gifters, 0);
  assert.equal(t.store.sessionTotals(t.engine.session.id).gifters, 0);
  assert.equal(t.engine.rankingView().coins.length, 0);
}));

test('部品が読めずに捨てるギフトの通知を、読めるところから拾って数える', run(t => {
  const good = Buffer.from(giftBytes()), bad = Buffer.from(giftBytes({ broken: true }));
  const read = p => { try { return { decodedData: { type: 'WebcastGiftMessage', data: deserializeMessage('WebcastGiftMessage', p) } }; } catch (e) { return { decodeError: e }; } };
  assert.ok(read(good).decodedData); assert.ok(read(bad).decodeError, '部品は壊れた通知を読めない');
  const { gifts, missed } = inspectMessages([{ method: 'WebcastGiftMessage', payload: good, ...read(good) }, { method: 'WebcastGiftMessage', payload: bad, ...read(bad) },
    { method: 'WebcastSomethingGiftMessage', payload: good }, { method: 'WebcastEnvelopeMessage', payload: good, decodedData: {} }, { method: 'WebcastChatMessage', payload: good, decodedData: {} }]);
  assert.equal(gifts.length, 1);
  assert.deepEqual(missed.map(m => m.reason), ['salvaged', 'unknown', 'unused']);
  assert.ok(!JSON.stringify(missed).includes('さくら'));   // 形だけを残し、名前は残さない
  const v = t.engine.ingest('gift', gifts[0]);
  assert.equal(v.giftName, 'New Gift'); assert.equal(v.nickname, 'さくら'); assert.equal(v.count, 3); assert.equal(v.coins, 60); assert.equal(v.flags.salvaged, true);
  assert.equal(t.engine.ingest('gift', gifts[0]), null);   // 同じ通知は二重に数えない
  t.conn().emit('missed', missed); t.conn().emit('missed', missed);
  const m = t.engine.giftDiagnostics().missed;
  assert.equal(m.find(x => x.reason === 'unknown').count, 2);
  assert.equal(salvageGift(Buffer.from([0xff, 0xff])), null); assert.equal(salvageGift(good.subarray(0, 20)).giftId, '99001');
}));

test('受信部品：捨てる前に中を見る差し込み口が残っている', () => {
  assert.equal(typeof TikTokLiveConnection.prototype.processProtoMessageFetchResult, 'function');
  assert.equal(typeof TikTokLiveConnection.prototype.fetchAvailableGifts, 'function');
});

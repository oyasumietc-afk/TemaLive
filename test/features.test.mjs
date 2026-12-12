// 初見・常連の判定、ランキング、設定の書き出し・読み込み
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../src/db.mjs';
import { Engine } from '../src/engine.mjs';
import { exportBundle, importBundle, inspectBundle } from '../src/portable.mjs';

const DAY = 86400000;
const user = (id, nickname = 'A') => ({ id, nickname, displayId: 'h' + id });
let msg = 0;
const common = () => ({ msgId: 'f' + ++msg });
class FakeConn extends EventEmitter { close() { this.emit('closed', 'user'); } }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-f-'));
  const store = new Store(dir);
  let conn;
  const engine = new Engine({ store, obs: {}, connectionFactory: () => (conn = new FakeConn()) });
  return { dir, store, engine, conn: () => conn, done: () => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
/** 過去の配信を n 回、指定の日数前に作る */
function pastVisits(store, userId, daysAgoList, account = 'streamer') {
  for (const d of daysAgoList) {
    const at = Date.now() - d * DAY;
    const s = store.startSession({ mode: 'live', account, at });
    store.insertEvent(s.id, { type: 'member', at, userId, nickname: 'x', dedupe: `m:${userId}:${d}` });
    store.touchListener(account, { userId, nickname: 'x', at });
    store.endSession(s.id, at + 1000);
  }
}

test('初見・久しぶり・常連を過去の配信から判定し、配信内では1回だけ', () => {
  const t = setup();
  try {
    pastVisits(t.store, 'reg', [1, 2, 3, 4, 5]);     // 5回・最近 → 常連
    pastVisits(t.store, 'away', [30, 31]);           // 30日前 → 久しぶり
    pastVisits(t.store, 'some', [2]);                // 1回 → 区分なし
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const enter = id => t.engine.ingest('member', { common: common(), user: user(id) });
    assert.equal(enter('newbie').visitor.type, 'new');
    assert.equal(enter('newbie').visitor, undefined, '同じ配信の2回目は判定しない');
    const r = enter('reg'); assert.equal(r.visitor.type, 'regular'); assert.equal(r.visitor.visits, 5);
    const a = enter('away'); assert.equal(a.visitor.type, 'returning'); assert.equal(a.visitor.daysAway, 30);
    assert.equal(enter('some').visitor, undefined);
    assert.equal(t.engine.counters.newcomers, 1);
    // 作り直し（アプリ再起動・再接続）でも、すでに来た人をもう一度歓迎しない
    const seen = new Set(t.engine.seen); t.engine.seen.clear();
    for (const u of t.store.sessionUserIds(t.engine.session.id)) t.engine.seen.add(u);
    assert.deepEqual([...t.engine.seen].sort(), [...seen].sort());
    // 判定の基準は設定で変えられる
    t.engine.saveSettings({ welcome: { regularVisits: 2, returningDays: 60 } });
    assert.deepEqual(t.engine.settings.welcome, { regularVisits: 2, returningDays: 60 });
    assert.equal(t.store.visitorStatus('streamer', 'away', t.engine.session.id, { regularVisits: 2, returningDays: 60 }).type, 'regular');
    // 別アカウントの記録は混ぜない
    assert.equal(t.store.visitorStatus('other', 'reg', t.engine.session.id).type, 'new');
  } finally { t.done(); }
});

test('来訪トリガーは選んだ区分だけで発動する', () => {
  const t = setup();
  try {
    pastVisits(t.store, 'reg', [1, 2, 3, 4, 5]);
    const fired = [];
    t.engine.runner.fire = (trigger, vars) => { fired.push([trigger.name, vars.nickname, vars.visitor]); return 1; };
    t.engine.setTriggers([
      { name: '初見歓迎', event: 'welcome', visitorTypes: ['new'], actions: [{ type: 'overlay_text', text: 'ようこそ {nickname}' }] },
      { name: '常連', event: 'welcome', visitorTypes: ['regular', 'returning'], actions: [{ type: 'overlay_text', text: 'おかえり' }] },
    ]);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('chat', { common: common(), user: user('n1', 'はじめ'), content: 'こんにちは' });
    t.engine.ingest('chat', { common: common(), user: user('n1', 'はじめ'), content: '2回目' });
    t.engine.ingest('like', { common: common(), user: user('reg', 'つね'), count: 3 });
    assert.deepEqual(fired, [['初見歓迎', 'はじめ', '初見'], ['常連', 'つね', '常連']]);
  } finally { t.done(); }
});

test('テスト送信で来訪区分を指定できる（記録の判定には残らない）', () => {
  const t = setup();
  try {
    const v = t.engine.ingest('member', { common: common(), user: user('t1', 'テスト') }, { test: true, visitor: 'regular' });
    assert.equal(v.visitor.type, 'regular');
    assert.equal(t.engine.session.mode, 'test');
    assert.equal(t.store.visitorStatus('streamer', 't1', 'none').type, 'new');
  } finally { t.done(); }
});

test('ランキングはコイン順・いいね順で、配信のやり直しでも復元される', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const gift = (id, name, coins, n = 1) => t.engine.ingest('gift', { common: common(), user: user(id, name), giftId: 'g' + coins, repeatCount: n, repeatEnd: 1, gift: { name: 'G', diamondCount: coins, type: 0 } });
    gift('a', 'あ', 10); gift('b', 'い', 100); gift('a', 'あ', 10, 3);
    t.engine.ingest('like', { common: common(), user: user('c', 'う'), count: 50 });
    t.engine.ingest('like', { common: common(), user: user('a', 'あ'), count: 5 });
    t.engine.ingest('like', { common: common(), user: user('x', '見') }, { test: true }); // 配信中のテストは数えない
    let r = t.engine.rankingView();
    assert.deepEqual(r.coins.map(x => [x.nickname, x.coins]), [['い', 100], ['あ', 40]]);
    assert.deepEqual(r.likes.map(x => [x.nickname, x.likes]), [['う', 50], ['あ', 5]]);
    // 記録から組み直しても同じ
    assert.deepEqual(t.store.sessionRanking(t.engine.session.id).find(x => x.userId === 'a').coins, 40);
    t.engine.ranking.clear();
    for (const x of t.store.sessionRanking(t.engine.session.id)) t.engine.ranking.set(x.userId, x);
    r = t.engine.rankingView();
    assert.deepEqual(r.coins.map(x => x.coins), [100, 40]);
  } finally { t.done(); }
});

test('設定の書き出し・読み込み：秘密は出さず、追加／置き換え・素材も扱う', async () => {
  const a = setup(), b = setup();
  try {
    const mediaA = join(a.dir, 'media'), mediaB = join(b.dir, 'media');
    mkdirSync(mediaA, { recursive: true }); mkdirSync(mediaB, { recursive: true });
    writeFileSync(join(mediaA, 'se.mp3'), 'AUDIO');
    writeFileSync(join(mediaA, 'memo.txt'), 'not media');
    a.engine.saveSettings({ account: 'secretname', signApiKey: 'KEY123', obs: { password: 'pw', url: 'ws://127.0.0.1:4466' }, welcome: { regularVisits: 9 } });
    a.engine.setGoals([{ id: 'g1', title: 'いいね1万', metric: 'likes', target: 10000 }]);
    a.engine.setTriggers([{ id: 't1', name: 'バラ', event: 'gift', gift: 'Rose', actions: [{ type: 'overlay_media', file: 'se.mp3' }] }]);

    const bundle = await exportBundle({ engine: a.engine, mediaDir: mediaA, includeMedia: true, appVersion: '0.1.0' });
    const text = JSON.stringify(bundle);
    for (const secret of ['secretname', 'KEY123', '"pw"']) assert.ok(!text.includes(secret), `${secret} が書き出されている`);
    assert.deepEqual(bundle.media.map(m => m.name), ['se.mp3']);
    assert.deepEqual(inspectBundle(bundle), { goals: 1, triggers: 1, media: ['se.mp3'], hasSettings: true });

    b.engine.setTriggers([{ id: 'keep', name: '残す', event: 'follow', actions: [] }]);
    writeFileSync(join(mediaB, 'se.mp3'), 'OLD');
    let r = await importBundle({ engine: b.engine, mediaDir: mediaB, bundle: JSON.parse(text), mode: 'merge' });
    assert.deepEqual(b.engine.triggers.map(x => x.id), ['keep', 't1']);
    assert.equal(r.goals, 1);
    assert.deepEqual(r.media, { written: [], skipped: ['se.mp3'] });
    assert.equal(readFileSync(join(mediaB, 'se.mp3'), 'utf8'), 'OLD');
    assert.equal(b.engine.settings.welcome.regularVisits, 9);
    assert.equal(b.engine.settings.obs.url, 'ws://127.0.0.1:4466');
    assert.equal(b.engine.settings.obs.password, '');

    r = await importBundle({ engine: b.engine, mediaDir: mediaB, bundle: JSON.parse(text), mode: 'replace', overwriteMedia: true });
    assert.deepEqual(b.engine.triggers.map(x => x.id), ['t1']);
    assert.equal(readFileSync(join(mediaB, 'se.mp3'), 'utf8'), 'AUDIO');

    await assert.rejects(importBundle({ engine: b.engine, mediaDir: mediaB, bundle: { format: 'x' } }), /設定ファイルではありません/);
    await assert.rejects(importBundle({ engine: b.engine, mediaDir: mediaB, bundle: { ...bundle, media: [{ name: '../evil.mp3', data: '' }] } }).then(() => {
      if (existsSync(join(b.dir, 'evil.mp3'))) throw new Error('フォルダの外に書いた');
      throw new Error('ok-sanitized');
    }), /ok-sanitized/);
    await assert.rejects(importBundle({ engine: b.engine, mediaDir: mediaB, bundle: { ...bundle, media: [{ name: 'run.exe', data: '' }] } }), /対応していないファイル形式/);
  } finally { a.done(); b.done(); }
});

// ---------- 実配信のデータから見つかった点 ----------
const gift = (t, id, name, giftId, giftName, coins, n = 1) =>
  t.engine.ingest('gift', { common: common(), user: user(id, name), giftId, repeatCount: n, repeatEnd: 1, gift: { id: giftId, name: giftName, diamondCount: coins, type: 0 } });

test('集計から外すギフト：記録は残し、数えない（過去の配信にもさかのぼる・外せば戻る）', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    gift(t, 'a', 'あ', '13651', 'Popular Vote', 1); gift(t, 'a', 'あ', '67433', 'セトピ', 1); gift(t, 'b', 'い', '5655', 'Rose', 1, 3);
    const id = t.engine.session.id;
    assert.equal(t.engine.counters.coins, 5);
    t.engine.saveSettings({ excludedGifts: 'セトピ、 ' });
    assert.equal(t.engine.settings.excludedGifts, 'セトピ');
    assert.equal(t.engine.counters.coins, 4, '今の配信も数え直す');
    assert.equal(t.store.sessionTotals(id).gifts, 4);
    const ev = gift(t, 'c', 'う', '67433', 'セトピ', 1);
    assert.equal(ev.excluded, true);
    assert.equal(t.engine.counters.coins, 4); assert.equal(t.engine.counters.gifters, 2);
    assert.equal(t.engine.rankingView().coins.find(r => r.userId === 'c'), undefined);
    const bd = t.store.sessionDetail(id).giftBreakdown;
    assert.deepEqual(bd.map(g => [g.giftName, g.excluded]), [['Rose', 0], ['Popular Vote', 0], ['セトピ', 1]]);
    assert.equal(t.store.sessionDetail(id).topGifters.find(g => g.userId === 'c'), undefined);
    assert.equal(t.store.listListeners({ account: 'streamer' }).find(l => l.user_id === 'a').coins, 1);
    assert.equal(t.store.knownGifts().find(g => g.id === '67433').excluded, true);
    t.engine.saveSettings({ excludedGifts: '' });
    assert.equal(t.engine.counters.coins, 6);
    t.engine.saveSettings({ excludedGifts: '13651' }); // IDでも指定できる
    assert.equal(t.engine.counters.coins, 5);
  } finally { t.done(); }
});

test('歓迎は「入室で」か「最初の反応で」かを選べる（どちらも1人1回）', () => {
  const t = setup();
  try {
    const fired = [];
    t.engine.runner.fire = (trigger, vars) => { fired.push(`${trigger.name}:${vars.nickname}`); return 1; };
    t.engine.setTriggers([
      { name: '入室', event: 'welcome', visitorTypes: ['new'], welcomeOnJoin: true, actions: [{ type: 'wait', seconds: 1 }] },
      { name: '反応', event: 'welcome', visitorTypes: ['new'], welcomeOnJoin: false, actions: [{ type: 'wait', seconds: 1 }] },
    ]);
    assert.equal(t.engine.triggers[0].welcomeOnJoin, true); assert.equal(t.engine.triggers[1].welcomeOnJoin, false);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const enter = id => t.engine.ingest('member', { common: common(), user: user(id, id) });
    const say = id => t.engine.ingest('chat', { common: common(), user: user(id, id), content: 'hi' });
    enter('見るだけ'); enter('見るだけ');           // 入室だけ
    enter('話す'); say('話す'); say('話す');         // 入室してからコメント
    say('いきなり');                                 // 入室通知なしでコメント
    assert.deepEqual(fired, ['入室:見るだけ', '入室:話す', '反応:話す', '入室:いきなり', '反応:いきなり']);
    assert.equal(t.engine.counters.newcomers, 3);
  } finally { t.done(); }
});

test('作り直し（再接続・再起動）の後も、ギフトした人数・初見の人数・歓迎済みが正しい', () => {
  const t = setup();
  try {
    pastVisits(t.store, 'old', [3]);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    gift(t, 'a', 'あ', '5655', 'Rose', 1); gift(t, 'b', 'い', '5655', 'Rose', 1);
    t.engine.ingest('member', { common: common(), user: user('old', 'む') });
    t.engine.ingest('member', { common: common(), user: user('m', 'み') });
    // 同じ配信のまま数え直す
    t.engine.saveSettings({ excludedGifts: 'nothing' });
    assert.equal(t.engine.counters.gifters, 2); assert.equal(t.engine.counters.newcomers, 3);
    gift(t, 'c', 'う', '5655', 'Rose', 1);
    assert.equal(t.engine.counters.gifters, 3, '以前は2のまま止まっていた');
    const fired = [];
    t.engine.runner.fire = (trigger, vars) => { fired.push(vars.nickname); return 1; };
    t.engine.setTriggers([{ name: '反応', event: 'welcome', visitorTypes: ['new'], welcomeOnJoin: false, actions: [{ type: 'wait', seconds: 1 }] }]);
    t.engine.ingest('chat', { common: common(), user: user('a', 'あ'), content: 'x' });  // ギフト済み → 歓迎済み
    t.engine.ingest('chat', { common: common(), user: user('m', 'み'), content: 'x' });  // 入室だけだった → ここで歓迎
    assert.deepEqual(fired, ['み']);
  } finally { t.done(); }
});

test('見えない文字だけの名前は @ID で表示する', async () => {
  const { normalize, isBlankName } = await import('../src/normalize.mjs');
  assert.equal(normalize('chat', { user: { id: '1', nickname: '￴', displayId: 'abc' }, content: 'x' }).nickname, 'abc');
  assert.equal(normalize('chat', { user: { id: '1', nickname: '​ ㅤ', displayId: 'abc' }, content: 'x' }).nickname, 'abc');
  for (const ok of ['✿', 'ゆな', 'ﾟ.⋆✶ K', '🗝️🦈']) assert.equal(isBlankName(ok), false, ok);
});

// ---------- アカウントごとの目標・トリガー ----------
test('目標・トリガーはアカウントごとに分かれ、接続したアカウントの分だけが動く', () => {
  const t = setup();
  try {
    const fired = [];
    t.engine.runner.fire = trig => { fired.push(`${t.engine.session.account}:${trig.name}`); return 1; };
    const rose = (name) => ({ name, event: 'gift', gift: 'Rose', actions: [{ type: 'wait', seconds: 1 }] });
    // ID未設定のまま作った分は、初めて選んだアカウントに引き継がれる
    t.engine.setTriggers([rose('自分のSE')]);
    t.engine.setGoals([{ id: 'g', title: '自分の目標', metric: 'likes', target: 100 }]);
    t.engine.saveSettings({ account: 'me_account' });
    assert.deepEqual(t.engine.triggers.map(x => x.name), ['自分のSE']);
    // 相手のアカウントは空から
    t.engine.saveSettings({ account: 'friend_account' });
    assert.deepEqual([t.engine.goals.length, t.engine.triggers.length], [0, 0]);
    t.engine.setTriggers([rose('相手のSE')]);
    // 写す
    assert.deepEqual(t.engine.copyProfile('me_account', { triggers: false }), { goals: 1, triggers: 1 });
    // 接続すると、そのアカウントの分に切り替わる
    t.engine.connect('me_account'); t.conn().emit('connected', {});
    assert.equal(t.engine.goals[0].title, '自分の目標');
    gift(t, 'v', 'ゆな', '5655', 'Rose', 1);
    assert.throws(() => t.engine.saveSettings({ account: 'friend_account' }), /切り替えられません/);
    t.engine.disconnect();
    t.engine.connect('friend_account'); t.conn().emit('connected', {});
    gift(t, 'v', 'ゆな', '5655', 'Rose', 1);
    t.engine.disconnect();
    assert.deepEqual(fired, ['me_account:自分のSE', 'friend_account:相手のSE']);
    assert.deepEqual(t.engine.listProfiles().map(p => [p.account, p.goals, p.triggers]), [['friend_account', 1, 1], ['me_account', 1, 1]]);
    assert.throws(() => t.engine.saveSettings({ account: 'bad id!' }), /ユーザー名/);
  } finally { t.done(); }
});

test('以前の版の共通の目標・トリガーは、選ばれていたアカウントに引き継ぐ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-m-'));
  const store = new Store(dir);
  try {
    store.set('settings', { account: 'yasumi' });
    store.set('goals', [{ id: 'g1', title: '旧目標', metric: 'likes', target: 10 }]);
    store.set('triggers', [{ id: 't1', name: '旧トリガー', event: 'follow', actions: [] }]);
    const engine = new Engine({ store, obs: {}, connectionFactory: () => new FakeConn() });
    assert.equal(engine.goals[0].title, '旧目標'); assert.equal(engine.triggers[0].name, '旧トリガー');
    assert.equal(store.get('goals'), null); assert.equal(store.get('triggers'), null);
    assert.equal(store.get('profile:yasumi:goals')[0].id, 'g1');
    engine.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------- ギフトが積み重なる演出 ----------
test('瓶の演出：ギフト画像を覚え、記録から中身を作り直す（集計外・テスト・空にした分は入れない）', () => {
  const t = setup();
  try {
    const icon = 'https://p16-webcast.tiktokcdn.com/img/x/rose.png';
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('gift', { common: common(), user: user('a', 'あ'), giftId: '5655', repeatCount: 3, repeatEnd: 1, gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 0, image: { urlList: [icon] } } });
    gift(t, 'b', 'い', '67433', 'セトピ', 1);
    t.engine.ingest('gift', { common: common(), user: user('x', '試'), giftId: '5655', repeatCount: 1, repeatEnd: 1, gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 0 } }, { test: true });
    let st = t.engine.jarState();
    assert.deepEqual(st.items.map(i => [i.giftName, i.count, i.icon]), [['Rose', 3, icon], ['セトピ', 1, null]]);
    t.engine.saveSettings({ excludedGifts: 'セトピ' });
    assert.deepEqual(t.engine.jarState().items.map(i => i.giftName), ['Rose']);
    assert.equal(t.store.giftIconByName('rose').url, icon);
    assert.equal(t.store.knownGifts().find(g => g.id === '5655').icon, icon);
    // 空にすると、それ以降の分だけ
    t.engine.clearJar();
    assert.equal(t.engine.jarState().items.length, 0);
    // 配信が終わっても、次の配信までは最後の配信の中身を出す
    const id = t.engine.session.id;
    t.engine.disconnect();
    assert.equal(t.engine.jarState().sessionId, id);
  } finally { t.done(); }
});

// ---------- ギフトの日本語名 ----------
test('ギフトの日本語名：表示・トリガー・目標・集計外の指定に使え、記録は届いた名前のまま', () => {
  const t = setup();
  try {
    // 本人から聞いた2つは最初から入っている
    assert.equal(t.engine.settings.giftNamesJa['7934'], 'ハートミー');
    t.engine.saveSettings({ giftNamesJa: { 5655: 'バラ', 7934: 'ハートミー', bad: '', 'x y': 'NG' } });
    assert.deepEqual(t.engine.settings.giftNamesJa, { 5655: 'バラ', 7934: 'ハートミー' });
    const fired = [];
    t.engine.runner.fire = (trigger, vars) => { fired.push([trigger.name, vars.gift]); return 1; };
    t.engine.setTriggers([{ name: 'バラSE', event: 'gift', gift: 'バラ', actions: [{ type: 'overlay_text', text: '{gift}' }] }]);
    t.engine.setGoals([{ id: 'g', title: 'バラ10個', metric: 'gift', gift: 'バラ', target: 10 }]);
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const r = t.engine.ingest('gift', { common: common(), user: user('a', 'あ'), giftId: '5655', repeatCount: 4, repeatEnd: 1, gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 0 } });
    assert.equal(r.giftLabel, 'バラ');
    assert.deepEqual(fired, [['バラSE', 'バラ']]);
    assert.equal(t.engine.goalViews?.()?.[0]?.current ?? t.engine.counters.giftCounts['5655'].count, 4);
    assert.equal(t.store.sessionDetail(t.engine.session.id).giftBreakdown[0].giftName, 'Rose');
    assert.equal(t.store.sessionDetail(t.engine.session.id).giftBreakdown[0].giftLabel, 'バラ');
    assert.equal(t.engine.jarState().items[0].giftLabel, 'バラ');
    // 日本語名で「集計から外す」と指定しても外れる
    t.engine.saveSettings({ excludedGifts: 'バラ' });
    assert.equal(t.engine.counters.coins, 0);
    assert.equal(t.store.knownGifts().find(g => g.id === '5655').label, 'バラ');
  } finally { t.done(); }
});

// ---------- ランダムギフトの結果 ----------
test('ランダムギフト：受信データの印で自動判別し、判別できないものは手で印をつけてメモできる', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const send = (gift, extra = {}) => t.engine.ingest('gift', { common: common(), user: user('a', 'あ'), giftId: gift.id, repeatCount: 1, repeatEnd: 1, ...extra, gift: { diamondCount: 10, type: 0, ...gift } });
    // 受信データに印がある → 自動で判別。箱の中身が届けばメモの初めの文になる
    const auto = send({ id: '9001', name: 'Mystery', isRandomGift: true }, { giftsInBox: { giftsInfoInBox: [{ giftId: '5655' }] } });
    assert.equal(auto.random, 1);
    assert.match(auto.memo, /中身: ID 5655/);
    // 普通のギフトは印なし、受信時の印も残さない
    const plain = send({ id: '5655', name: 'Rose' });
    assert.equal(plain.random ?? 0, 0);
    assert.equal(t.store.db.prepare('SELECT flags FROM events WHERE id=?').get(plain.id).flags, null);
    assert.deepEqual(JSON.parse(t.store.db.prepare('SELECT flags FROM events WHERE id=?').get(auto.id).flags), { isRandomGift: true, giftsInBox: ['5655'] });
    // 判別できなかったものに手で印をつけ、結果をメモする
    const row = t.engine.setRandom(plain.id, { random: true });
    assert.equal(row.random, 2);
    t.engine.setRandom(plain.id, { memo: '  ユニバースが出た ' });
    let list = t.engine.randomState().rows;
    assert.deepEqual(list.map(r => [r.giftName, r.random, r.memo]), [['Rose', 2, 'ユニバースが出た'], ['Mystery', 1, auto.memo]]);
    assert.equal(t.engine.recent.find(v => v.id === plain.id).memo, 'ユニバースが出た');
    // 印を外すと一覧から消える（メモは残る）。自動のものを外しても戻らない
    t.engine.setRandom(plain.id, { random: false });
    t.engine.setRandom(auto.id, { random: false });
    assert.equal(t.engine.randomState().rows.length, 0);
    assert.equal(t.store.db.prepare('SELECT memo FROM events WHERE id=?').get(plain.id).memo, 'ユニバースが出た');
    // ギフト以外には印をつけられない
    const like = t.engine.ingest('like', { common: common(), user: user('b'), count: 3 });
    assert.throws(() => t.engine.setRandom(like.id, { random: true }), /見つかりません/);
  } finally { t.done(); }
});

test('前の版の記録（ランダムギフトの列が無い）もそのまま開ける', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-mig-'));
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(join(dir, 'livedeck.sqlite'));
    old.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, mode TEXT NOT NULL, account TEXT NOT NULL DEFAULT '', started INTEGER NOT NULL, ended INTEGER, peak_viewers INTEGER DEFAULT 0, room_likes INTEGER DEFAULT 0, title TEXT DEFAULT '');
      CREATE TABLE events(id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, dedupe TEXT, type TEXT NOT NULL, at INTEGER NOT NULL, user_id TEXT NOT NULL DEFAULT '', nickname TEXT DEFAULT '',
        gift_id TEXT, gift_name TEXT, unit_coins INTEGER DEFAULT 0, count INTEGER DEFAULT 0, coins INTEGER DEFAULT 0, comment TEXT, test INTEGER NOT NULL DEFAULT 0, UNIQUE(session, dedupe));
      INSERT INTO sessions VALUES('s1','live','streamer',1,2,0,0,'');
      INSERT INTO events(session,type,at,user_id,nickname,gift_id,gift_name,unit_coins,count,coins) VALUES('s1','gift',1,'u','あ','5655','Rose',1,3,3);
      PRAGMA user_version=1;`);
    old.close();
    const store = new Store(dir);
    try {
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
      const ev = store.db.prepare('SELECT * FROM events').get();
      assert.equal(ev.random, 0);
      assert.equal(store.setEventRandom(ev.id, { random: true, memo: 'メモ' }).memo, 'メモ');
      assert.equal(store.sessionTotals('s1').coins, 3);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 公式画面から集めた日本語名の突き合わせ ----------
test('公式画面から集めた日本語名を、ギフト画像のファイル名で突き合わせて空欄だけに入れる', () => {
  const t = setup();
  try {
    const url = h => `https://p16-webcast.tiktokcdn.com/img/maliva/webcast-va/${h}.png~tplv-obj.png`;
    const H1 = 'a4c4dc437fd3a6632aba149769491f49', H2 = '4e7ad6bdf0a1d860c538f38026d4e812', H3 = '0123456789abcdef0123456789abcdef';
    t.engine.saveSettings({ giftNamesJa: { 7934: 'ハートミー' } });
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const send = (id, name, h) => t.engine.ingest('gift', { common: common(), user: user('a'), giftId: id, repeatCount: 1, repeatEnd: 1, gift: { id, name, diamondCount: 5, type: 0, image: { urlList: [url(h)] } } });
    send('5487', 'Finger Heart', H1);
    send('7934', 'Heart Me', '9fbb2cb6145f139544fb60fb7798fffa');
    // 照合できたものだけ入る。手で入れた名前は変えない。おかしな値は無視
    const added = t.engine.harvestGiftNames([{ hash: H1, name: 'フィンガーハート' }, { hash: '9fbb2cb6145f139544fb60fb7798fffa', name: '別の名前' }, { hash: 'zz', name: 'x' }, { hash: H3, name: '' }]);
    assert.deepEqual(added, [{ id: '5487', name: 'フィンガーハート' }]);
    assert.equal(t.engine.settings.giftNamesJa['5487'], 'フィンガーハート');
    assert.equal(t.engine.settings.giftNamesJa['7934'], 'ハートミー');
    assert.deepEqual(t.engine.settings.giftNamesAuto, { 5487: 'フィンガーハート' });
    assert.equal(t.store.giftLabel('5487', 'Finger Heart'), 'フィンガーハート');
    // まだ届いていないギフトの名前は覚えておき、届いたときに入れる
    assert.deepEqual(t.engine.harvestGiftNames([{ hash: H2, name: 'ドーナツ' }]), []);
    const r = send('5879', 'Doughnut', H2);
    assert.equal(t.engine.settings.giftNamesJa['5879'], 'ドーナツ');
    assert.equal(t.store.giftLabel('5879', 'Doughnut'), 'ドーナツ');
    assert.equal(r.giftLabel, 'Doughnut', 'その1回目の表示はまだ届いた名前');
    // 手で書き換えたら「集めた名前」の印は外れ、以後は上書きしない
    t.engine.saveSettings({ giftNamesJa: { ...t.engine.settings.giftNamesJa, 5487: '指ハート' } });
    assert.equal(t.engine.settings.giftNamesAuto['5487'], undefined);
    t.engine.harvestGiftNames([{ hash: H1, name: 'フィンガーハート' }]);
    assert.equal(t.engine.settings.giftNamesJa['5487'], '指ハート');
    // 設定（オン・オフ）
    assert.equal(t.engine.settings.collectGiftNames, false);
    t.engine.saveSettings({ collectGiftNames: true });
    assert.equal(t.engine.settings.collectGiftNames, true);
  } finally { t.done(); }
});

// ---------- 最近の反応：いいねをまとめる ----------
test('最近の反応では、同じ人のいいねを1行にまとめ、いいねの行は20行までにする', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const like = (u, n) => t.engine.ingest('like', { common: common(), user: user(u), likeCount: n, totalLikeCount: 0 });
    like('a', 15); like('a', 15); t.engine.ingest('chat', { common: common(), user: user('b'), comment: 'こんにちは' }); like('a', 15);
    const rows = t.engine.recent.filter(e => e.type === 'like');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 45);
    assert.equal(t.engine.recent[0].type, 'like', '最新のいいねで先頭に来る');
    assert.equal(t.engine.counters.likes, 45, '集計は変わらない');
    for (let i = 0; i < 30; i++) like('u' + i, 15);
    assert.equal(t.engine.recent.filter(e => e.type === 'like').length, 20);
    assert.ok(t.engine.recent.some(e => e.type === 'chat'), 'コメントは押し出されない');
  } finally { t.done(); }
});

test('新しい版のお知らせ：GitHubの最新リリースと比べ、新しいときだけ知らせる', async () => {
  const { compareVersions, createUpdateChecker } = await import('../src/update.mjs');
  assert.ok(compareVersions('v0.10.0', '0.9.0') > 0);
  assert.equal(compareVersions('0.9.0', 'v0.9.0'), 0);
  assert.ok(compareVersions('0.9.1', '0.10.0') < 0);
  const reply = (status, body) => async () => ({ status, ok: status < 300, json: async () => body });
  // 配布先が決まっていなければ、通信しない
  let called = 0;
  const none = createUpdateChecker({ version: '0.9.0', repo: '', fetchImpl: async () => { called++; } });
  assert.equal((await none.check()).state, 'unconfigured'); assert.equal(called, 0);
  const newer = createUpdateChecker({ version: '0.9.0', repo: 'someone/TemaLive', fetchImpl: reply(200, { tag_name: 'v0.10.0', html_url: 'https://github.com/someone/TemaLive/releases/tag/v0.10.0', body: 'メモ' }) });
  const u = await newer.check();
  assert.equal(u.state, 'available'); assert.equal(u.latest, '0.10.0'); assert.equal(u.url, 'https://github.com/someone/TemaLive/releases/tag/v0.10.0');
  // よそのページへのリンクは使わない
  const odd = createUpdateChecker({ version: '0.9.0', repo: 'someone/TemaLive', fetchImpl: reply(200, { tag_name: 'v1.0.0', html_url: 'https://evil.example/x' }) });
  assert.equal((await odd.check()).url, 'https://github.com/someone/TemaLive/releases/latest');
  assert.equal((await createUpdateChecker({ version: '0.9.0', repo: 'someone/TemaLive', fetchImpl: reply(200, { tag_name: 'v0.9.0' }) }).check()).state, 'current');
  assert.equal((await createUpdateChecker({ version: '0.9.0', repo: 'someone/TemaLive', fetchImpl: reply(404, {}) }).check()).state, 'current');
  assert.equal((await createUpdateChecker({ version: '0.9.0', repo: 'someone/TemaLive', fetchImpl: async () => { throw new Error('offline'); } }).check()).state, 'failed');
});

test('配信ごとのリスナー一覧：1人1行で集計し、初見を判別する（テスト送信と他の配信は含めない）', () => {
  const { store, done } = setup();
  try {
    pastVisits(store, 'old', [3]);
    const at = Date.now();
    const s = store.startSession({ mode: 'live', account: 'streamer', at });
    const ev = (userId, type, extra = {}) => store.insertEvent(s.id, { type, at: at + ++msg, userId, nickname: 'n' + userId, dedupe: 'sl' + msg, ...extra });
    ev('old', 'gift', { giftName: 'Rose', giftId: '1', unitCoins: 1, count: 5, coins: 5 });
    ev('old', 'chat', { comment: 'こんにちは' });
    ev('new', 'like', { count: 30 });
    ev('new', 'like', { count: 20 });
    ev('new', 'follow');
    ev('new', 'chat', { comment: 'a' }); ev('new', 'chat', { comment: 'b' });
    ev('tester', 'gift', { giftName: 'Rose', giftId: '1', unitCoins: 1, count: 100, coins: 100, test: 1 });
    const { listeners } = store.sessionListeners(s.id);
    const by = Object.fromEntries(listeners.map(r => [r.userId, r]));
    assert.deepEqual(Object.keys(by).sort(), ['new', 'old']);
    assert.equal(by.old.coins, 5); assert.equal(by.old.comments, 1); assert.equal(by.old.isNew, 0);
    assert.equal(by.new.likes, 50); assert.equal(by.new.comments, 2); assert.equal(by.new.follows, 1); assert.equal(by.new.isNew, 1);
    assert.equal(store.sessionListeners('nope'), null);
  } finally { done(); }
});

test('リスナー情報：バッジからレベルを読み、フォロー・ハートミーの日は自動で入り、手入力は上書きしない', async () => {
  const { normalize } = await import('../src/normalize.mjs');
  const e = normalize('chat', { content: 'hi', user: { id: '9', nickname: 'N', displayId: 'n',
    badgeList: [{ sceneType: 8, privilegeLogExtra: { level: '23' } }, { sceneType: 10, privilegeLogExtra: { level: '7' } }], followInfo: { followStatus: '1' } } });
  assert.equal(e.gifterLevel, 23); assert.equal(e.memberLevel, 7); assert.equal(e.followStatus, 1);
  const none = normalize('chat', { content: 'hi', user: { id: '9', nickname: 'N' } });
  assert.equal(none.gifterLevel, null); assert.equal(none.memberLevel, null); assert.equal(none.followStatus, null);

  const { store, done } = setup();
  try {
    const at = Date.now() - 3 * DAY;
    const s = store.startSession({ mode: 'live', account: 'streamer', at });
    const touch = r => { store.insertEvent(s.id, r); store.touchListener('streamer', r); };
    touch({ type: 'chat', at, userId: '9', nickname: 'N', comment: 'hi', dedupe: 'li1', gifterLevel: 23, memberLevel: 7, followStatus: 1 });
    touch({ type: 'follow', at: at + 1000, userId: '9', nickname: 'N', dedupe: 'li2' });
    touch({ type: 'gift', at: at + 2000, userId: '9', nickname: 'N', giftId: '7934', giftName: 'Heart Me', unitCoins: 1, count: 1, coins: 1, dedupe: 'li3' });
    touch({ type: 'follow', at: at + 9000, userId: '9', nickname: 'N', dedupe: 'li4' });
    let p = store.listenerDetail('streamer', '9').profile;
    assert.equal(p.follow_since, at + 1000); assert.equal(p.follow_src, 'auto');
    assert.equal(p.heart_since, at + 2000); assert.equal(p.member_level, 7); assert.equal(p.gifter_level, 23); assert.equal(p.follow_status, 1);

    // 手入力の日付は自動で上書きしない。前の版で手で入れたレベルは、新しく見えた値で置きかわる
    const old = Date.now() - 200 * DAY;
    store.setListenerInfo('streamer', '9', { followSince: old, memberLevel: 1 });   // レベルは手では入れられない（無視される）
    assert.equal(store.listenerDetail('streamer', '9').profile.member_level, 7);
    store.setLevel('streamer', '9', 'member', 8, 'manual');
    touch({ type: 'follow', at: Date.now(), userId: '9', nickname: 'N', dedupe: 'li5' });
    touch({ type: 'like', at: Date.now(), userId: '9', nickname: 'N', count: 1, dedupe: 'li6', memberLevel: 9 });
    const d = store.listenerDetail('streamer', '9');
    assert.equal(d.profile.follow_since, old); assert.equal(d.profile.follow_src, 'manual'); assert.equal(d.profile.heart_since, at + 2000);
    assert.equal(d.profile.member_level, 9); assert.equal(d.profile.member_level_src, 'auto');
    assert.deepEqual(d.levels.filter(l => l.kind === 'member').map(l => [l.level, l.src]), [[9, 'auto'], [8, 'manual'], [7, 'auto']]);
    store.setListenerInfo('streamer', '9', { heartSince: null });
    assert.equal(store.listenerDetail('streamer', '9').profile.heart_since, null);
    assert.equal(store.listListeners({ account: 'streamer', sort: 'member' })[0].member_level, 9);
    assert.equal(store.sessionListeners(s.id).listeners[0].memberLevel, 9);
    assert.equal(store.setListenerInfo('streamer', 'nobody', { followSince: old }), false);
  } finally { done(); }
});

test('リスナー情報：前の版の記録を開くと、記録に残っているフォロー・ハートミーから日付を埋める', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { store, dir, done } = setup();
  try {
    const at = Date.now() - 10 * DAY;
    const s = store.startSession({ mode: 'live', account: 'streamer', at });
    for (const r of [{ type: 'follow', at, userId: 'a', dedupe: 'b1' }, { type: 'gift', at: at + 5, userId: 'a', giftId: '7934', giftName: 'Heart Me', count: 1, coins: 1, dedupe: 'b2' },
      { type: 'chat', at, userId: 'b', comment: 'x', dedupe: 'b3' }]) { store.insertEvent(s.id, r); store.touchListener('streamer', r); }
    store.close();
    // 前の版の形に戻す（列を消す）
    const raw = new DatabaseSync(join(dir, 'livedeck.sqlite'));
    for (const c of ['follow_since', 'follow_src', 'heart_since', 'heart_src', 'member_level', 'member_level_at', 'member_level_src', 'gifter_level', 'gifter_level_at', 'gifter_level_src', 'follow_status']) raw.exec(`ALTER TABLE listeners DROP COLUMN ${c}`);
    raw.exec('DROP TABLE level_log'); raw.close();
    const again = new Store(dir);
    try {
      assert.equal(again.listenerDetail('streamer', 'a').profile.follow_since, at);
      assert.equal(again.listenerDetail('streamer', 'a').profile.heart_since, at + 5);
      assert.equal(again.listenerDetail('streamer', 'b').profile.follow_since, null);
    } finally { again.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('自動更新：その版のインストーラーだけを選び、大きさと SHA-256 が合ったときだけ残す', async () => {
  const { pickInstaller, downloadInstaller, createUpdateChecker } = await import('../src/update.mjs');
  const { createHash } = await import('node:crypto');
  const data = Buffer.from('fake installer bytes '.repeat(1000));
  const sha = createHash('sha256').update(data).digest('hex');
  const repo = 'someone/TemaLive';
  const asset = (over = {}) => ({ name: 'TemaLive-Setup-0.12.0.exe', size: data.length, digest: 'sha256:' + sha, browser_download_url: `https://github.com/${repo}/releases/download/v0.12.0/TemaLive-Setup-0.12.0.exe`, ...over });
  assert.deepEqual(pickInstaller([{ name: 'TemaLive-source.zip' }, asset()], repo, '0.12.0'), { name: 'TemaLive-Setup-0.12.0.exe', url: asset().browser_download_url, size: data.length, sha256: sha });
  assert.equal(pickInstaller([asset({ digest: null })], repo, '0.12.0'), null);                                     // 確かめる値が無い
  assert.equal(pickInstaller([asset({ browser_download_url: 'https://evil.example/x.exe' })], repo, '0.12.0'), null); // ほかの場所
  assert.equal(pickInstaller([asset()], repo, '0.13.0'), null);                                                    // 版が違う

  const reply = (status, body) => async () => ({ status, ok: status === 200, json: async () => body });
  const u = await createUpdateChecker({ version: '0.11.0', repo, fetchImpl: reply(200, { tag_name: 'v0.12.0', assets: [asset()] }) }).check();
  assert.equal(u.installer.sha256, sha);

  const dir = mkdtempSync(join(tmpdir(), 'temalive-upd-'));
  try {
    const body = buf => ({ ok: true, status: 200, body: (async function* () { for (let i = 0; i < buf.length; i += 4096) yield buf.subarray(i, i + 4096); })() });
    const seen = [];
    const file = await downloadInstaller(u.installer, dir, { fetchImpl: async () => body(data), onProgress: p => seen.push(p) });
    assert.equal(readFileSync(file).length, data.length); assert.equal(seen.at(-1), 1);
    const bad = Buffer.from(data); bad[0] ^= 1;
    await assert.rejects(downloadInstaller(u.installer, join(dir, 'b'), { fetchImpl: async () => body(bad) }), /DOWNLOAD_HASH/);
    assert.equal(existsSync(join(dir, 'b', 'TemaLive-Setup-0.12.0.exe')), false); assert.equal(existsSync(join(dir, 'b', 'TemaLive-Setup-0.12.0.exe.part')), false);
    await assert.rejects(downloadInstaller(u.installer, join(dir, 'c'), { fetchImpl: async () => body(Buffer.concat([data, data])) }), /DOWNLOAD_TOO_BIG/);
    await assert.rejects(downloadInstaller({ ...u.installer, name: '..\\evil.exe' }, dir, { fetchImpl: async () => body(data) }), /INSTALLER_INFO/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ギフト画像の小さな写し：TikTok の画像だけを取りに行き、縮めて置いておき、2回目からは取りに行かない', async () => {
  const { createGiftIconCache, allowedIconUrl } = await import('../src/gifticons.mjs');
  assert.equal(allowedIconUrl('https://p16-webcast.tiktokcdn.com/img/a.png'), true);
  assert.equal(allowedIconUrl('http://p16-webcast.tiktokcdn.com/img/a.png'), false);
  assert.equal(allowedIconUrl('https://evil.example/a.png'), false);
  assert.equal(allowedIconUrl('https://tiktokcdn.com.evil.example/a.png'), false);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 1)]);
  const dir = mkdtempSync(join(tmpdir(), 'temalive-icons-'));
  try {
    let fetches = 0, sizes = [];
    const fetchImpl = async () => { fetches++; return { ok: true, status: 200, arrayBuffer: async () => png }; };
    const icons = createGiftIconCache({ dir, fetchImpl, resize: (buf, size) => { sizes.push(size); return Buffer.from('small-' + size); } });
    const url = 'https://p16-webcast.tiktokcdn.com/img/a.png';
    const [a, b] = await Promise.all([icons.get(url, 56), icons.get(url, 50)]);   // 同時に頼んでも取りに行くのは1回
    assert.equal(a.body.toString(), 'small-56'); assert.equal(b.body.toString(), 'small-56'); assert.equal(fetches, 1);
    assert.equal((await icons.get(url, 120)).body.toString(), 'small-128'); assert.equal(fetches, 2);
    const again = createGiftIconCache({ dir, fetchImpl, resize: () => { throw new Error('should not resize'); } });
    assert.equal((await again.get(url, 56)).body.toString(), 'small-56'); assert.equal(fetches, 2);   // 置いてある写しを使う
    // 縮められないときは元の画像を置く
    const plain = createGiftIconCache({ dir: join(dir, 'p'), fetchImpl });
    const o = await plain.get(url, 56); assert.equal(o.type, 'image/png'); assert.equal(o.body.length, png.length);
    await assert.rejects(plain.get('https://evil.example/a.png'), /ICON_URL/);
    const bad = createGiftIconCache({ dir: join(dir, 'b'), fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('<html>') }) });
    await assert.rejects(bad.get(url), /ICON_BAD/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('配信をまたぐ目標：切断して次の配信になっても数え続け、リセットで0から。配信ごとの目標は毎回0から', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.setGoals([
      { id: 'tot', title: '累計いいね', metric: 'likes', target: 500, mode: 'once', scope: 'total' },
      { id: 'one', title: '今日のいいね', metric: 'likes', target: 500, mode: 'once' },
      { id: 'stp', title: '累計いいね段階', metric: 'likes', target: 100, mode: 'step', step: 100, scope: 'total' },
    ]);
    const view = id => t.engine.goalViews().find(g => g.id === id).progress;
    t.engine.ingest('like', { common: common(), user: user('1'), count: 120 });
    assert.equal(view('tot').current, 120); assert.equal(view('one').current, 120); assert.equal(view('stp').level, 1);
    t.engine.disconnect();
    assert.equal(view('tot').current, 120, '切断しても、これまでの分は残る');
    // 次の配信
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('like', { common: common(), user: user('2'), count: 200 });
    assert.equal(view('tot').current, 320); assert.equal(view('one').current, 200, '配信ごとの目標は新しい配信で0から');
    assert.equal(view('stp').level, 3, '段階の目標も配信をまたいで進む');
    // アプリを開き直しても同じ（保存した状態と記録から数え直す）
    const again = new Engine({ store: t.store, obs: {}, connectionFactory: () => new FakeConn() });
    again.connect('streamer');
    assert.equal(again.goalViews().find(g => g.id === 'tot').progress.current, 320);
    again.close();
    // リセット：いまから数え直す。同じ配信のそれまでの分も入らない
    t.engine.adjustGoal('tot', { reset: true });
    assert.equal(view('tot').current, 0);
    t.engine.ingest('like', { common: common(), user: user('3'), count: 30 });
    assert.equal(view('tot').current, 30);
    t.engine.disconnect();
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('like', { common: common(), user: user('4'), count: 470 });
    const p = view('tot'); assert.equal(p.current, 500); assert.equal(p.reached, true);
    // 配信ごとに戻すと、またいだ記録は消える
    t.engine.setGoals(t.engine.goals.map(g => g.id === 'tot' ? { ...g, scope: 'session' } : g));
    assert.equal(t.store.get('goalTotal:streamer:tot'), null);
    assert.equal(view('tot').current, 470);
  } finally { t.done(); }
});

test('瓶・季節の演出の中身に、送った人（ID・名前・ハンドル）が入る', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    t.engine.ingest('gift', { common: common(), user: user('9', 'みかん'), giftId: '5655', repeatCount: 2, repeatEnd: 1, gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 0 } });
    const items = t.engine.jarState().items;
    assert.equal(items.length, 1);
    assert.equal(items[0].userId, '9'); assert.equal(items[0].nickname, 'みかん'); assert.equal(items[0].handle, 'h9'); assert.equal(items[0].count, 2);
  } finally { t.done(); }
});

test('リスナーのID・名前・アイコン・プロフィールが変わったら知らせ、記録する。届かなかった項目は変更とみなさない', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const av = k => ({ urlList: [`https://p16-sign-sg.tiktokcdn.com/tos-alisg-avt-0068/${k}~tplv-tiktokx-cropcenter:100:100.webp?x-expires=${Math.random()}&x-signature=abc`] });
    const u = (over = {}) => ({ id: '42', nickname: 'もも', displayId: 'momo', avatarThumb: av('aaa111'), bioDescription: 'よろしく', ...over });
    const first = t.engine.ingest('member', { common: common(), user: u() });
    assert.equal(first.changes, undefined, '初めての人は変更なし');
    // 署名だけ違う同じアイコン・プロフィールが届かない → 変更なし
    const same = t.engine.ingest('chat', { common: common(), user: u({ bioDescription: '' }), content: 'やあ' });
    assert.equal(same.changes, undefined);
    // 名前とアイコンを変えた
    const ch = t.engine.ingest('chat', { common: common(), user: u({ nickname: 'ももか', avatarThumb: av('bbb222') }), content: 'こんにちは' });
    assert.deepEqual(ch.changes.map(c => [c.field, c.old, c.new].slice(0, c.field === 'avatar' ? 1 : 3)), [['nickname', 'もも', 'ももか'], ['avatar']]);
    // IDとプロフィール
    const ch2 = t.engine.ingest('like', { common: common(), user: u({ nickname: 'ももか', avatarThumb: av('bbb222'), displayId: 'momoka', bioDescription: '歌ってます' }), count: 1 });
    assert.deepEqual(ch2.changes.map(c => [c.field, c.old, c.new]), [['handle', 'momo', 'momoka'], ['bio', 'よろしく', '歌ってます']]);
    const d = t.store.listenerDetail('streamer', '42');
    assert.equal(d.changes.length, 4); assert.equal(d.profile.handle, 'momoka'); assert.equal(d.profile.bio, '歌ってます');
    // 名前が見えない文字だけになった → 変更とみなさない
    assert.equal(t.engine.ingest('like', { common: common(), user: u({ nickname: 'ㅤ', avatarThumb: av('bbb222'), displayId: 'momoka', bioDescription: '' }), count: 1 }).changes, undefined);
  } finally { t.done(); }
});

test('スタンプ：スーパーファン・ファンクラブを見分けて記録し、名簿によく使うものが出る。同じ通知は1回だけ', () => {
  const t = setup();
  try {
    t.engine.connect('streamer'); t.conn().emit('connected', {});
    const em = (id, scene) => ({ emoteId: id, emoteScene: scene, image: { urlList: [`https://p16-webcast.tiktokcdn.com/img/emote/${id}.png`] } });
    const usr = { id: '7', nickname: 'りん', displayId: 'rin' };
    const dup = common();
    const v = t.engine.ingest('emote', { common: dup, user: usr, emoteList: [em('e1', 'SUBSCRIPTION')] });
    assert.equal(v.type, 'emote'); assert.equal(v.emotes[0].scene, 'super');
    assert.equal(t.engine.ingest('emote', { common: dup, user: usr, emoteList: [em('e1', 'SUBSCRIPTION')] }), null, '同じ通知は記録しない');
    t.engine.ingest('emote', { common: common(), user: usr, emoteList: [em('e1', 0)] });
    t.engine.ingest('emote', { common: common(), user: usr, emoteList: [em('f1', 'FANS_CLUB')] });
    t.engine.ingest('chat', { common: common(), user: usr, content: 'すき', emotes: [{ index: 0, emote: em('f1', 2) }, { index: 1, emote: em('f1', 2) }] });
    assert.equal(t.engine.counters.comments, 1, 'スタンプはコメントの数に入れない（コメントの中のものはコメント1件）');
    const top = t.store.topEmotes('streamer', ['7'])['7'];
    assert.deepEqual(top.map(x => [x.id, x.scene, x.n]), [['f1', 'fanclub', 3], ['e1', 'super', 2]]);
    const row = t.store.listListeners({ account: 'streamer', sort: 'emotes' })[0];
    assert.equal(row.user_id, '7'); assert.equal(row.emotes, 5);
    assert.equal(t.store.listenerDetail('streamer', '7').emotes.length, 2);
  } finally { t.done(); }
});

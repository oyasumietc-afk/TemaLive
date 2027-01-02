// プロファイルのファイル（別のパソコンでも同じデータを使う）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync, renameSync, cpSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../src/server.mjs';
import { MAGIC, applyReady } from '../src/profile-file.mjs';

const DBN = 'livedeck.sqlite', sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('時間内にならなかった'); await sleep(50); } };
const clean = d => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
let clock = Date.now();

/** 1台のパソコンに見立てたもの。quit はアプリを閉じる（書き戻してから）、crash は書き戻さずに落ちる */
async function pc(appVersion = '1.0.0') {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-p-'));
  const t = {
    dir, media: join(dir, 'media'), back: join(dir, 'backups'), version: appVersion,
    async open() { const port = 20000 + Math.floor(Math.random() * 20000); t.app = await createServer({ dir, port, updateCheck: false, appVersion: t.version }); t.base = `http://127.0.0.1:${port}`; t.engine = t.app.engine; t.store = t.app.store; t.pf = t.app.profile; t.notice = t.app && (await t.api('/api/state', {}, 'GET')).notice; return t; },
    async quit() { const r = await t.app.profile.finish(); await t.crash(); return r; },
    async crash() { await t.app?.close(); t.app = null; },
    async restart() { const r = await t.quit(); await t.open(); return r; },
    async end() { await t.crash(); clean(dir); },
    async api(path, body = {}, method = 'POST') {
      const r = await fetch(t.base + path, { method, headers: { 'x-livedeck': '1' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
      return { status: r.status, ...(await r.json()) };
    },
    async ok(path, body) { const r = await t.api('/api/profile-file/' + path, body); assert.equal(r.status, 200, r.error); return r; },
    async use(path) { const r = await t.ok('open', { path }); await t.ok('apply', { id: r.id }); await t.restart(); return r; },
    stream(userId, coins = 1, account = 'acc') {
      const at = (clock += 10000), s = t.store.startSession({ account, at });
      const ev = { type: 'gift', at, userId, nickname: 'N' + userId, handle: 'h' + userId, giftId: '5655', giftName: 'Rose', unitCoins: coins, count: 1, coins, dedupe: 'd' + userId };
      t.store.insertEvent(s.id, ev); t.store.touchListener(account, ev); t.store.endSession(s.id, at + 1000);
      return s.id;
    },
    sessions: () => t.store.listSessions({ mode: 'live' }).map(s => s.id).sort(),
    backups: () => (existsSync(t.back) ? readdirSync(t.back).filter(n => n.startsWith('入れ替え前-')) : []),
  };
  return t.open();
}
const two = fn => async () => {
  const a = await pc(), b = await pc(), usb = mkdtempSync(join(tmpdir(), 'livedeck-usb-'));
  try { await fn(a, b, join(usb, 'P.temalive'), usb); } finally { await a.end(); await b.end(); clean(usb); }
};
const t60 = { timeout: 60000 };
const sorted = (...x) => x.sort();

test('プロファイル：同じファイルを指定すると、2台で交互に続きから使える', t60, two(async (a, b, file) => {
  a.engine.saveSettings({ account: 'first_acc', signApiKey: 'SECRET-KEY-123', obs: { password: 'SECRET-PW-456', url: 'ws://127.0.0.1:4466' }, welcome: { regularVisits: 9 }, giftNamesJa: { 5655: 'バラ' } });
  a.engine.setGoals([{ id: 'g1', title: '累計', metric: 'coins', target: 1000, scope: 'total' }]);
  a.engine.saveSettings({ account: 'second_acc' });
  a.engine.setTriggers([{ id: 't1', name: 'SE', event: 'gift', gift: 'Rose', actions: [{ type: 'overlay_media', file: '拍手 ♪.mp3' }] }]);
  const big = Buffer.alloc(3e6, 7);
  writeFileSync(join(a.media, '拍手 ♪.mp3'), big); writeFileSync(join(a.media, 'empty.png'), ''); writeFileSync(join(a.media, 'memo.txt'), 'x');
  await a.ok('create', { path: file });
  clock = Math.max(clock, Date.now());
  const s1 = a.stream('1', 300, 'first_acc');
  a.store.setListenerNote('first_acc', '1', 'いつもありがとう');
  assert.deepEqual(await a.quit(), { ok: true });
  const raw = readFileSync(file);
  for (const secret of ['SECRET-KEY-123', 'SECRET-PW-456', '4466']) assert.ok(!raw.includes(secret), `${secret} が入っている`);

  b.engine.saveSettings({ signApiKey: 'B-KEY', obs: { password: 'B-PW', url: 'ws://127.0.0.1:4477' } });
  const info = await b.use(file);
  assert.deepEqual([info.summary.sessions, info.media, info.summary.accounts.join()], [1, 2, 'first_acc,second_acc']);
  assert.deepEqual(b.sessions(), [s1]);
  assert.deepEqual([b.engine.settings.account, b.engine.settings.welcome.regularVisits, b.store.giftLabel('5655', 'Rose'), b.engine.triggers[0].actions[0].file], ['second_acc', 9, 'バラ', '拍手 ♪.mp3']);
  assert.deepEqual([b.engine.settings.signApiKey, b.engine.settings.obs.password, b.engine.settings.obs.url], ['B-KEY', 'B-PW', 'ws://127.0.0.1:4477']);
  assert.deepEqual(readdirSync(b.media).sort(), sorted('empty.png', '拍手 ♪.mp3')); assert.ok(readFileSync(join(b.media, '拍手 ♪.mp3')).equals(big));
  assert.equal(b.store.listenerDetail('first_acc', '1').profile.note, 'いつもありがとう');

  // 何も変えずに開いて閉じても、ファイルは書き直さない（同期し直しにならない）
  let at = statSync(file).mtimeMs; await b.restart(); await b.restart(); assert.equal(statSync(file).mtimeMs, at);
  const s2 = b.stream('2', 50, 'first_acc'); rmSync(join(b.media, 'empty.png'));
  assert.deepEqual(await b.quit(), { ok: true });

  // 1台目へ戻る：開くだけで続きになる。APIキーなどは1台目のまま。保存済みのものを入れ替えただけなので、控えは増えない
  await a.open();
  assert.match(a.notice.text, /最新のデータを読み込みました/);
  assert.deepEqual(a.sessions(), sorted(s1, s2)); assert.deepEqual(readdirSync(a.media), ['拍手 ♪.mp3']);
  assert.deepEqual([a.engine.settings.signApiKey, a.engine.settings.obs.password], ['SECRET-KEY-123', 'SECRET-PW-456']);
  a.engine.saveSettings({ account: 'first_acc' });
  assert.equal(a.engine.goalViews()[0].progress.current, 350, '配信をまたぐ目標の数も続きから');
  assert.deepEqual(a.backups(), []); assert.ok(!existsSync(join(a.dir, 'profile-work')));
  for (let i = 0; i < 3; i++) { const [x, y] = i % 2 ? [b, a] : [a, b]; if (!x.app) await x.open(); const n = x.sessions().length; x.stream('n' + i); assert.deepEqual(await x.quit(), { ok: true }); await y.open(); assert.equal(y.sessions().length, n + 1); await y.crash(); }
  assert.deepEqual(readdirSync(join(file, '..')), ['P.temalive'], '書きかけを残さない');
}));

test('プロファイル：別々に進んだら上書きせずに聞き、選ばなかったほうも残す', t60, two(async (a, b, file) => {
  const s0 = a.stream('0'); await a.ok('create', { path: file }); await b.use(file);
  const sb = b.stream('b'), sa = a.stream('a');
  assert.deepEqual(await b.quit(), { ok: true });
  const fromB = readFileSync(file);
  assert.equal((await a.quit()).conflict, true); assert.ok(readFileSync(file).equals(fromB), '勝手に上書きしない');
  await a.open();
  assert.equal(a.pf.state, 'conflict'); assert.equal(a.pf.view().other.summary.sessions, 2); assert.deepEqual(a.sessions(), sorted(s0, sa));
  const r = await a.ok('resolve', { use: 'here' }); assert.equal(r.restart, false); assert.equal(a.pf.state, 'ok');
  assert.ok(readFileSync(join(a.back, readdirSync(a.back).find(n => n.startsWith('プロファイル-')))).equals(fromB), '上書きする前のファイルを残す');
  await a.quit();
  // もう1台は、変わっていなければそのまま読み込む。変わっていれば聞く
  await b.open(); assert.deepEqual(b.sessions(), sorted(s0, sa)); assert.equal(b.pf.state, 'ok');
  b.stream('b2'); await a.open(); a.stream('a2'); await a.quit(); await b.quit(); await b.open();
  assert.equal(b.pf.state, 'conflict'); const mine = b.sessions();
  assert.equal((await b.ok('resolve', { use: 'file' })).restart, true); await b.restart();
  assert.equal(b.pf.state, 'ok'); assert.notDeepEqual(b.sessions(), mine); assert.equal(b.backups().length, 2, '初めて開いたときの分と、いまの分');
  // 戻すと、別々に進んだ状態に戻る
  await b.ok('undo'); await b.restart(); assert.deepEqual(b.sessions(), mine); assert.equal(b.pf.state, 'conflict');
}));

test('プロファイル：続きでない古いファイルに差し替わっていても、黙って古いデータに戻さない', t60, two(async (a, b, file, usb) => {
  a.stream('0'); await a.ok('create', { path: file }); copyFileSync(file, join(usb, 'old'));
  a.stream('1'); await a.quit(); copyFileSync(join(usb, 'old'), file);
  await a.open(); assert.equal(a.pf.state, 'conflict'); assert.equal(a.sessions().length, 2);
}));

test('プロファイル：ファイルが無い・壊れている・新しい版のときは、前回のデータで開き、ファイルを壊さない', t60, two(async (a, b, file) => {
  a.stream('0'); writeFileSync(join(a.media, 'a.mp3'), Buffer.alloc(2e6, 1)); await a.ok('create', { path: file }); await a.quit();
  renameSync(file, file + '.away'); await a.open();
  assert.equal(a.pf.state, 'missing'); assert.equal(a.notice.ok, false); assert.equal(a.sessions().length, 1);
  a.stream('1'); const r = await a.quit(); assert.equal(r.ok, false); assert.equal(r.conflict, false); assert.match(r.message, /見つかりません/); assert.ok(!existsSync(file));
  await a.open(); renameSync(file + '.away', file); await a.pf.poll(); assert.equal(a.pf.state, 'ok', 'つなぎ直したら戻る');
  assert.deepEqual(await a.quit(), { ok: true });
  await b.use(file); assert.equal(b.sessions().length, 2);
  // 閉じるときにUSBが抜けていても、つなぎ直して「もう一度試す」で保存できる
  await a.open(); a.stream('1b'); renameSync(file, file + '.away'); assert.equal((await a.pf.finish()).ok, false);
  renameSync(file + '.away', file); assert.deepEqual(await a.pf.finish(), { ok: true }); await a.crash(); await b.restart(); assert.equal(b.sessions().length, 3);
  // 新しい印が付いているのに中身が壊れている（同期の途中など）
  b.stream('2'); await b.quit(); const good = readFileSync(file), bad = Buffer.from(good); bad[bad.length - 1e6] ^= 1; writeFileSync(file, bad);
  await a.open(); assert.equal(a.pf.state, 'error'); assert.equal(a.sessions().length, 3); a.stream('3'); assert.equal((await a.quit()).ok, false); assert.ok(readFileSync(file).equals(bad));
  for (const cut of [0, 10, 30, good.length - 5]) { writeFileSync(file, good.subarray(0, cut)); await a.open(); assert.notEqual(a.pf.state, 'ok', String(cut)); assert.equal(a.sessions().length, 4); await a.crash(); }
  // 新しい版で保存されたものは読み込まず、上書きもしない
  writeFileSync(file, good); await b.open(); b.version = '9.0.0'; await b.restart(); b.stream('4'); await b.quit();
  const c = await pc();
  try { const x = await c.api('/api/profile-file/open', { path: file }); assert.equal(x.status, 400); assert.match(x.error, /新しい版（9\.0\.0）/); } finally { await c.end(); }
}));

/** 好きな中身のファイルを作る（壊れたもの・悪意のあるものを試すため） */
function forge(files, head = {}) {
  const h = Buffer.from(JSON.stringify({ format: 'temalive-data', version: 1, rev: 'x', history: [], appVersion: '1.0.0', files: files.map(([path, data]) => ({ path, size: data.length })), ...head }));
  const len = Buffer.alloc(4); len.writeUInt32BE(h.length);
  return Buffer.concat([Buffer.from(MAGIC), len, h, ...files.map(f => f[1]), ...files.map(f => createHash('sha256').update(f[1]).digest())]);
}
test('プロファイル：おかしなファイルと場所は断り、何も変えない', t60, two(async (a, b, file, usb) => {
  const own = b.stream('9'), snap = join(usb, 'x.sqlite'); b.store.db.prepare('VACUUM INTO ?').run(snap); const db = readFileSync(snap);
  const evil = new DatabaseSync(snap); evil.exec('CREATE TRIGGER t AFTER INSERT ON kv BEGIN DELETE FROM sessions; END'); evil.close(); const withTrigger = readFileSync(snap);
  const D = [DBN, db], x = Buffer.from('x'), no = /壊れているか/;
  writeFileSync(file, forge([D])); await b.ok('open', { path: file });   // 正しい形なら通る
  for (const [name, raw, re] of [
    ['別のファイル', Buffer.alloc(5e5, 65), /プロファイルのファイルではありません/], ['空', Buffer.alloc(0), no], ['余分が付いている', Buffer.concat([forge([D]), x]), no],
    ['記録がデータベースでない', forge([[DBN, Buffer.alloc(5000, 3)]]), no], ['仕掛け入りの記録', forge([[DBN, withTrigger]]), no],
    ...['media/../../evil.mp3', 'media/..\\evil.mp3', 'media/run.exe', 'media/a.mp3:b.mp3', '../evil.mp3', 'media/', DBN].map(p => ['名前 ' + p, forge([D, [p, x]]), no]),
    ['同じ名前が2つ', forge([D, ['media/A.mp3', x], ['media/a.mp3', x]]), no], ['印が無い', forge([D], { rev: '' }), no],
  ]) { writeFileSync(file, raw); const r = await b.api('/api/profile-file/open', { path: file }); assert.equal(r.status, 400, name); assert.match(r.error, re, name); }
  assert.ok(!existsSync(join(b.dir, '..', 'evil.mp3')) && !existsSync(join(b.dir, 'evil.mp3')));
  assert.deepEqual(readdirSync(join(b.dir, 'profile-work')), [], '断ったファイルの書きかけを残さない');
  for (const path of ['', 'P.temalive', join(usb, 'P.sqlite'), join(b.dir, 'P.temalive'), join(b.media, 'P.temalive')]) for (const p of ['open', 'create']) assert.equal((await b.api('/api/profile-file/' + p, { path })).status, 400, p + path);
  assert.equal((await b.api('/api/profile-file/open', { path: join(usb, 'none.temalive') })).status, 404);
  assert.equal((await b.api('/api/profile-file/create', { path: join(usb, '無い', 'P.temalive') })).status, 404); assert.ok(!b.pf.linked);
  assert.equal((await b.api('/api/profile-file/apply', { id: 'x' })).status, 409); assert.equal((await b.api('/api/profile-file/undo')).status, 404);
  const good = forge([D]); writeFileSync(file, good);
  const r = await b.ok('open', { path: file }); await b.ok('cancel'); assert.equal((await b.api('/api/profile-file/apply', { id: r.id })).status, 409);
  b.engine.status.state = 'live';
  for (const p of ['open', 'undo', 'unlink']) assert.equal((await b.api('/api/profile-file/' + p, { path: file })).status, 409, p);
  b.engine.status.state = 'idle';
  await b.restart(); assert.deepEqual(b.sessions(), [own]); assert.ok(readFileSync(file).equals(good));
}));

test('プロファイル：配信が終わると自動で保存し、ほかで更新されたら知らせる', t60, two(async (a, b, file) => {
  await a.ok('create', { path: file }); await b.use(file); await b.crash();
  const at = a.pf.link.rev;
  a.engine.ingest('gift', { common: { msgId: 'm1' }, user: { id: '1', nickname: 'U', displayId: 'u' }, giftId: '5655', repeatCount: 1, repeatEnd: 1, groupId: '', gift: { id: '5655', name: 'Rose', diamondCount: 1, type: 0 } }, { test: true });
  assert.ok(a.engine.session); a.engine.endTestSession();
  await until(() => a.pf.link.rev !== at); assert.equal(a.pf.state, 'ok');
  assert.equal((await a.ok('save')).saved, false, '変わっていなければ書かない');
  await b.open(); b.stream('2'); await b.quit();
  await a.pf.poll(); assert.equal(a.pf.state, 'newer');
  await a.restart(); assert.equal(a.pf.state, 'ok'); assert.equal(a.sessions().length, 1);
  // 書き終えた直後に落ちても、自分が書いたものだと分かる
  a.stream('3'); const before = readFileSync(join(a.dir, 'profile.json')); await a.ok('save'); a.stream('4');
  const after = JSON.parse(readFileSync(join(a.dir, 'profile.json'), 'utf8')); const { path, ...next } = after;
  await a.crash(); writeFileSync(join(a.dir, 'profile.json'), JSON.stringify({ ...JSON.parse(before), next }));
  await a.open(); assert.equal(a.pf.state, 'ok'); assert.equal(a.sessions().length, 3); assert.deepEqual(await a.quit(), { ok: true });
  await b.open(); assert.equal(b.sessions().length, 3);
}));

test('プロファイル：別のプロファイルに切り替えて戻っても、どちらのデータも無くならない', t60, two(async (a, b, file, usb) => {
  const f2 = join(usb, 'Q.temalive');
  const s1 = a.stream('1'); await a.ok('create', { path: file }); const s2 = b.stream('2'); await b.ok('create', { path: f2 });
  const s3 = a.stream('3');   // 保存する前に切り替える
  const info = await a.use(f2); assert.equal(info.safe, true); assert.equal(info.onlyHere.count, 0);
  assert.deepEqual(a.sessions(), [s2]); assert.deepEqual(a.backups(), []);
  await a.use(file); assert.deepEqual(a.sessions(), sorted(s1, s3));
  // 保存先が無くなっているときは、置き換える前のデータを残す
  rmSync(file); const r = await a.use(f2); assert.equal(r.safe, false); assert.equal(r.onlyHere.count, 2); assert.equal(a.backups().length, 1);
  await a.ok('undo'); await a.restart(); assert.deepEqual(a.sessions(), sorted(s1, s3)); assert.equal(a.pf.state, 'missing');
  await a.ok('resolve', { use: 'here' }); assert.ok(existsSync(file)); assert.equal(a.pf.state, 'ok');
  await a.ok('unlink'); a.stream('5'); const at = statSync(file).mtimeMs; await a.restart(); assert.ok(!a.pf.linked); assert.equal(statSync(file).mtimeMs, at); assert.equal(a.sessions().length, 3);
}));

test('プロファイル：入れ替えの途中で止まっても続きから済ませ、できなければ元のデータで開く', t60, two(async (a, b, file) => {
  const sid = a.stream('1'), own = b.stream('9');
  writeFileSync(join(a.media, 'new.mp3'), 'NEW'); writeFileSync(join(b.media, 'old.mp3'), 'OLD');
  for (const d of ['20250101-000000', '20250102-000000', '20250103-000000']) { mkdirSync(join(b.back, '入れ替え前-' + d), { recursive: true }); writeFileSync(join(b.back, '入れ替え前-' + d, DBN), 'x'); }
  mkdirSync(join(b.back, '自分のメモ')); writeFileSync(join(b.back, 'livedeck-2026.sqlite'), 'x');
  await a.ok('create', { path: file });
  const got = await b.ok('open', { path: file }); await b.ok('apply', { id: got.id }); await b.crash();
  const { stamp } = JSON.parse(readFileSync(join(b.dir, 'profile-work', 'ready', 'ready.json'), 'utf8'));
  const ids = d => { const db = new DatabaseSync(join(d, DBN)); try { return db.prepare('SELECT id FROM sessions').all().map(x => x.id); } finally { db.close(); } };
  const mark = { stamp, keep: true, had: [DBN, 'media'] };
  const copy = () => { const d = mkdtempSync(join(tmpdir(), 'livedeck-p-')); cpSync(b.dir, d, { recursive: true }); const keep = join(d, 'backups', '入れ替え前-' + stamp); mkdirSync(keep, { recursive: true }); return [d, keep, join(d, 'profile-work', 'ready')]; };
  // どこで止まっても同じ結果になる（入れ替えの順に、1つずつ進めたところから始める）
  const steps = [(d, k, r) => renameSync(join(r, 'profile.json'), join(d, 'profile.json')), ...[DBN, 'media'].flatMap(n => [(d, k) => renameSync(join(d, n), join(k, n)), (d, k, r) => renameSync(join(r, n), join(d, n))])];
  for (let n = 0; n <= steps.length; n++) {
    const [d, keep, ready] = copy();
    try {
      if (n) writeFileSync(join(ready, 'ready.json'), JSON.stringify(mark));
      for (const s of steps.slice(0, n)) s(d, keep, ready);
      assert.deepEqual(await applyReady(d), { ok: true }, `${n}まで`);
      assert.deepEqual([ids(d), readdirSync(join(d, 'media')), ids(keep), readdirSync(join(keep, 'media')), existsSync(join(d, 'profile.json')), existsSync(join(keep, 'profile.json'))], [[sid], ['new.mp3'], [own], ['old.mp3'], true, false], `${n}まで`);
      assert.equal(await applyReady(d), null, '2回目は何もしない');
    } finally { clean(d); }
  }
  // 途中で失敗したら元へ戻す（素材を動かせない状態にして試す）
  const [d, keep] = copy(), err = console.error; console.error = () => {};
  try {
    const hold = new DatabaseSync(join(d, 'media', 'hold.sqlite')); hold.exec('CREATE TABLE x(a)');
    try { assert.deepEqual(await applyReady(d), { ok: false }); } finally { hold.close(); }
    assert.deepEqual(ids(d), [own]); assert.ok(existsSync(join(d, 'media', 'old.mp3')) && !existsSync(keep) && !existsSync(join(d, 'profile-work')) && !existsSync(join(d, 'profile.json')));
  } finally { console.error = err; clean(d); }
  // 控えは3回分だけ残し、ほかのバックアップには触らない
  await b.open(); assert.deepEqual(b.sessions(), [sid]);
  const names = readdirSync(b.back);
  assert.ok(names.includes('自分のメモ') && names.includes('livedeck-2026.sqlite') && !names.includes('入れ替え前-20250101-000000')); assert.equal(b.backups().length, 3);
}));

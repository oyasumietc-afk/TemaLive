// プロファイルのファイル：記録・リスナー・全アカウントの目標とトリガー・設定・素材を入れた1つのファイル（.temalive）。
// 場所を指定しておくと、起動したときにそこから読み込み、配信のあとと終了するときに書き戻す。
// USBメモリや同期フォルダ（OneDrive など）に置けば、別のパソコンでも続きから使える。
//
// 動いている間の記録は、いつもこのパソコンの中（data フォルダ）に書く。ファイルは丸ごと入れ替える形でだけ書く。
// ファイルには、書くたびに変わる印（rev）と、それまでの印の並び（history）を入れておき、
// 「こちらの続きで新しくなった」のか「別々に進んだ」のかを見分ける。別々に進んでいたら、勝手に上書きせずに聞く。
// APIキー・OBSの接続先とパスワード・録画した動画は入れない（パソコンごとのものをそのまま使う）。
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, stat, open, rename, rm, rmdir, writeFile, readFile, copyFile, cp } from 'node:fs/promises';
import { join, extname, basename, isAbsolute, resolve, sep } from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { MEDIA_EXT } from './portable.mjs';
import { compareVersions } from './update.mjs';

// ファイルの形：印 ＋ 見出しの長さ(4バイト) ＋ 見出し(JSON) ＋ 中身を順に ＋ 各ファイルのSHA-256(32バイトずつ)
export const MAGIC = 'TEMALIVE-DATA1\n';
export const EXT = '.temalive';
const DB = 'livedeck.sqlite', LINK = 'profile.json', WORK = 'profile-work';
const MAX_HEADER = 4 * 1024 * 1024, MAX_HISTORY = 1000, KEEP_BACKUPS = 3;
const TABLES = ['sessions', 'events', 'listeners', 'kv'];
const BACKUP_RE = /^入れ替え前-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/;
const OLD_FILE_RE = /^プロファイル-\d{8}-\d{6}\.temalive$/;

export class ProfileError extends Error { constructor(message, status = 400, kind = '') { super(message); this.status = status; this.kind = kind; } }
const broken = () => new ProfileError('プロファイルのファイルが壊れているか、まだ同期やコピーが終わっていません');
const newer = v => new ProfileError(`このプロファイルは新しい版${v ? `（${String(v).slice(0, 20)}）` : ''}の TemaLive で保存されています。先に、このパソコンの TemaLive を更新してください`, 400, 'version');
const conflict = () => new ProfileError('プロファイルのファイルが、ほかのところで先に更新されています', 409, 'conflict');
/** ファイルの読み書きの失敗を、利用者に分かる言葉にする */
function explain(e) {
  if (e instanceof ProfileError) return e;
  if (e?.code === 'ENOENT') return new ProfileError('プロファイルのファイルが見つかりません。USBメモリがつながっているか、同期フォルダが使えるかを確かめてください', 404, 'missing');
  if (e?.code === 'ENOSPC') return new ProfileError('ディスクの空きが足りません', 507);
  if (['EPERM', 'EACCES', 'EROFS', 'EBUSY'].includes(e?.code)) return new ProfileError('プロファイルのファイルを読み書きできません。書き込みが禁止されているか、ほかのアプリが使っています', 409);
  console.error(e);
  return new ProfileError(`プロファイルのファイルを読み書きできませんでした（${e?.code ?? e?.message ?? e}）`, 500);
}

const pad = n => String(n).padStart(2, '0');
const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const limit = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new ProfileError('プロファイルのファイルから応答がありません。同期フォルダやネットワークの状態を確かめてください', 504)), ms); })]).finally(() => clearTimeout(t)); };
// ウイルス対策ソフトや同期ソフトが見ている間は、少し待ってやり直す
async function move(a, b) {
  for (let i = 0; ; i++) {
    try { return await rename(a, b); } catch (e) { if (i >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await sleep(200); }
  }
}
const drop = p => rm(p, { recursive: true, force: true }).catch(() => {});

// ---------- 素材 ----------
// トリガーは素材をファイル名で指すので、名前は直さずそのまま受け取る。フォルダの外を指す名前などは断る
const validMedia = n => typeof n === 'string' && n.length <= 255 && n === basename(n) && !n.startsWith('.') && !/[\\/:*?"<>|\u0000-\u001f]/.test(n) && MEDIA_EXT.has(extname(n).toLowerCase());
async function listMedia(dir) {
  const names = (await readdir(dir).catch(() => [])).filter(validMedia).sort(), out = [];
  for (const n of names) { const s = await stat(join(dir, n)); if (s.isFile()) out.push({ path: 'media/' + n, from: join(dir, n), size: s.size, at: Math.round(s.mtimeMs) }); }
  return out;
}
const mediaPrint = list => createHash('sha256').update(JSON.stringify(list.map(m => [m.path, m.size, m.at]))).digest('hex');

// ---------- 記録（SQLite） ----------
const readKV = (db, key) => { try { return JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get(key)?.value ?? 'null'); } catch { return null; } };
const writeKV = (db, key, value) => db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
const withDb = (file, fn) => { const db = new DatabaseSync(file); try { return fn(db); } finally { db.close(); } };
function summarize(db) {
  const s = db.prepare("SELECT COUNT(*) AS n, MAX(started) AS last FROM sessions WHERE mode='live'").get();
  const names = new Set(db.prepare("SELECT DISTINCT account AS a FROM sessions WHERE mode='live'").all().map(r => r.a));
  for (const r of db.prepare("SELECT key FROM kv WHERE substr(key,1,8)='profile:'").all()) names.add(r.key.slice(8, r.key.lastIndexOf(':')));
  return { sessions: s.n, lastSession: s.last ?? null, listeners: db.prepare('SELECT COUNT(*) AS n FROM listeners').get().n, accounts: [...names].filter(Boolean).sort() };
}
/** 中身の指紋。前に保存したときから変わったかを見分ける（空の列は入れないので、列が増えただけでは変わらない） */
function digest(db) {
  const hash = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    for (const row of db.prepare(`SELECT * FROM "${name}" ORDER BY ${name === 'kv' ? 'key' : 'rowid'}`).iterate())
      hash.update(name + JSON.stringify(Object.entries(row).filter(([, v]) => v !== null)) + '\n');
  }
  return hash.digest('hex');
}
/** 今の記録の写しを作る。パソコンごとのもの（APIキー・OBS・確認待ちの録画）は除く */
function snapshot(db, file) {
  db.prepare('VACUUM INTO ?').run(file);
  return withDb(file, copy => {
    copy.exec('PRAGMA secure_delete=ON');
    const { signApiKey, obs, ...settings } = readKV(copy, 'settings') ?? {};
    writeKV(copy, 'settings', settings);
    writeKV(copy, 'giftClips', { auto: readKV(copy, 'giftClips')?.auto === true, pending: [] });
    copy.exec('VACUUM');   // 消した値がファイルのすき間に残らないように詰め直す
    return { summary: summarize(copy), digest: digest(copy), hasSignApiKey: !!signApiKey };
  });
}
/** 中の記録が読めるものかを確かめる */
function check(file, schemaVersion) {
  try {
    return withDb(file, db => {
      if (db.prepare('PRAGMA user_version').get().user_version > schemaVersion) throw newer();
      const objects = db.prepare('SELECT type, name FROM sqlite_master').all();
      if (TABLES.some(t => !objects.some(o => o.type === 'table' && o.name === t)) || objects.some(o => !['table', 'index'].includes(o.type))) throw broken();
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw broken();
      return { summary: summarize(db), digest: digest(db), ids: new Set(db.prepare('SELECT id FROM sessions').all().map(r => r.id)) };
    });
  } catch (e) { throw e instanceof ProfileError ? e : broken(); }
}

// ---------- ファイルを読む ----------
class Reader {
  constructor(src) { this.it = src[Symbol.asyncIterator](); this.buf = Buffer.alloc(0); }
  async more() { const r = await limit(this.it.next(), 60000); if (r.done) return false; this.buf = r.value; return true; }
  async each(size, fn) {
    while (size > 0) {
      if (!this.buf.length && !(await this.more())) throw broken();
      const part = this.buf.subarray(0, size); this.buf = this.buf.subarray(part.length); size -= part.length;
      await fn(part);
    }
  }
  async take(size) { const parts = []; await this.each(size, p => { parts.push(p); }); return Buffer.concat(parts); }
  async ended() { while (!this.buf.length) if (!(await this.more())) return true; return false; }
}
async function parseHead(r) {
  if (!(await r.take(MAGIC.length)).equals(Buffer.from(MAGIC))) throw new ProfileError('TemaLive のプロファイルのファイルではありません');
  const size = (await r.take(4)).readUInt32BE();
  if (!size || size > MAX_HEADER) throw broken();
  let h; try { h = JSON.parse((await r.take(size)).toString('utf8')); } catch { throw broken(); }
  const files = h?.files, seen = new Set();
  if (h?.format !== 'temalive-data' || h.version !== 1 || typeof h.rev !== 'string' || !h.rev || !Array.isArray(h.history) || !Array.isArray(files) || files[0]?.path !== DB) throw broken();
  for (const [i, f] of files.entries()) {
    const key = String(f?.path).toLowerCase();
    if (!Number.isSafeInteger(f?.size) || f.size < 0 || seen.has(key) || (i > 0 && !(key.startsWith('media/') && typeof f.path === 'string' && f.path.startsWith('media/') && validMedia(f.path.slice(6))))) throw broken();
    seen.add(key);
  }
  return h;
}
// 読み始める前に失敗しても（ファイルが無いなど）アプリごと落ちないように、失敗は読むところで受け取る
const openStream = (path, highWaterMark) => createReadStream(path, { highWaterMark }).on('error', () => {});
async function readHead(path) {
  const src = openStream(path, 65536);
  try { return await limit(parseHead(new Reader(src)), 15000); } finally { src.destroy(); }
}
/** 中身を dir に取り出し、壊れていないことを確かめる */
async function unpack(path, dir, { schemaVersion, appVersion, onProgress = () => {} }) {
  const src = openStream(path, 1 << 20);
  try {
    await mkdir(join(dir, 'media'), { recursive: true });
    const r = new Reader(src), head = await parseHead(r);
    if (appVersion && head.appVersion && compareVersions(String(head.appVersion), appVersion) > 0) throw newer(head.appVersion);
    const total = head.files.reduce((a, f) => a + f.size, 0) || 1, sums = []; let n = 0;
    for (const f of head.files) {
      const to = await open(join(dir, ...f.path.split('/')), 'wx'), hash = createHash('sha256');
      try { await r.each(f.size, async part => { hash.update(part); for (let at = 0; at < part.length;) at += (await to.write(part, at)).bytesWritten; onProgress((n += part.length) / total); }); } finally { await to.close(); }
      sums.push(hash.digest());
    }
    if (!(await r.take(32 * head.files.length)).equals(Buffer.concat(sums)) || !(await r.ended())) throw broken();
    const info = check(join(dir, DB), schemaVersion);
    return { head, info, link: { path, rev: head.rev, history: head.history, savedAt: head.savedAt, digest: info.digest, media: mediaPrint(await listMedia(join(dir, 'media'))) } };
  } catch (e) { src.destroy(); await drop(dir); throw e; } finally { src.destroy(); }
}

// ---------- このパソコンのデータとの入れ替え ----------
const readLink = async dir => { try { const l = JSON.parse(await readFile(join(dir, LINK), 'utf8')); return typeof l?.path === 'string' && typeof l.rev === 'string' ? { history: [], ...l } : null; } catch { return null; } };
async function writeLink(dir, link) { const f = join(dir, LINK); await writeFile(f + '.tmp', JSON.stringify(link)); await move(f + '.tmp', f); }
/** 取り出したものを「次に入れ替えるもの」にする。keep=false は、今のデータがファイルに保存済みで、残す必要がないとき */
async function makeReady(root, dir, local, { link = null, keep = true } = {}) {
  withDb(join(dir, DB), db => {
    // OBSの接続先・APIキー・確認待ちの録画は、このパソコンのものを使い続ける
    writeKV(db, 'settings', { ...readKV(db, 'settings'), obs: local.settings?.obs, signApiKey: local.settings?.signApiKey });
    writeKV(db, 'giftClips', { auto: readKV(db, 'giftClips')?.auto === true, pending: local.clips?.pending ?? [] });
    db.exec('PRAGMA journal_mode=DELETE');
  });
  await mkdir(join(dir, 'media'), { recursive: true });
  if (link) await writeLink(dir, link);
  let at = Date.now(); while (existsSync(join(root, 'backups', '入れ替え前-' + stamp(new Date(at))))) at += 1000;   // 控えの場所を重ねない
  await writeFile(join(dir, 'ready.json'), JSON.stringify({ stamp: stamp(new Date(at)), keep }));
  await drop(join(root, WORK, 'ready'));
  await move(dir, join(root, WORK, 'ready'));   // ここまで済んだものだけを使う
}
const localOf = db => ({ settings: readKV(db, 'settings'), clips: readKV(db, 'giftClips') });

async function listBackups(dataDir) {
  const root = join(dataDir, 'backups'), out = [];
  for (const name of (await readdir(root).catch(() => [])).sort()) {
    const m = BACKUP_RE.exec(name);
    if (m && existsSync(join(root, name, DB))) out.push({ dir: join(root, name), at: new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() });
  }
  return out;
}

/**
 * 用意できているものがあれば入れ替える（記録を開く前に呼ぶ）。
 * 途中で電源が切れても、次に開いたときに続きから済ませられる（済んだものは二度動かさない）。
 * 入れ替えられなければ元に戻し、今までのデータで開く。
 */
export async function applyReady(dataDir) {
  const work = join(dataDir, WORK), ready = join(work, 'ready');
  let result = null;
  if (existsSync(ready)) {
    const items = [DB + '-wal', DB + '-shm', LINK, DB, 'media'];
    let old = null, had = [];
    try {
      const mark = JSON.parse(await readFile(join(ready, 'ready.json'), 'utf8'));
      if (!/^\d{8}-\d{6}$/.test(mark.stamp)) throw new Error('ready.json');
      // had：始めたときにあったもの。途中で止まっても、いまあるのが前のものか新しいものかを取り違えないように書いておく
      if (!Array.isArray(mark.had)) {
        mark.had = items.filter(i => existsSync(join(dataDir, i)));
        await writeFile(join(work, 'mark.tmp'), JSON.stringify(mark)); await move(join(work, 'mark.tmp'), join(ready, 'ready.json'));
      }
      had = mark.had;
      old = join(dataDir, 'backups', '入れ替え前-' + mark.stamp);
      await mkdir(old, { recursive: true });
      for (const item of items) {
        const now = join(dataDir, item), keep = join(old, item), next = join(ready, item);
        if (had.includes(item) && !existsSync(keep)) await move(now, keep);
        if (existsSync(next)) await move(next, now);
      }
      await move(ready, join(work, 'done'));   // ここで済み。このあと落ちても、もう一度は動かさない
      if (mark.keep === false) await drop(old);
      else for (const b of (await listBackups(dataDir)).slice(0, -KEEP_BACKUPS)) await drop(b.dir);
      result = { ok: true };
    } catch (e) {
      console.error('データの入れ替えに失敗', e);
      for (const item of old ? items : []) {   // どけてあったものを元の場所へ戻す
        const now = join(dataDir, item), keep = join(old, item);
        if (had.includes(item) && !existsSync(keep)) continue;   // まだどけていない
        try {
          await rm(now, { recursive: true, force: true });   // 新しく入れたものを取り除いて、前のものがあれば戻す
          if (had.includes(item)) await move(keep, now);
        } catch (err) { console.error('元に戻せなかった', item, err); }
      }
      if (old) await rmdir(old).catch(() => {});   // 空になったときだけ消える
      result = { ok: false };
    }
  }
  await drop(work);
  return result;
}

const otherOf = h => ({ savedAt: Number(h.savedAt) || null, device: String(h.device ?? '').slice(0, 60), summary: h.summary ?? null });
/** ファイルの印と、前に読み書きしたときの印を比べる */
const compare = (head, link) => (head.rev === link.rev ? 'ok' : head.history.includes(link.rev) ? 'newer' : 'conflict');

/** 起動したとき、記録を開く前に呼ぶ。指定したファイルが新しくなっていれば読み込む。だめなときは、このパソコンのデータで開く */
export async function startProfile(dir, { schemaVersion, appVersion, onLoading = () => {} }) {
  const swapped = await applyReady(dir);
  const out = { link: await readLink(dir), state: 'ok', message: '', other: null,
    notice: !swapped ? null : swapped.ok ? { ok: true, text: 'データを入れ替えました' } : { ok: false, text: 'データを入れ替えられませんでした。今までのデータで開いています。もう一度「⚙ 設定」から試してください' } };
  const link = out.link;
  if (!link) return out;
  const tmp = join(dir, WORK, 'in-' + randomUUID());
  try {
    const head = await readHead(link.path);
    if (link.next && head.rev === link.next.rev) { Object.assign(link, link.next); delete link.next; await writeLink(dir, link); }   // 書き終えた直後に落ちていた
    const rel = compare(head, link);
    if (rel === 'ok') return out;
    out.other = otherOf(head);
    if (rel === 'conflict' || !(await unchanged(dir, link))) { out.state = 'conflict'; return out; }
    onLoading(true);
    const got = await unpack(link.path, tmp, { schemaVersion, appVersion });
    await makeReady(dir, tmp, existsSync(join(dir, DB)) ? withDb(join(dir, DB), localOf) : {}, { link: got.link, keep: false });
    const r = await applyReady(dir);
    if (!r?.ok) { out.state = 'newer'; out.notice = { ok: false, text: 'プロファイルを読み込めませんでした。前回のこのパソコンのデータで開いています' }; return out; }
    out.link = await readLink(dir); out.other = null;
    out.notice = { ok: true, text: `プロファイルから最新のデータを読み込みました${got.head.device ? `（${String(got.head.device).slice(0, 60)} で保存）` : ''}` };
  } catch (e) {
    const x = explain(e);
    out.state = x.kind === 'missing' ? 'missing' : x.kind === 'version' ? 'version' : 'error'; out.message = x.message;
    out.notice = { ok: false, text: x.message + '。前回のこのパソコンのデータで開いています' };
  } finally { onLoading(false); await drop(join(dir, WORK)); }
  return out;
}
/** このパソコンのデータが、前にファイルと読み書きしたときのままか */
async function unchanged(dir, link) {
  const file = join(dir, DB);
  if (!existsSync(file)) return true;
  if (mediaPrint(await listMedia(join(dir, 'media'))) !== link.media) return false;
  await mkdir(join(dir, WORK), { recursive: true });
  return withDb(file, db => snapshot(db, join(dir, WORK, 'check.sqlite'))).digest === link.digest;
}

export class ProfileFile {
  constructor({ engine, mediaDir, start, schemaVersion, appVersion = '', pollMs = 60000, afterMs = 3000 }) {
    Object.assign(this, { engine, mediaDir, schemaVersion, appVersion });
    this.store = engine.store; this.dir = this.store.dir;
    this.link = start.link; this.state = start.state; this.message = start.message; this.other = start.other;
    this.saving = false; this.percent = 0; this.closing = false;
    this.staged = null;   // 確かめ終わって、置き換えを待っているもの { id, dir, link }
    this.done = false;    // 入れ替えの用意ができた（開き直すのを待っている）
    this.chain = Promise.resolve(); this.seen = '';
    this.timer = setInterval(() => this.poll(), pollMs); this.timer.unref?.();
    // 配信（テストの記録も）が終わったら、少ししてから書き戻す
    let had = !!engine.session;
    engine.on('broadcast', m => {
      if (m.kind !== 'status') return;
      const has = !!engine.session;
      if (had && !has && this.link) { clearTimeout(this.after); this.after = setTimeout(() => { if (!engine.session && !this.done) this.save().then(r => { if (r.saved) engine.log('info', 'プロファイルのファイルに保存しました'); }, e => engine.log('error', `プロファイルのファイルに保存できませんでした：${e.message}`)); }, afterMs); }
      had = has;
    });
  }
  get linked() { return !!this.link; }
  #emit() { this.engine.broadcast({ kind: 'profileFile', profile: this.view() }); }
  #set(state, message = '', other = null) { const was = this.state + this.message; Object.assign(this, { state, message, other }); if (was !== state + message) this.#emit(); }
  view() {
    return { path: this.link?.path ?? null, savedAt: this.link?.savedAt ?? null, state: this.link ? this.state : 'none', message: this.message, other: this.other, saving: this.saving, percent: this.percent, closing: this.closing, done: this.done };
  }
  async status() { const b = (await listBackups(this.dir)).at(-1); return { ...this.view(), current: summarize(this.store.db), undo: b ? { at: b.at } : null }; }
  /** 読み書きは1つずつ */
  #lock(fn) { const p = this.chain.then(fn); this.chain = p.catch(() => {}); return p; }
  #idle(what) {
    if (this.engine.isBusy()) throw new ProfileError(`配信に接続している間は${what}。「📡 ライブ」で切断してから、もう一度試してください`, 409);
    if (this.done) throw new ProfileError('入れ替えの用意ができています。TemaLive を開き直してください', 409);
  }
  #path(p) {
    p = String(p ?? '').trim();
    if (!isAbsolute(p) || extname(p).toLowerCase() !== EXT) throw new ProfileError(`ファイルの場所と名前（最後が ${EXT}）を指定してください`);
    p = resolve(p);
    if ((p + sep).toLowerCase().startsWith(resolve(this.dir).toLowerCase() + sep)) throw new ProfileError('TemaLive のデータのフォルダの中は指定できません。USBメモリや同期フォルダなど、別の場所にしてください');
    return p;
  }
  #progress = f => { const p = Math.floor(f * 100); if (p !== this.percent) { this.percent = p; this.#emit(); } };

  // ---------- 書き戻す ----------
  save() { return this.#lock(() => this.#save()); }
  async #save({ path = this.link?.path, force = false, history = null } = {}) {
    if (!path) throw new ProfileError('プロファイルのファイルが指定されていません');
    if (this.done) return { saved: false };
    const work = join(this.dir, WORK, 'out-' + randomUUID()), tmp = path + '.tmp';
    let to = null, wrote = false;
    try {
      await mkdir(work, { recursive: true });
      const snap = join(work, 'snapshot.sqlite'), now = snapshot(this.store.db, snap), list = await listMedia(this.mediaDir), media = mediaPrint(list);
      if (!force && this.link.digest === now.digest && this.link.media === media) return { saved: false };   // 変わっていない
      const same = async () => { if (!force && (await readHead(path)).rev !== this.link.rev) throw conflict(); };
      await same();
      this.saving = true; this.percent = 0; this.#emit();
      const rev = randomBytes(8).toString('hex'), savedAt = Date.now(), before = (history ?? [this.link.rev, ...this.link.history]).slice(0, MAX_HISTORY);
      const files = [{ path: DB, from: snap, size: (await stat(snap)).size }, ...list], total = files.reduce((a, f) => a + f.size, 0) || 1;
      const head = Buffer.from(JSON.stringify({ format: 'temalive-data', version: 1, appVersion: this.appVersion, rev, history: before, savedAt, device: hostname(), summary: now.summary, hasSignApiKey: now.hasSignApiKey,
        files: files.map(({ path, size }) => ({ path, size })) }));
      const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
      to = await open(tmp, 'w'); wrote = true;
      const put = async b => { for (let at = 0; at < b.length;) at += (await to.write(b, at)).bytesWritten; };
      await put(Buffer.concat([Buffer.from(MAGIC), len, head]));
      const sums = []; let n = 0;
      for (const f of files) {
        const hash = createHash('sha256'); let size = 0;
        for await (const part of createReadStream(f.from, { highWaterMark: 1 << 20 })) { hash.update(part); size += part.length; await put(part); this.#progress((n += part.length) / total); }
        if (size !== f.size) throw new ProfileError('保存している間に素材ファイルが変わりました。もう一度試してください', 409);
        sums.push(hash.digest());
      }
      await put(Buffer.concat(sums));
      await to.sync(); await to.close(); to = null;
      await same();   // 書いている間に、ほかのパソコンが更新していないか
      const next = { rev, history: before, savedAt, digest: now.digest, media };
      if (this.link?.path === path) await writeLink(this.dir, { ...this.link, next });   // 入れ替えた直後に落ちても、自分が書いたものだと分かるように
      await move(tmp, path); wrote = false;
      this.link = { path, ...next };
      await writeLink(this.dir, this.link);
      Object.assign(this, { state: 'ok', message: '', other: null });
      return { saved: true };
    } catch (e) {
      await to?.close().catch(() => {});
      if (wrote) await drop(tmp);
      throw await this.#failed(e);
    } finally { await drop(work); this.saving = false; this.#emit(); }
  }
  /** 読み書きの失敗を状態に残す */
  async #failed(e) {
    const x = explain(e);
    if (!this.link) return x;
    if (x.kind === 'conflict') { let o = null; try { o = otherOf(await readHead(this.link.path)); } catch {} this.#set('conflict', '', o); }
    else this.#set(x.kind === 'missing' ? 'missing' : x.kind === 'version' ? 'version' : 'error', x.message);
    return x;
  }
  /** 終了する前に呼ぶ。記録を閉じて、変わったところがあれば書き戻す */
  async finish() {
    this.close();
    if (!this.link || this.done) return { ok: true };
    this.closing = true; this.engine.close();
    try { await this.save(); return { ok: true }; } catch (e) { return { ok: false, conflict: e.kind === 'conflict', message: e.message }; }
  }
  close() { clearInterval(this.timer); clearTimeout(this.after); }

  /** ほかのパソコンで更新されていないか、つなぎ直されていないかを見る */
  poll() {
    return this.#lock(async () => {
      if (!this.link || this.done) return;
      try {
        const s = await limit(stat(this.link.path), 15000), key = `${s.mtimeMs}:${s.size}:${this.link.rev}`;
        if (key === this.seen && ['ok', 'newer', 'conflict'].includes(this.state)) return;
        const head = await readHead(this.link.path), rel = compare(head, this.link);
        this.seen = key;
        if (this.state === 'conflict' && rel !== 'ok') return;
        this.#set(rel, '', rel === 'ok' ? null : otherOf(head));
      } catch (e) { this.seen = ''; if (this.state !== 'conflict') await this.#failed(e); }
    }).catch(() => {});
  }

  // ---------- 場所を決める ----------
  /** 今のデータで新しいファイルを作り、そこを使う */
  create(path) {
    return this.#lock(async () => {
      if (this.done) this.#idle('');
      path = this.#path(path);
      if (this.link) await this.#save().catch(() => {});   // 今までのファイルも、できれば最新にしておく
      if (existsSync(path)) await this.#backupFile(path);
      const old = this.link;
      try { this.link = old?.path === path ? old : null; await this.#save({ path, force: true, history: [] }); } catch (e) { this.link = old; throw e; }
      return this.view();
    });
  }
  /** ほかのファイルを開く用意。中身を確かめて、置き換えるとどうなるかを返す（まだ何も変えない） */
  open(path) {
    return this.#lock(async () => {
      this.#idle('開けません');
      path = this.#path(path);
      await this.#cancel();
      const safe = await this.#safe(), id = randomUUID(), dir = join(this.dir, WORK, 'in-' + id);
      const { head, info, link } = await unpack(path, dir, this).catch(e => { throw explain(e); });
      this.staged = { id, dir, link };
      const lost = safe ? [] : this.store.sql("SELECT id, account, started FROM sessions WHERE mode='live' ORDER BY started DESC").all().filter(s => !info.ids.has(s.id));
      return { id, path, ...otherOf(head), summary: info.summary, media: head.files.length - 1, needKey: !!head.hasSignApiKey && !this.engine.settings.signApiKey, current: summarize(this.store.db), safe,
        onlyHere: { count: lost.length, sessions: lost.slice(0, 5).map(({ account, started }) => ({ account, started })) } };
    });
  }
  /** 今のデータが、いま指定しているファイルに入っているか（変わっていれば保存する） */
  async #safe() { if (!this.link) return false; try { await this.#save(); return (await readHead(this.link.path)).rev === this.link.rev; } catch { return false; } }
  async #cancel() { const s = this.staged; this.staged = null; if (s) await drop(s.dir); }
  cancel() { return this.#lock(() => this.#cancel()); }
  apply(id) {
    return this.#lock(async () => {
      this.#idle('開けません');
      const s = this.staged;
      if (!s || s.id !== id) throw new ProfileError('もう一度ファイルを選んでください', 409);
      if (this.engine.session?.mode === 'test') this.engine.endTestSession();
      await this.#ready(s.dir, { link: s.link, keep: !(await this.#safe()) });
      this.staged = null;
    });
  }
  async #ready(dir, opts) { await makeReady(this.dir, dir, localOf(this.store.db), opts); this.done = true; this.#emit(); }

  /** 別々に進んでいたとき：'file' はファイルのほうを使う。'here' はこのパソコンのほうで上書きする。どちらも、使わなかったほうを残す */
  resolve(use) {
    return this.#lock(async () => {
      this.#idle('選べません');
      if (!this.link) throw new ProfileError('プロファイルのファイルが指定されていません');
      const path = this.link.path;
      if (use === 'file') {
        const dir = join(this.dir, WORK, 'in-' + randomUUID());
        const { link } = await unpack(path, dir, this).catch(e => { throw explain(e); });
        await this.#ready(dir, { link, keep: true });
        return { restart: true };
      }
      if (this.state === 'version') throw new ProfileError(this.message, 409);
      let head = null;
      if (existsSync(path)) { await this.#backupFile(path); head = await readHead(path).catch(() => null); }
      // 両方の続きだという印を付ける（もう1台がどちらのデータで止まっていても、次に開いたときに読み込める）
      await this.#save({ force: true, history: [...new Set([...(head ? [head.rev, ...head.history] : []), this.link.rev, ...this.link.history])] });
      return { restart: false };
    });
  }
  async #backupFile(path) {
    const root = join(this.dir, 'backups');
    await mkdir(root, { recursive: true });
    await copyFile(path, join(root, `プロファイル-${stamp()}${EXT}`)).catch(e => { throw explain(e); });
    for (const n of (await readdir(root)).filter(n => OLD_FILE_RE.test(n)).sort().slice(0, -KEEP_BACKUPS)) await drop(join(root, n));
  }
  /** ファイルを使うのをやめる（ファイルもこのパソコンのデータも、そのまま残る） */
  unlink() { return this.#lock(async () => { this.#idle('変えられません'); await this.#safe(); await rm(join(this.dir, LINK), { force: true }); this.link = null; this.#set('ok'); this.#emit(); }); }

  /** 最後に入れ替える前のデータに戻す（戻す前の状態も、同じように残る） */
  undo() {
    return this.#lock(async () => {
      this.#idle('戻せません');
      const last = (await listBackups(this.dir)).at(-1);
      if (!last) throw new ProfileError('戻せるデータがありません', 404);
      await this.#cancel(); await this.#safe();
      const dir = join(this.dir, WORK, 'in-' + randomUUID());
      try {
        await cp(last.dir, dir, { recursive: true, preserveTimestamps: true });
        check(join(dir, DB), this.schemaVersion);
        await this.#ready(dir, { keep: true });
      } catch (e) { await drop(dir); throw explain(e); }
    });
  }
}

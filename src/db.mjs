// ローカルSQLite（Node標準の node:sqlite）への記録と集計。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { avatarKey } from './normalize.mjs';

const SCHEMA_VERSION = 2;

// ライブ配信の記録ではテスト送信を集計から除外する。テスト用セッションでは全件数える。
const COUNTED = `(e.test = 0 OR s.mode = 'test')`;
// 「集計から外すギフト」（設定）に当たるギフトはコイン・個数・人数に数えない。記録自体は残す。
const GIFT = `(e.type='gift' AND ld_skip(e.gift_id, e.gift_name)=0)`;
// ハートミー（ファンクラブに入るギフト）
export const HEART_ME_ID = '7934';
export const isHeartMe = (id, name) => String(id ?? '') === HEART_ME_ID || /^heart\s*me$/i.test(String(name ?? '').trim());
const HEART_SQL = `e.type='gift' AND (e.gift_id='${HEART_ME_ID}' OR lower(trim(e.gift_name)) IN ('heart me','heartme'))`;
const TOTALS = `
  COALESCE(SUM(CASE WHEN ${GIFT} THEN e.coins END),0) AS coins,
  COALESCE(SUM(CASE WHEN ${GIFT} THEN e.count END),0) AS gifts,
  COALESCE(SUM(CASE WHEN e.type='like' THEN e.count END),0) AS likes,
  COALESCE(SUM(e.type='follow'),0) AS follows,
  COALESCE(SUM(e.type='share'),0) AS shares,
  COALESCE(SUM(e.type='chat'),0) AS comments,
  COALESCE(SUM(e.type='member'),0) AS joins,
  COUNT(DISTINCT CASE WHEN ${GIFT} AND e.user_id<>'' THEN e.user_id END) AS gifters,
  COUNT(DISTINCT CASE WHEN e.user_id<>'' THEN e.user_id END) AS users`;

export class Store {
  /** SQL文を組み立てて使い回す（いいねのたびに組み立て直さないように）。形が毎回変わる文には使わない */
  sql(text) {
    let st = this.stmts.get(text);
    if (!st) { st = this.db.prepare(text); this.stmts.set(text, st); }
    return st;
  }

  constructor(dir) {
    this.stmts = new Map();
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.path = join(dir, 'livedeck.sqlite');
    this.db = new DatabaseSync(this.path);
    this.excludedKeys = [];
    this.giftLabels = new Map();
    this.db.function('ld_skip', (id, name) => (this.isExcludedGift(name, id) ? 1 : 0));
    this.db.function('ld_label', (id, name) => this.giftLabel(id, name));
    const version = this.sql('PRAGMA user_version').get().user_version;
    if (version > SCHEMA_VERSION) { this.db.close(); throw new Error('NEWER_DATABASE_SCHEMA'); }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, account TEXT NOT NULL DEFAULT '',
        started INTEGER NOT NULL, ended INTEGER, peak_viewers INTEGER DEFAULT 0, room_likes INTEGER DEFAULT 0, title TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        dedupe TEXT, type TEXT NOT NULL, at INTEGER NOT NULL, user_id TEXT NOT NULL DEFAULT '', nickname TEXT DEFAULT '',
        gift_id TEXT, gift_name TEXT, unit_coins INTEGER DEFAULT 0, count INTEGER DEFAULT 0, coins INTEGER DEFAULT 0,
        comment TEXT, test INTEGER NOT NULL DEFAULT 0, random INTEGER NOT NULL DEFAULT 0, memo TEXT, flags TEXT, UNIQUE(session, dedupe));
      CREATE INDEX IF NOT EXISTS events_session ON events(session, type, at);
      CREATE INDEX IF NOT EXISTS events_user ON events(user_id, session);
      CREATE TABLE IF NOT EXISTS listeners(
        account TEXT NOT NULL, user_id TEXT NOT NULL, handle TEXT DEFAULT '', nickname TEXT DEFAULT '', avatar TEXT,
        first_seen INTEGER, last_seen INTEGER, note TEXT DEFAULT '', PRIMARY KEY(account, user_id));
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gift_icons(gift_id TEXT PRIMARY KEY, url TEXT NOT NULL, name TEXT, coins INTEGER, updated INTEGER);
      `);
    // 版2：ランダムギフトの印（0=なし 1=受信データで判別 2=手で指定 -1=手で外した）とメモ、受信時の印
    const cols = new Set(this.sql('PRAGMA table_info(events)').all().map(c => c.name));
    if (!cols.has('random')) this.db.exec('ALTER TABLE events ADD COLUMN random INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('memo')) this.db.exec('ALTER TABLE events ADD COLUMN memo TEXT');
    if (!cols.has('flags')) this.db.exec('ALTER TABLE events ADD COLUMN flags TEXT');
    // リスナー情報（フォロー・ハートミーした日、メンバー・ギフターのレベル）。列を足すだけなので古い版でも開ける
    const lcols = new Set(this.sql('PRAGMA table_info(listeners)').all().map(c => c.name));
    for (const [c, t] of [['follow_since', 'INTEGER'], ['follow_src', 'TEXT'], ['heart_since', 'INTEGER'], ['heart_src', 'TEXT'],
      ['member_level', 'INTEGER'], ['member_level_at', 'INTEGER'], ['member_level_src', 'TEXT'],
      ['gifter_level', 'INTEGER'], ['gifter_level_at', 'INTEGER'], ['gifter_level_src', 'TEXT'], ['follow_status', 'INTEGER'],
      ['avatar_key', 'TEXT'], ['bio', 'TEXT']]) {
      if (!lcols.has(c)) this.db.exec(`ALTER TABLE listeners ADD COLUMN ${c} ${t}`);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS level_log(account TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, level INTEGER NOT NULL, at INTEGER NOT NULL, src TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS level_log_user ON level_log(account, user_id, kind, at);`);
    // ID・名前・アイコン・プロフィールの変更の記録と、使ったスタンプの記録
    this.db.exec(`CREATE TABLE IF NOT EXISTS profile_changes(account TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL, field TEXT NOT NULL, old TEXT, new TEXT);
      CREATE INDEX IF NOT EXISTS profile_changes_user ON profile_changes(account, user_id, at);
      CREATE TABLE IF NOT EXISTS emote_log(account TEXT NOT NULL, user_id TEXT NOT NULL, session INTEGER, at INTEGER NOT NULL, emote_id TEXT NOT NULL, scene TEXT, image TEXT, src TEXT, dedupe TEXT UNIQUE);
      CREATE INDEX IF NOT EXISTS emote_log_user ON emote_log(account, user_id, emote_id);`);
    // ギフト一覧（TikTokから取ったもの・届いたギフトから覚えたもの）と、受け取れなかった通知の種類・件数（名前などの中身は残さない）
    this.db.exec(`CREATE TABLE IF NOT EXISTS gift_catalog(gift_id TEXT PRIMARY KEY, name TEXT NOT NULL, coins INTEGER NOT NULL DEFAULT 0, type INTEGER, icon TEXT, listed INTEGER NOT NULL DEFAULT 0, first_seen INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS missed_messages(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, method TEXT NOT NULL, reason TEXT NOT NULL, shape TEXT DEFAULT '', count INTEGER NOT NULL DEFAULT 0, first INTEGER, last INTEGER, PRIMARY KEY(session, method, reason));`);
    this.catalog = new Map(this.sql('SELECT gift_id AS id, name, coins, type, icon, listed FROM gift_catalog').all().map(g => [g.id, { ...g }]));
    if (!lcols.has('follow_since')) this.backfillListenerDates();
    this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION};`);
    // 前回終了時に開いたままのセッションを閉じる
    this.db.exec(`UPDATE sessions SET ended = COALESCE((SELECT MAX(at) FROM events WHERE session = sessions.id), started) WHERE ended IS NULL`);
    this.q = {
      insertEvent: this.sql(`INSERT OR IGNORE INTO events(session,dedupe,type,at,user_id,nickname,gift_id,gift_name,unit_coins,count,coins,comment,test,random,memo,flags)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
      upsertListener: this.sql(`INSERT INTO listeners(account,user_id,handle,nickname,avatar,first_seen,last_seen) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(account,user_id) DO UPDATE SET handle=COALESCE(NULLIF(excluded.handle,''),handle), nickname=COALESCE(NULLIF(excluded.nickname,''),nickname),
        avatar=COALESCE(excluded.avatar,avatar), last_seen=MAX(last_seen, excluded.last_seen)`),
      getKV: this.sql('SELECT value FROM kv WHERE key=?'),
      setKV: this.sql('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    };
  }

  close() { try { this.db.close(); } catch {} }

  get(key, fallback = null) {
    const row = this.q.getKV.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  set(key, value) { this.q.setKV.run(key, JSON.stringify(value)); return value; }
  del(key) { this.sql('DELETE FROM kv WHERE key=?').run(key); }
  kvKeys(prefix) { return this.sql("SELECT key FROM kv WHERE substr(key, 1, length(?)) = ?").all(prefix, prefix).map(r => r.key); }

  startSession({ mode = 'live', account = '', at = Date.now() } = {}) {
    const id = randomUUID();
    this.sql('INSERT INTO sessions(id,mode,account,started) VALUES(?,?,?,?)').run(id, mode, account, at);
    return this.session(id);
  }
  endSession(id, at = Date.now()) { this.sql('UPDATE sessions SET ended=? WHERE id=? AND ended IS NULL').run(at, id); }
  reopenSession(id) { this.sql('UPDATE sessions SET ended=NULL WHERE id=?').run(id); }
  session(id) { return this.sql('SELECT * FROM sessions WHERE id=?').get(id) ?? null; }
  updateSessionMeta(id, { peakViewers, roomLikes } = {}) {
    if (peakViewers != null) this.sql('UPDATE sessions SET peak_viewers=MAX(COALESCE(peak_viewers,0),?) WHERE id=?').run(peakViewers, id);
    if (roomLikes != null) this.sql('UPDATE sessions SET room_likes=MAX(COALESCE(room_likes,0),?) WHERE id=?').run(roomLikes, id);
  }
  renameSession(id, title) { this.sql('UPDATE sessions SET title=? WHERE id=?').run(String(title ?? '').slice(0, 80), id); }

  /** 1件の確定イベントを保存。保存した行のID（重複＝同じmsgIdなら 0）を返す。 */
  insertEvent(sessionId, r) {
    const res = this.q.insertEvent.run(sessionId, r.dedupe ?? null, r.type, r.at, r.userId ?? '', r.nickname ?? '',
      r.giftId ?? null, r.giftName ?? null, r.unitCoins ?? 0, r.count ?? 0, r.coins ?? 0, r.comment ?? null, r.test ? 1 : 0,
      r.random ?? 0, r.memo ?? null, r.flags ? JSON.stringify(r.flags) : null);
    return res.changes > 0 ? Number(res.lastInsertRowid) : 0;
  }

  /** ランダムギフトの印とメモ（ギフトの記録だけ） */
  setEventRandom(id, { random, memo } = {}) {
    const ev = this.sql("SELECT * FROM events WHERE id=? AND type='gift'").get(Number(id));
    if (!ev) return null;
    const next = random === undefined ? ev.random : random ? (ev.random === 1 ? 1 : 2) : -1;
    const m = memo === undefined ? ev.memo : String(memo ?? '').trim().slice(0, 300) || null;
    this.sql('UPDATE events SET random=?, memo=? WHERE id=?').run(next, m, ev.id);
    return this.randomRow(ev.id);
  }
  randomRow(id) {
    return this.sql(`SELECT e.id, e.session, e.at, e.user_id AS userId, e.nickname, l.handle, e.gift_id AS giftId, e.gift_name AS giftName, ld_label(e.gift_id, e.gift_name) AS giftLabel,
        e.unit_coins AS unitCoins, e.count, e.coins, e.random, e.memo, e.flags, e.test
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id WHERE e.id=?`).get(Number(id)) ?? null;
  }
  /** その配信のランダムギフト（受信データで判別したもの・手で指定したもの） */
  randomGifts(sessionId) {
    return this.sql(`SELECT e.id, e.session, e.at, e.user_id AS userId, e.nickname, l.handle, e.gift_id AS giftId, e.gift_name AS giftName, ld_label(e.gift_id, e.gift_name) AS giftLabel,
        e.unit_coins AS unitCoins, e.count, e.coins, e.random, e.memo, e.flags, e.test
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id
      WHERE e.session=? AND e.type='gift' AND e.random>0 ORDER BY e.at DESC, e.id DESC LIMIT 500`).all(sessionId);
  }
  /** リスナーの記録を更新する。前と比べて ID・名前・アイコン・プロフィールが変わっていたら、その一覧を返す（記録もする） */
  touchListener(account, e) {
    if (!e.userId) return [];
    const row = this.sql('SELECT handle, nickname, avatar, avatar_key, bio, follow_status FROM listeners WHERE account=? AND user_id=?').get(account, e.userId);
    const key = e.avatar ? avatarKey(e.avatar) : null;
    const changes = row ? this.#profileChanges(account, e, row, key) : [];
    this.q.upsertListener.run(account, e.userId, e.handle ?? '', e.nickBlank ? '' : e.nickname ?? '', e.avatar ?? null, e.at, e.at);
    // アイコンの見分け用の名前とプロフィールの文は、届いて、前と違うときだけ書く（届かなかったときは前のまま）
    if ((key && key !== row?.avatar_key) || (e.bio && e.bio !== row?.bio)) this.sql('UPDATE listeners SET avatar_key=COALESCE(?,avatar_key), bio=COALESCE(?,bio) WHERE account=? AND user_id=?').run(key, e.bio || null, account, e.userId);
    this.autoListenerInfo(account, e, row);
    return changes;
  }
  // 前の記録があって、両方に値があるときだけ比べる（届かなかった・前は記録していなかった、は変更とみなさない）
  #profileChanges(account, e, row, key) {
    const ch = [];
    if (e.handle && row.handle && e.handle !== row.handle) ch.push({ field: 'handle', old: row.handle, new: e.handle });
    if (!e.nickBlank && e.nickname && row.nickname && row.nickname !== row.handle && e.nickname !== row.nickname) ch.push({ field: 'nickname', old: row.nickname, new: e.nickname });
    if (key && row.avatar_key && key !== row.avatar_key) ch.push({ field: 'avatar', old: row.avatar, new: e.avatar });
    if (e.bio && row.bio && e.bio !== row.bio) ch.push({ field: 'bio', old: row.bio, new: e.bio });
    for (const c of ch) this.sql('INSERT INTO profile_changes(account,user_id,at,field,old,new) VALUES(?,?,?,?,?,?)').run(account, e.userId, e.at, c.field, c.old, c.new);
    return ch;
  }
  /** 使ったスタンプを記録する。同じ通知を2回受け取っても1回だけ。新しく記録したものがあれば true */
  recordEmotes(account, sessionId, e, src) {
    let added = false;
    (e.emotes ?? []).forEach((m, i) => {
      const r = this.sql('INSERT OR IGNORE INTO emote_log(account,user_id,session,at,emote_id,scene,image,src,dedupe) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(account, e.userId, sessionId, e.at, m.id, m.scene, m.image, src, e.msgId ? `${src}:${e.msgId}:${i}` : null);
      if (r.changes) added = true;
    });
    return added;
  }
  /** よく使うスタンプ（多い順）。userIds を渡すと、その人たちの分をまとめて { userId: [...] } で返す */
  topEmotes(account, userIds, limit = 3) {
    const out = {};
    for (let i = 0; i < userIds.length; i += 500) {
      const ids = userIds.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT user_id AS userId, emote_id AS id, MAX(scene) AS scene, MAX(image) AS image, COUNT(*) AS n FROM emote_log
        WHERE account=? AND user_id IN (${ids.map(() => '?').join(',')}) GROUP BY user_id, emote_id ORDER BY n DESC, MAX(at) DESC`).all(account, ...ids);
      for (const r of rows) { const a = (out[r.userId] ??= []); if (a.length < limit) a.push({ id: r.id, scene: r.scene, image: r.image, n: r.n }); }
    }
    return out;
  }

  /** 受信データから分かるリスナー情報を記録する。日付は空のときだけ入れ、手で入れた値は上書きしない */
  autoListenerInfo(account, e, row = null) {
    const upd = (sql, ...a) => this.sql(`UPDATE listeners SET ${sql} WHERE account=? AND user_id=?`).run(...a, account, e.userId);
    if (e.type === 'follow') this.sql(`UPDATE listeners SET follow_since=?, follow_src='auto' WHERE account=? AND user_id=? AND follow_since IS NULL`).run(e.at, account, e.userId);
    if (e.type === 'gift' && isHeartMe(e.giftId, e.giftName)) this.sql(`UPDATE listeners SET heart_since=?, heart_src='auto' WHERE account=? AND user_id=? AND heart_since IS NULL`).run(e.at, account, e.userId);
    if (e.followStatus != null && e.followStatus !== row?.follow_status) upd('follow_status=?', e.followStatus);
    for (const kind of ['member', 'gifter']) {
      const lv = e[kind + 'Level'];
      if (lv > 0) this.setLevel(account, e.userId, kind, lv, 'auto', e.at);
    }
  }

  /** レベルを記録する（変わったときだけ履歴に残す） */
  setLevel(account, userId, kind, level, src, at = Date.now()) {
    if (!['member', 'gifter'].includes(kind)) throw new Error('kind');
    const cur = this.sql(`SELECT ${kind}_level AS lv, ${kind}_level_at AS at FROM listeners WHERE account=? AND user_id=?`).get(account, userId);
    if (!cur) return false;
    if (src === 'auto' && cur.lv === level && at - (cur.at ?? 0) < 600000) return true;   // いいねなどで何度も届くので、同じ値なら10分に1回だけ書く
    if (level == null) { this.sql(`UPDATE listeners SET ${kind}_level=NULL, ${kind}_level_at=NULL, ${kind}_level_src=NULL WHERE account=? AND user_id=?`).run(account, userId); return true; }
    this.sql(`UPDATE listeners SET ${kind}_level=?, ${kind}_level_at=?, ${kind}_level_src=? WHERE account=? AND user_id=?`).run(level, at, src, account, userId);
    if (cur.lv !== level) this.sql('INSERT INTO level_log(account,user_id,kind,level,at,src) VALUES(?,?,?,?,?,?)').run(account, userId, kind, level, at, src);
    return true;
  }

  /** 手で入れたリスナー情報（フォロー・ハートミーした日）。日付は ms（null で消す）。渡さなかった項目は変えない。レベルは配信の記録から自動で入るだけ */
  setListenerInfo(account, userId, info = {}) {
    if (!this.sql('SELECT 1 FROM listeners WHERE account=? AND user_id=?').get(account, userId)) return false;
    for (const k of ['follow', 'heart']) {
      if (!(k + 'Since' in info)) continue;
      const v = info[k + 'Since'];
      this.sql(`UPDATE listeners SET ${k}_since=?, ${k}_src=? WHERE account=? AND user_id=?`).run(v ?? null, v == null ? null : 'manual', account, userId);
    }
    return true;
  }

  /** これまでの記録から、フォロー・ハートミーした日を埋める（初回だけ） */
  backfillListenerDates() {
    const live = `FROM events e JOIN sessions s ON s.id=e.session WHERE s.mode='live' AND e.test=0 AND s.account=listeners.account AND e.user_id=listeners.user_id`;
    this.db.exec(`UPDATE listeners SET follow_since=(SELECT MIN(e.at) ${live} AND e.type='follow'), follow_src='auto' WHERE follow_since IS NULL AND EXISTS(SELECT 1 ${live} AND e.type='follow')`);
    this.db.exec(`UPDATE listeners SET heart_since=(SELECT MIN(e.at) ${live} AND ${HEART_SQL}), heart_src='auto' WHERE heart_since IS NULL AND EXISTS(SELECT 1 ${live} AND ${HEART_SQL})`);
  }

  sessionTotals(id) {
    return this.sql(`SELECT ${TOTALS} FROM events e JOIN sessions s ON s.id=e.session WHERE e.session=? AND ${COUNTED}`).get(id);
  }

  listSessions({ limit = 50, offset = 0, mode, account } = {}) {
    const cond = [], args = [];
    if (mode) { cond.push('s.mode = ?'); args.push(mode); }
    if (account) { cond.push('s.account = ?'); args.push(account); }
    const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
    args.push(limit, offset);
    return this.sql(`SELECT s.*, ${TOTALS} FROM sessions s LEFT JOIN events e ON e.session=s.id AND ${COUNTED}
      ${where} GROUP BY s.id ORDER BY s.started DESC LIMIT ? OFFSET ?`).all(...args);
  }

  sessionDetail(id) {
    const session = this.session(id);
    if (!session) return null;
    const totals = this.sessionTotals(id);
    const topGifters = this.sql(`SELECT e.user_id AS userId, MAX(e.nickname) AS nickname, MAX(l.handle) AS handle, SUM(e.coins) AS coins, SUM(e.count) AS gifts
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id WHERE e.session=? AND e.user_id<>'' AND ${GIFT} AND ${COUNTED}
      GROUP BY e.user_id ORDER BY coins DESC, gifts DESC LIMIT 50`).all(id);
    const topLikers = this.sql(`SELECT e.user_id AS userId, MAX(e.nickname) AS nickname, MAX(l.handle) AS handle, SUM(e.count) AS likes
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id WHERE e.session=? AND e.type='like' AND ${COUNTED}
      GROUP BY e.user_id ORDER BY likes DESC LIMIT 20`).all(id);
    const giftBreakdown = this.sql(`SELECT e.gift_id AS giftId, MAX(e.gift_name) AS giftName, ld_label(e.gift_id, MAX(e.gift_name)) AS giftLabel, MAX(e.unit_coins) AS unitCoins, SUM(e.count) AS count, SUM(e.coins) AS coins, MAX(ld_skip(e.gift_id, e.gift_name)) AS excluded
      FROM events e JOIN sessions s ON s.id=e.session WHERE e.session=? AND e.type='gift' AND ${COUNTED}
      GROUP BY e.gift_id ORDER BY excluded, coins DESC, count DESC`).all(id);
    const timeline = this.sql(`SELECT (e.at - ?) / 60000 AS minute,
      COALESCE(SUM(CASE WHEN ${GIFT} THEN e.coins END),0) AS coins,
      COALESCE(SUM(CASE WHEN e.type='like' THEN e.count END),0) AS likes,
      COALESCE(SUM(e.type='chat'),0) AS comments, COALESCE(SUM(e.type='follow'),0) AS follows
      FROM events e JOIN sessions s ON s.id=e.session WHERE e.session=? AND ${COUNTED} GROUP BY minute ORDER BY minute`).all(session.started, id);
    return { session, totals, topGifters, topLikers, giftBreakdown, timeline };
  }

  sessionEvents(id, { type, limit = 200, offset = 0, userId } = {}) {
    const cond = ['e.session = ?'], args = [id];
    if (type) { cond.push('e.type = ?'); args.push(type); }
    if (userId) { cond.push('e.user_id = ?'); args.push(userId); }
    return this.sql(`SELECT e.* FROM events e WHERE ${cond.join(' AND ')} ORDER BY e.at DESC, e.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  }

  accounts() {
    return this.sql(`SELECT account, COUNT(*) AS sessions, MAX(started) AS last FROM sessions WHERE mode='live' AND account<>'' GROUP BY account ORDER BY last DESC`).all();
  }

  listListeners({ account = '', q = '', sort = 'coins', limit = 100, offset = 0 } = {}) {
    const sorts = { coins: 'coins DESC', likes: 'likes DESC', gifts: 'gifts DESC', comments: 'comments DESC', sessions: 'sessions DESC', last: 'l.last_seen DESC', first: 'l.first_seen DESC',
      follow: 'l.follow_since IS NULL, l.follow_since ASC', heart: 'l.heart_since IS NULL, l.heart_since ASC', member: 'COALESCE(l.member_level,0) DESC', gifter: 'COALESCE(l.gifter_level,0) DESC', emotes: 'emotes DESC' };
    const order = sorts[sort] ?? sorts.coins;
    const like = `%${String(q).replace(/[%_]/g, m => '\\' + m)}%`;
    return this.sql(`SELECT l.*, COALESCE(a.coins,0) AS coins, COALESCE(a.gifts,0) AS gifts, COALESCE(a.likes,0) AS likes,
        COALESCE(a.comments,0) AS comments, COALESCE(a.sessions,0) AS sessions,
        (SELECT COUNT(*) FROM emote_log m WHERE m.account=l.account AND m.user_id=l.user_id) AS emotes
      FROM listeners l LEFT JOIN (
        SELECT e.user_id, s.account,
          SUM(CASE WHEN ${GIFT} THEN e.coins ELSE 0 END) AS coins, SUM(CASE WHEN ${GIFT} THEN e.count ELSE 0 END) AS gifts,
          SUM(CASE WHEN e.type='like' THEN e.count ELSE 0 END) AS likes, SUM(e.type='chat') AS comments, COUNT(DISTINCT e.session) AS sessions
        FROM events e JOIN sessions s ON s.id=e.session WHERE s.mode='live' AND e.test=0 AND (?='' OR s.account=?) GROUP BY e.user_id, s.account
      ) a ON a.user_id=l.user_id AND a.account=l.account
      WHERE (?='' OR l.account=?) AND (?='' OR l.nickname LIKE ? ESCAPE '\\' OR l.handle LIKE ? ESCAPE '\\')
      ORDER BY ${order}, l.last_seen DESC LIMIT ? OFFSET ?`).all(account, account, account, account, q, like, like, limit, offset);
  }

  listenerDetail(account, userId) {
    const profile = this.sql('SELECT * FROM listeners WHERE account=? AND user_id=?').get(account, userId);
    if (!profile) return null;
    const base = `FROM events e JOIN sessions s ON s.id=e.session WHERE s.mode='live' AND e.test=0 AND s.account=? AND e.user_id=?`;
    const totals = this.sql(`SELECT ${TOTALS}, COUNT(DISTINCT e.session) AS sessions ${base}`).get(account, userId);
    const perSession = this.sql(`SELECT s.id, s.started, s.ended, s.title,
        COALESCE(SUM(CASE WHEN ${GIFT} THEN e.coins END),0) AS coins, COALESCE(SUM(CASE WHEN ${GIFT} THEN e.count END),0) AS gifts,
        COALESCE(SUM(CASE WHEN e.type='like' THEN e.count END),0) AS likes, COALESCE(SUM(e.type='chat'),0) AS comments,
        MIN(e.at) AS first_at, MAX(e.at) AS last_at ${base} GROUP BY s.id ORDER BY s.started DESC LIMIT 200`).all(account, userId);
    const gifts = this.sql(`SELECT e.gift_id AS giftId, MAX(e.gift_name) AS giftName, ld_label(e.gift_id, MAX(e.gift_name)) AS giftLabel, SUM(e.count) AS count, SUM(e.coins) AS coins, MAX(ld_skip(e.gift_id, e.gift_name)) AS excluded
      ${base} AND e.type='gift' GROUP BY e.gift_id ORDER BY coins DESC`).all(account, userId);
    const recent = this.sql(`SELECT e.* ${base} AND e.type IN ('gift','chat','follow','share') ORDER BY e.at DESC LIMIT 100`).all(account, userId);
    const levels = this.sql('SELECT kind, level, at, src FROM level_log WHERE account=? AND user_id=? ORDER BY at DESC LIMIT 100').all(account, userId);
    const changes = this.sql('SELECT at, field, old, new FROM profile_changes WHERE account=? AND user_id=? ORDER BY at DESC LIMIT 100').all(account, userId);
    const emotes = this.topEmotes(account, [userId], 100)[userId] ?? [];
    return { profile, totals, perSession, gifts, recent, levels, changes, emotes };
  }

  /**
   * この配信で初めて反応したリスナーの来訪区分。今の配信は数えない。
   * new=初見 / returning=久しぶり / regular=常連 / normal=それ以外
   */
  visitorStatus(account, userId, currentSessionId, { now = Date.now(), regularVisits = 5, returningDays = 14 } = {}) {
    const profile = this.sql('SELECT first_seen, last_seen FROM listeners WHERE account=? AND user_id=?').get(account, userId);
    const past = this.sql(`SELECT COUNT(DISTINCT e.session) AS visits, MAX(e.at) AS last FROM events e JOIN sessions s ON s.id=e.session
      WHERE s.mode='live' AND e.test=0 AND s.account=? AND e.user_id=? AND e.session<>?`).get(account, userId, currentSessionId);
    const visits = past?.visits ?? 0;
    if (!profile || !visits) return { type: 'new', visits: 0, daysAway: null };
    const daysAway = past.last ? Math.floor((now - past.last) / 86400000) : null;
    if (daysAway != null && daysAway >= returningDays) return { type: 'returning', visits, daysAway };
    if (visits >= regularVisits) return { type: 'regular', visits, daysAway };
    return { type: 'normal', visits, daysAway };
  }

  /** "Rose, 5655" のような指定（名前またはID）。空なら何も外さない */
  setExcludedGifts(spec) { this.excludedKeys = String(spec ?? '').split(/[,、]/).map(x => x.trim().toLowerCase()).filter(Boolean); }
  isExcludedGift(name, id) {
    if (!this.excludedKeys.length) return false;
    const n = String(name ?? '').toLowerCase(), g = String(id ?? ''), l = String(this.giftLabels.get(g) ?? '').toLowerCase();
    return this.excludedKeys.some(k => k === n || (g && k === g) || (l && k === l));
  }

  /** ギフトの日本語の表示名（ギフトID → 名前） */
  setGiftLabels(map) { this.giftLabels = new Map(Object.entries(map ?? {}).map(([k, v]) => [String(k), String(v)])); }
  giftLabel(id, name) { return this.giftLabels.get(String(id ?? '')) ?? name ?? null; }
  giftIdByLabel(label) { const l = String(label ?? '').toLowerCase(); for (const [k, v] of this.giftLabels) if (v.toLowerCase() === l) return k; return null; }

  /** この配信の初見の人数（ほかの配信に記録が無い人）。テスト用の記録では全員を初見とみなす */
  sessionNewcomers(id) {
    const session = this.session(id);
    if (!session) return 0;
    if (session.mode !== 'live') return this.sql("SELECT COUNT(DISTINCT user_id) AS n FROM events WHERE session=? AND user_id<>''").get(id).n;
    return this.sql(`SELECT COUNT(DISTINCT e.user_id) AS n FROM events e WHERE e.session=? AND e.user_id<>'' AND e.test=0 AND NOT EXISTS (
        SELECT 1 FROM events x JOIN sessions sx ON sx.id=x.session WHERE x.user_id=e.user_id AND x.session<>e.session AND sx.mode='live' AND sx.account=? AND x.test=0)`).get(id, session.account).n;
  }

  // ---------- ギフト一覧 ----------
  catalogGift(id) { return this.catalog.get(String(id ?? '')) ?? null; }
  /**
   * ギフトの名前・コイン数・種類・画像を覚える。listed=true は TikTok の一覧から（値段0も正しい値として扱う）。
   * @returns {object[]} 初めて覚えたギフト
   */
  saveCatalog(list, { listed = false, at = Date.now() } = {}) {
    const added = [], changed = [];
    for (const g of list) {
      const id = String(g.id ?? ''), old = this.catalog.get(id);
      if (!id || !g.name) continue;
      const next = { id, name: g.name, coins: g.coins || (listed ? 0 : old?.coins ?? 0), type: g.type ?? old?.type ?? null, icon: g.icon ?? old?.icon ?? null, listed: listed || old?.listed ? 1 : 0 };
      if (!old) added.push(next);
      // 画像のURLは毎回変わる署名が付くので、画像だけの違いでは書き直さない
      if (!old || old.name !== next.name || old.coins !== next.coins || old.type !== next.type || !old.icon !== !next.icon || old.listed !== next.listed) changed.push(next);
    }
    if (!changed.length) return added;
    const st = this.sql(`INSERT INTO gift_catalog(gift_id,name,coins,type,icon,listed,first_seen,updated) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(gift_id) DO UPDATE SET name=excluded.name, coins=excluded.coins, type=excluded.type, icon=excluded.icon, listed=excluded.listed, updated=excluded.updated`);
    this.db.exec('BEGIN');
    try {
      for (const g of changed) st.run(g.id, g.name, g.coins, g.type, g.icon, g.listed, at, at);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    for (const g of changed) this.catalog.set(g.id, g);
    return added;
  }
  /** 名前かコイン数が分からないまま記録したギフト（IDごと） */
  unknownGifts() {
    return this.sql(`SELECT gift_id AS id, MAX(gift_name) AS name, MAX(unit_coins) AS coins, SUM(count) AS count, MAX(at) AS last FROM events
      WHERE type='gift' AND flags LIKE '%"unknown":true%' GROUP BY gift_id ORDER BY last DESC`).all();
  }
  /** 分からないまま記録したギフトに、一覧で分かった名前とコイン数を入れる。直したギフトを返す */
  resolveUnknownGifts() {
    const done = [];
    for (const u of this.unknownGifts()) {
      const g = this.catalogGift(u.id);
      if (!g || (!g.coins && !g.listed)) continue;
      this.sql(`UPDATE events SET gift_name=?, unit_coins=CASE WHEN unit_coins>0 THEN unit_coins ELSE ? END, coins=count*(CASE WHEN unit_coins>0 THEN unit_coins ELSE ? END), flags=NULLIF(json_remove(flags,'$.unknown'),'{}')
        WHERE type='gift' AND gift_id=? AND flags LIKE '%"unknown":true%'`).run(g.name, g.coins, g.coins, String(u.id));
      const icon = this.sql('SELECT url FROM gift_icons WHERE gift_id=?').get(String(u.id))?.url ?? g.icon;
      if (icon) this.saveGiftIcon({ giftId: u.id, url: icon, name: g.name, coins: g.coins });
      done.push({ ...g, count: u.count });
    }
    return done;
  }
  /** 一覧にあって、まだ届いたことのないギフト（トリガー・目標で先に選べるように） */
  unseenGifts() {
    const seen = new Set(this.sql("SELECT DISTINCT gift_id AS id FROM events WHERE type='gift'").all().map(r => String(r.id)));
    return [...this.catalog.values()].filter(g => g.listed && !seen.has(g.id)).sort((a, b) => a.coins - b.coins || a.name.localeCompare(b.name))
      .map(g => ({ id: g.id, name: g.name, coins: g.coins, label: this.giftLabels.get(g.id) ?? null }));
  }
  // ---------- 受け取れなかった通知 ----------
  addMissed(sessionId, { method, reason, shape = '', count = 1 }, at = Date.now()) {
    this.sql(`INSERT INTO missed_messages(session,method,reason,shape,count,first,last) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(session,method,reason) DO UPDATE SET count=count+excluded.count, last=excluded.last, shape=CASE WHEN length(excluded.shape)>length(shape) THEN excluded.shape ELSE shape END`)
      .run(sessionId, String(method).slice(0, 80), String(reason).slice(0, 20), String(shape).slice(0, 400), Math.max(1, Number(count) || 1), at, at);
  }
  missedSummary({ days = 30 } = {}) {
    return this.sql(`SELECT method, reason, SUM(count) AS count, COUNT(DISTINCT session) AS sessions, MIN(first) AS first, MAX(last) AS last, MAX(shape) AS shape
      FROM missed_messages WHERE last>=? GROUP BY method, reason ORDER BY count DESC`).all(Date.now() - days * 86400000);
  }

  /** ギフト画像のURLを覚えておく（瓶の演出を作り直すときに使う） */
  saveGiftIcon({ giftId, url, name, coins, at = Date.now() }) {
    if (!giftId || !url) return;
    this.sql(`INSERT INTO gift_icons(gift_id,url,name,coins,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(gift_id) DO UPDATE SET url=excluded.url, name=excluded.name, coins=excluded.coins, updated=excluded.updated`).run(String(giftId), url, name ?? '', coins ?? 0, at);
  }
  /** 画像のファイル名に含まれる32桁の英数字で、記録済みのギフトを探す */
  giftIdsByImageHash(hash) {
    if (!/^[0-9a-f]{32}$/.test(hash)) return [];
    return this.sql("SELECT gift_id FROM gift_icons WHERE instr(url, ?) > 0").all(hash).map(r => String(r.gift_id));
  }
  giftNameById(id) { return this.sql('SELECT name FROM gift_icons WHERE gift_id=?').get(String(id))?.name ?? this.sql("SELECT gift_name AS name FROM events WHERE type='gift' AND gift_id=? ORDER BY at DESC LIMIT 1").get(String(id))?.name ?? null; }
  giftIconByName(name) { return this.sql('SELECT * FROM gift_icons WHERE lower(name)=lower(?) ORDER BY updated DESC LIMIT 1').get(String(name ?? '')) ?? null; }
  /** 瓶の演出に入れるギフト（数える対象のみ。since 以降。新しい順に limit 件を古い順で返す） */
  jarItems(sessionId, { since = 0, limit = 1000 } = {}) {
    return this.sql(`SELECT * FROM (SELECT e.at, e.gift_id AS giftId, e.gift_name AS giftName, ld_label(e.gift_id, e.gift_name) AS giftLabel, e.unit_coins AS unitCoins, e.count, COALESCE(i.url, g.icon) AS icon,
        e.user_id AS userId, e.nickname, l.handle
        FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN gift_icons i ON i.gift_id=e.gift_id LEFT JOIN gift_catalog g ON g.gift_id=e.gift_id LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id
        WHERE e.session=? AND ${GIFT} AND ${COUNTED} AND e.at>=? ORDER BY e.at DESC, e.id DESC LIMIT ?) ORDER BY at`).all(sessionId, since, limit);
  }
  latestSession(account, mode = 'live') {
    return this.sql('SELECT * FROM sessions WHERE account=? AND mode=? ORDER BY started DESC LIMIT 1').get(account, mode) ?? null;
  }

  /** これまでに届いたギフトの一覧（トリガー・目標の指定用） */
  knownGifts() {
    return this.sql(`SELECT gift_id AS id, MAX(gift_name) AS name, MAX(unit_coins) AS coins, SUM(count) AS count, MAX(at) AS last
      FROM events WHERE type='gift' AND gift_id IS NOT NULL GROUP BY gift_id ORDER BY last DESC LIMIT 300`).all()
      .map(g => ({ ...g, label: this.giftLabels.get(String(g.id)) ?? null, excluded: this.isExcludedGift(g.name, g.id), icon: this.sql('SELECT url FROM gift_icons WHERE gift_id=?').get(String(g.id))?.url ?? null }));
  }

  /** この配信ですでに反応した人のID（再接続しても歓迎を繰り返さないため） */
  sessionUserIds(id, { activeOnly = false } = {}) {
    return this.sql(`SELECT DISTINCT user_id AS u FROM events WHERE session=? AND user_id<>''${activeOnly ? " AND type<>'member'" : ''}`).all(id).map(r => r.u);
  }

  /** 配信に来た人の一覧（1人1行。集計対象のみ。isNew はこの配信アカウントの他の配信に来たことが無い人） */
  sessionListeners(id) {
    const session = this.session(id);
    if (!session) return null;
    const rows = this.sql(`SELECT e.user_id AS userId, MAX(e.nickname) AS nickname, MAX(l.handle) AS handle, MAX(l.avatar) AS avatar, MAX(l.note) AS note, MAX(l.member_level) AS memberLevel, MAX(l.gifter_level) AS gifterLevel,
        COALESCE(SUM(CASE WHEN ${GIFT} THEN e.coins END),0) AS coins, COALESCE(SUM(CASE WHEN ${GIFT} THEN e.count END),0) AS gifts,
        COALESCE(SUM(CASE WHEN e.type='like' THEN e.count END),0) AS likes, COALESCE(SUM(e.type='chat'),0) AS comments,
        COALESCE(SUM(e.type='follow'),0) AS follows, COALESCE(SUM(e.type='share'),0) AS shares, MIN(e.at) AS firstAt, MAX(e.at) AS lastAt
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id
      WHERE e.session=? AND e.user_id<>'' AND ${COUNTED} GROUP BY e.user_id`).all(id);
    if (session.mode === 'live') {
      const seen = this.sql(`SELECT 1 FROM events x JOIN sessions sx ON sx.id=x.session WHERE x.user_id=? AND x.session<>? AND sx.mode='live' AND sx.account=? AND x.test=0 AND sx.started<? LIMIT 1`);
      for (const r of rows) r.isNew = seen.get(r.userId, id, session.account, session.started) ? 0 : 1;
    }
    return { session, listeners: rows };
  }

  /** 配信内のランキング（集計対象のみ） */
  sessionRanking(id) {
    return this.sql(`SELECT e.user_id AS userId, MAX(e.nickname) AS nickname,
        COALESCE(SUM(CASE WHEN ${GIFT} THEN e.coins END),0) AS coins, COALESCE(SUM(CASE WHEN e.type='like' THEN e.count END),0) AS likes,
        COALESCE(SUM(CASE WHEN ${GIFT} THEN e.count END),0) AS gifts, MAX(l.avatar) AS avatar, MAX(l.handle) AS handle
      FROM events e JOIN sessions s ON s.id=e.session LEFT JOIN listeners l ON l.account=s.account AND l.user_id=e.user_id WHERE e.session=? AND e.user_id<>'' AND e.type IN ('gift','like') AND ${COUNTED}
      GROUP BY e.user_id`).all(id);
  }

  setListenerNote(account, userId, note) {
    this.sql('UPDATE listeners SET note=? WHERE account=? AND user_id=?').run(String(note ?? '').slice(0, 1000), account, userId);
  }

  deleteSession(id) {
    this.db.exec('BEGIN');
    try {
      this.sql('DELETE FROM events WHERE session=?').run(id);
      this.sql('DELETE FROM emote_log WHERE session=?').run(id);
      this.sql('DELETE FROM sessions WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** 1件も記録がないセッション（接続失敗など）を消す */
  deleteSessionIfEmpty(id) {
    this.sql('DELETE FROM sessions WHERE id=? AND NOT EXISTS (SELECT 1 FROM events WHERE session=?)').run(id, id);
  }

  deleteListener(account, userId) {
    this.db.exec('BEGIN');
    try {
      this.sql(`DELETE FROM events WHERE user_id=? AND session IN (SELECT id FROM sessions WHERE account=?)`).run(userId, account);
      this.sql('DELETE FROM listeners WHERE account=? AND user_id=?').run(account, userId);
      this.sql('DELETE FROM level_log WHERE account=? AND user_id=?').run(account, userId);
      this.sql('DELETE FROM profile_changes WHERE account=? AND user_id=?').run(account, userId);
      this.sql('DELETE FROM emote_log WHERE account=? AND user_id=?').run(account, userId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  backup() {
    const dir = join(this.dir, 'backups');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `livedeck-${stamp}.sqlite`);
    if (existsSync(file)) rmSync(file);
    this.sql('VACUUM INTO ?').run(file);
    return file;
  }
}

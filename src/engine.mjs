// 接続・記録・集計・目標・トリガーをまとめる中心部分。
import { EventEmitter } from 'node:events';
import { normalize, isBlankName } from './normalize.mjs';
const nm = (name, handle) => (isBlankName(name) ? (handle ? '@' + handle : '（名前なし）') : name);
import { TikTokConnection, messageFor } from './connector.mjs';
import { sanitizeGoal, progress, advance, metricValue, sessionMetric } from './goals.mjs';
import { sanitizeTrigger, timesToFire, ActionRunner } from './triggers.mjs';

const CHANGE_NAMES = { handle: 'ID', nickname: '名前', avatar: 'アイコン', bio: 'プロフィール' };

export const DEFAULT_SETTINGS = {
  account: '', signApiKey: '', saveComments: true, autoReconnect: true,
  obs: { url: 'ws://127.0.0.1:4455', password: '', autoConnect: false },
  welcome: { regularVisits: 5, returningDays: 14 },
  excludedGifts: '',
  // ギフトの日本語の表示名（ギフトID → 名前）。TikTokからは英語名で届くため、本人が登録する
  giftNamesJa: { 7934: 'ハートミー', 13651: '人気アップ' },
  // TikTok公式のライブ画面（日本語表示）から日本語名を集める（アプリ版のみ）。giftNamesAuto は集めて入れた分
  collectGiftNames: false,
  giftNamesAuto: {},
};
// 「最近の反応」：いいねは十数回ずつ届くので、同じ人の5分以内のいいねは1行にまとめて回数を足す。
// いいねの行は多くても20行までにして、ギフト・コメントなどが押し出されないようにする
export const LIKE_MERGE_MS = 5 * 60 * 1000;
export function pushRecent(list, view, { max = 100, maxLikes = 20 } = {}) {
  let item = view;
  if (view.type === 'like' && view.userId) {
    const i = list.findIndex(v => v.type === 'like' && v.userId === view.userId && (view.at ?? 0) - (v.at ?? 0) <= LIKE_MERGE_MS);
    if (i >= 0) { item = { ...view, count: (list[i].count ?? 0) + (view.count ?? 0) }; list.splice(i, 1); }
  }
  list.unshift(item);
  let likes = 0;
  for (let k = 0; k < list.length; k++) if (list[k].type === 'like' && ++likes > maxLikes) list.splice(k--, 1);
  if (list.length > max) list.length = max;
  return item;
}

export function sanitizeGiftNames(v) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, name] of Object.entries(v).slice(0, 1000)) {
    const id = String(k).trim(), n = String(name ?? '').trim().slice(0, 40);
    if (/^[\w.-]{1,40}$/.test(id) && n) out[id] = n;
  }
  return out;
}
const RECONNECT_DELAYS = [5, 15, 30, 60, 120];
export const VISITOR_NAMES = { new: '初見', returning: '久しぶり', regular: '常連', normal: '' };
const clampInt = (v, min, max, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };

const profileKey = (account, kind) => `profile:${account}:${kind}`;
const ACCOUNT_RE = /^[\w.]{2,40}$/;

const emptyCounters = () => ({ coins: 0, gifts: 0, likes: 0, follows: 0, shares: 0, comments: 0, joins: 0, gifters: 0, users: 0, newcomers: 0, viewers: 0, roomLikes: 0, giftCounts: {} });

export class Engine extends EventEmitter {
  constructor({ store, obs, connectionFactory = opts => new TikTokConnection(opts) }) {
    super();
    this.store = store; this.obs = obs; this.connectionFactory = connectionFactory;
    const saved = store.get('settings', {}) ?? {};
    this.settings = { ...DEFAULT_SETTINGS, ...saved, obs: { ...DEFAULT_SETTINGS.obs, ...saved.obs }, welcome: { ...DEFAULT_SETTINGS.welcome, ...saved.welcome }, giftNamesJa: sanitizeGiftNames(saved.giftNamesJa ?? DEFAULT_SETTINGS.giftNamesJa), giftNamesAuto: sanitizeGiftNames(saved.giftNamesAuto) };
    this.seen = new Set(); this.active = new Set(); this.visitorCache = new Map(); this.ranking = new Map(); this.rankTimer = null;
    store.setExcludedGifts(this.settings.excludedGifts);
    store.setGiftLabels(this.settings.giftNamesJa);
    // 目標・トリガーはアカウントごとに保存する（profile:<ID>:goals など）。
    // 以前の版の共通の目標・トリガーは、そのとき選ばれていたアカウントのものとして引き継ぐ。
    const legacyGoals = store.get('goals'), legacyTriggers = store.get('triggers');
    if (legacyGoals || legacyTriggers) {
      const acc = this.settings.account;
      if (legacyGoals && !store.get(profileKey(acc, 'goals'))) store.set(profileKey(acc, 'goals'), legacyGoals);
      if (legacyTriggers && !store.get(profileKey(acc, 'triggers'))) store.set(profileKey(acc, 'triggers'), legacyTriggers);
      store.del('goals'); store.del('triggers');
    }
    this.profile = this.settings.account;
    this.goals = (store.get(profileKey(this.profile, 'goals'), []) ?? []).map(sanitizeGoal);
    this.triggers = (store.get(profileKey(this.profile, 'triggers'), []) ?? []).map(sanitizeTrigger);
    this.conn = null;
    this.status = { state: 'idle', user: '', message: '', since: null, roomTitle: '' };
    this.session = null; this.counters = emptyCounters(); this.gifterSet = new Set(); this.userSet = new Set();
    this.streaks = new Map(); this.recent = []; this.goalState = {}; this.goalTotals = new Map(); this.goalPast = new Map(); this.reconnectAttempt = 0; this.reconnectTimer = null;
    this.logs = [];
    this.overlayClientCount = () => 0;
    this.runner = new ActionRunner({ obs, broadcast: m => this.broadcast(m), log: (l, m) => this.log(l, m), overlayClients: () => this.overlayClientCount() });
  }

  broadcast(msg) { this.emit('broadcast', msg); }
  log(level, message) {
    const entry = { at: Date.now(), level, message };
    this.logs.unshift(entry); this.logs.length = Math.min(this.logs.length, 100);
    this.broadcast({ kind: 'log', ...entry });
  }

  // ---------- 設定・目標・トリガー ----------
  saveSettings(patch = {}) {
    const s = this.settings;
    if (typeof patch.account === 'string') {
      const next = patch.account.trim().replace(/^@/, '').slice(0, 40);
      if (next !== s.account) {
        if (next && !ACCOUNT_RE.test(next)) throw Object.assign(new Error('TikTokのユーザー名（@の後ろ）を入れてください'), { status: 400 });
        if (this.isBusy()) throw Object.assign(new Error('配信に接続している間はアカウントを切り替えられません'), { status: 409 });
        s.account = next;
      }
    }
    if (typeof patch.signApiKey === 'string') s.signApiKey = patch.signApiKey.trim().slice(0, 200);
    if (typeof patch.saveComments === 'boolean') s.saveComments = patch.saveComments;
    if (typeof patch.autoReconnect === 'boolean') s.autoReconnect = patch.autoReconnect;
    if (patch.obs && typeof patch.obs === 'object') {
      if (typeof patch.obs.url === 'string') s.obs.url = /^wss?:\/\/[^\s]{1,200}$/.test(patch.obs.url.trim()) ? patch.obs.url.trim() : s.obs.url;
      if (typeof patch.obs.password === 'string') s.obs.password = patch.obs.password.slice(0, 200);
      if (typeof patch.obs.autoConnect === 'boolean') s.obs.autoConnect = patch.obs.autoConnect;
    }
    if (typeof patch.excludedGifts === 'string') {
      const next = patch.excludedGifts.split(/[,、]/).map(x => x.trim()).filter(Boolean).join(', ').slice(0, 500);
      if (next !== s.excludedGifts) {
        s.excludedGifts = next;
        this.store.setExcludedGifts(next);
        if (this.session) this.#resetCounters({ keepRecent: true }); // 今の配信の集計も記録から数え直す
      }
    }
    if (typeof patch.collectGiftNames === 'boolean' && patch.collectGiftNames !== s.collectGiftNames) {
      s.collectGiftNames = patch.collectGiftNames;
      queueMicrotask(() => this.broadcast({ kind: 'giftNameCollect', on: s.collectGiftNames }));
    }
    if (patch.giftNamesJa && typeof patch.giftNamesJa === 'object') {
      s.giftNamesJa = sanitizeGiftNames(patch.giftNamesJa);
      // 手で書き換えた名前は「集めた名前」ではなくなる
      for (const [id, n] of Object.entries(s.giftNamesAuto)) if (s.giftNamesJa[id] !== n) delete s.giftNamesAuto[id];
      this.store.setGiftLabels(s.giftNamesJa);
      // 日本語名でも「集計から外すギフト」や目標の指定に当てはまるので、今の配信を数え直す
      if (this.session) this.#resetCounters({ keepRecent: true }); else this.broadcast({ kind: 'jarReload' });
    }
    if (patch.welcome && typeof patch.welcome === 'object') {
      if (patch.welcome.regularVisits != null) s.welcome.regularVisits = clampInt(patch.welcome.regularVisits, 2, 1000, s.welcome.regularVisits);
      if (patch.welcome.returningDays != null) s.welcome.returningDays = clampInt(patch.welcome.returningDays, 1, 3650, s.welcome.returningDays);
    }
    this.store.set('settings', s);
    if (s.account !== this.profile) this.#switchProfile(s.account);
    return this.publicSettings();
  }
  publicSettings() { const { signApiKey, obs, ...rest } = this.settings; return { ...rest, hasSignApiKey: !!signApiKey, obs: { url: obs.url, autoConnect: obs.autoConnect, hasPassword: !!obs.password } }; }

  isBusy() { return !!this.conn || ['connecting', 'live', 'reconnecting'].includes(this.status.state); }

  // ---------- アカウントごとの目標・トリガー ----------
  #switchProfile(account) {
    if (this.session?.mode === 'test') this.endTestSession(); // テストの記録は前のアカウントの設定で終える
    // IDを入れる前に作った目標・トリガーは、初めて選んだアカウントへそのまま引き継ぐ
    const fresh = !this.store.get(profileKey(account, 'goals')) && !this.store.get(profileKey(account, 'triggers'));
    if (this.profile === '' && account && fresh && (this.goals.length || this.triggers.length)) {
      this.store.set(profileKey(account, 'goals'), this.goals);
      this.store.set(profileKey(account, 'triggers'), this.triggers);
      this.store.del(profileKey('', 'goals')); this.store.del(profileKey('', 'triggers'));
    }
    this.profile = account;
    this.goals = (this.store.get(profileKey(account, 'goals'), []) ?? []).map(sanitizeGoal);
    this.triggers = (this.store.get(profileKey(account, 'triggers'), []) ?? []).map(sanitizeTrigger);
    this.goalTotals.clear(); this.goalPast.clear();
    this.runner.clear?.();
    this.broadcast({ kind: 'jarReload' });
    this.broadcast({ kind: 'profile', account, settings: this.publicSettings(), goals: this.goalViews(), triggers: this.triggers });
    this.#emitGoals();
  }
  /** 目標・トリガーを保存しているアカウントと、配信の記録があるアカウントの一覧 */
  listProfiles() {
    const names = new Set([this.profile]);
    for (const k of this.store.kvKeys('profile:')) names.add(k.slice(8, k.lastIndexOf(':')));
    for (const a of this.store.accounts()) names.add(a.account);
    return [...names].map(account => ({
      account, current: account === this.profile,
      goals: account === this.profile ? this.goals.length : (this.store.get(profileKey(account, 'goals'), []) ?? []).length,
      triggers: account === this.profile ? this.triggers.length : (this.store.get(profileKey(account, 'triggers'), []) ?? []).length,
    })).sort((a, b) => b.current - a.current || a.account.localeCompare(b.account));
  }
  /** 別のアカウントの目標・トリガーを今のアカウントに写す（同じものは上書き、ほかは追加） */
  copyProfile(from, { goals = true, triggers = true } = {}) {
    if (from === this.profile) throw Object.assign(new Error('同じアカウントです'), { status: 400 });
    const merge = (cur, inc) => { const out = [...cur]; for (const x of inc) { const i = out.findIndex(y => y.id === x?.id); if (i >= 0) out[i] = x; else out.push(x); } return out; };
    if (goals) this.setGoals(merge(this.goals, this.store.get(profileKey(from, 'goals'), []) ?? []));
    if (triggers) this.setTriggers(merge(this.triggers, this.store.get(profileKey(from, 'triggers'), []) ?? []));
    return { goals: this.goals.length, triggers: this.triggers.length };
  }

  setGoals(list) {
    const before = new Map(this.goals.map(g => [g.id, g]));
    this.goals = (Array.isArray(list) ? list : []).slice(0, 50).map(sanitizeGoal);
    this.store.set(profileKey(this.profile, 'goals'), this.goals);
    // 配信をまたぐ目標：新しく作ったとき・数えるものを変えたときは、いまから数え始める。やめた目標の記録は消す
    for (const g of this.goals) {
      const old = before.get(g.id);
      if (g.scope === 'total' && (!old || old.scope !== 'total' || old.metric !== g.metric || old.gift !== g.gift)) this.#resetTotal(g);
    }
    for (const [id, old] of before) if (old.scope === 'total' && !this.goals.some(g => g.id === id && g.scope === 'total')) { this.store.del(this.#totalKey(id)); this.goalTotals.delete(id); }
    this.goalPast.clear();
    this.#emitGoals();
    return this.goals;
  }
  setTriggers(list) {
    this.triggers = (Array.isArray(list) ? list : []).slice(0, 200).map(sanitizeTrigger);
    this.store.set(profileKey(this.profile, 'triggers'), this.triggers);
    return this.triggers;
  }

  // ---------- 目標 ----------
  #goalKey() { return this.session ? 'goalState:' + this.session.id : null; }
  #loadGoalState() { const k = this.#goalKey(); this.goalState = k ? this.store.get(k, {}) ?? {} : {}; }
  #saveGoalState() { const k = this.#goalKey(); if (k) this.store.set(k, this.goalState); }
  goalViews() {
    return this.goals.map(g => ({ ...g, progress: g.scope === 'total' ? progress(g, this.counters, this.#totalState(g), this.#totalRaw(g)) : progress(g, this.counters, this.goalState[g.id] ?? {}) }));
  }
  // ---------- 配信をまたぐ目標（リセットするまで数え続ける） ----------
  // 状態 { since: 数え始めた時刻, offSid: そのとき記録中だった配信, off: その配信のそれまでの数, adjust, level, done } を目標ごとに保存する。
  // 数 = since より後に始まった配信の合計 ＋（offSid の配信の数 − off）＋ いま記録中の配信の数
  #totalKey(id) { return `goalTotal:${this.profile}:${id}`; }
  #totalState(g) {
    let st = this.goalTotals.get(g.id);
    if (!st) { st = this.store.get(this.#totalKey(g.id), null); if (!st) return this.#resetTotal(g); this.goalTotals.set(g.id, st); }
    return st;
  }
  #resetTotal(g) {
    const st = { since: Date.now(), offSid: this.session?.id ?? null, off: this.session ? metricValue(g, this.counters) : 0, adjust: 0, level: 0, done: false };
    this.goalTotals.set(g.id, st); this.goalPast.clear();
    this.store.set(this.#totalKey(g.id), st);
    return st;
  }
  #saveTotal(g) { const st = this.goalTotals.get(g.id); if (st) this.store.set(this.#totalKey(g.id), st); }
  // いま記録中の配信を除いた、これまでの配信の分（配信が切り替わったときなどに数え直す）
  #pastTotal(g, st) {
    const key = g.id + '|' + (this.session?.id ?? '');
    if (this.goalPast.has(key)) return this.goalPast.get(key);
    let sum = 0;
    const max = g.metric === 'viewers';
    for (const s of this.store.listSessions({ mode: 'live', account: this.profile || undefined, limit: 100000 })) {
      if (s.id === this.session?.id) continue;
      const counted = s.started >= st.since, partial = s.id === st.offSid;
      if (!counted && !partial) continue;
      const v = sessionMetric(g, { totals: s, newcomers: g.metric === 'newcomers' ? this.store.sessionNewcomers(s.id) : 0, gifts: g.metric === 'gift' ? this.store.sessionDetail(s.id)?.giftBreakdown ?? [] : [], peakViewers: s.peak_viewers ?? 0 });
      const add = partial && !counted ? Math.max(0, v - (st.off ?? 0)) : v;
      sum = max ? Math.max(sum, add) : sum + add;
    }
    this.goalPast.set(key, sum);
    return sum;
  }
  #totalRaw(g) {
    const st = this.#totalState(g), past = this.#pastTotal(g, st);
    if (!this.session) return past;
    const cur = Math.max(0, metricValue(g, this.counters) - (st.offSid === this.session.id ? st.off ?? 0 : 0));
    return g.metric === 'viewers' ? Math.max(past, cur) : past + cur;
  }
  #emitGoals() { this.broadcast({ kind: 'goals', goals: this.goalViews() }); }
  adjustGoal(id, { delta, reset } = {}) {
    const g = this.goals.find(x => x.id === id);
    if (!g) return null;
    if (g.scope === 'total') {
      const st = reset ? this.#resetTotal(g) : this.#totalState(g);
      if (Number.isFinite(delta)) st.adjust = (st.adjust ?? 0) + Math.trunc(delta);
      this.#checkGoals({});
      this.#saveTotal(g); this.#emitGoals();
      return progress(g, this.counters, st, this.#totalRaw(g));
    }
    const st = (this.goalState[id] ??= {});
    if (reset) { const p = progress(g, this.counters, { ...st, adjust: 0, offset: 0 }); st.offset = p.current; st.adjust = 0; st.level = 0; st.done = false; }
    if (Number.isFinite(delta)) st.adjust = (st.adjust ?? 0) + Math.trunc(delta);
    this.#checkGoals({});
    this.#saveGoalState(); this.#emitGoals();
    return progress(g, this.counters, st);
  }
  #checkGoals(vars) {
    for (const g of this.goals) {
      // テストの記録中は、配信をまたぐ目標の達成を保存しない（テストを終えると、その分は数に入らないため）
      const total = g.scope === 'total', st = total ? (this.session?.mode === 'test' ? { ...this.#totalState(g) } : this.#totalState(g)) : (this.goalState[g.id] ??= {});
      const was = total ? `${st.level}|${st.done}` : '';
      const hits = advance(g, this.counters, st, total ? this.#totalRaw(g) : undefined);
      if (total && was !== `${st.level}|${st.done}`) this.#saveTotal(g);
      for (const target of hits) {
        this.log('info', `🎉 目標「${g.title}」${target.toLocaleString()} を達成しました`);
        this.broadcast({ kind: 'goalReached', goalId: g.id, title: g.title, target });
        this.#evaluateTriggers({ type: 'goal', goalId: g.id }, { ...vars, goal: g.title, target });
      }
    }
  }

  // ---------- 接続 ----------
  publicStatus() { return { ...this.status, session: this.session, queue: this.runner.queue.length }; }
  #setStatus(patch) { Object.assign(this.status, patch); this.broadcast({ kind: 'status', status: this.publicStatus() }); }

  connect(user = this.settings.account) {
    user = String(user ?? '').trim().replace(/^@/, '');
    if (!ACCOUNT_RE.test(user)) throw Object.assign(new Error('TikTokのユーザー名（@の後ろ）を入れてください'), { status: 400 });
    if (this.isBusy()) throw Object.assign(new Error('すでに接続中です'), { status: 409 });
    if (this.settings.account !== user) this.saveSettings({ account: user });
    this.reconnectAttempt = 0;
    this.#startSessionFor(user);
    this.#open(user);
  }

  #startSessionFor(user) {
    if (this.session && (this.session.mode !== 'live' || this.session.account !== user)) this.#endSession();
    if (!this.session) {
      this.session = this.store.startSession({ mode: 'live', account: user });
      this.#resetCounters();
    }
  }

  #open(user) {
    this.#setStatus({ state: this.reconnectAttempt ? 'reconnecting' : 'connecting', user, message: this.reconnectAttempt ? `再接続中…（${this.reconnectAttempt}回目）` : '接続しています…' });
    const conn = this.connectionFactory({ user, signApiKey: this.settings.signApiKey });
    this.conn = conn;
    conn.on('connected', info => {
      if (this.conn !== conn) return;
      this.reconnectAttempt = 0;
      this.#setStatus({ state: 'live', message: '接続中', since: Date.now(), roomTitle: info?.title ?? '' });
      this.log('info', `@${user} の配信に接続しました`);
    });
    conn.on('event', (type, payload) => { if (this.conn === conn) this.ingest(type, payload); });
    conn.on('warning', code => { if (this.conn === conn) this.log('warn', messageFor(code)); });
    conn.on('failed', code => {
      if (this.conn !== conn) return;
      this.conn = null;
      if (this.reconnectAttempt && code !== 'USER_OFFLINE') return this.#scheduleReconnect(user);
      this.#endSession();
      this.#setStatus({ state: 'error', message: messageFor(code), since: null });
      this.log('error', messageFor(code));
    });
    conn.on('closed', reason => {
      if (this.conn !== conn) return;
      this.conn = null;
      if (reason === 'ended') {
        this.#endSession();
        this.#setStatus({ state: 'idle', message: '配信が終了しました。記録を保存しました。', since: null });
        this.log('info', '配信終了を受信しました');
      } else if (reason === 'disconnected' && this.settings.autoReconnect) {
        this.log('warn', '接続が切れました。自動で再接続します');
        this.#scheduleReconnect(user);
      } else if (reason !== 'user') {
        this.#endSession();
        this.#setStatus({ state: 'idle', message: '接続が切れました。', since: null });
      }
    });
  }

  #scheduleReconnect(user) {
    if (this.reconnectAttempt >= RECONNECT_DELAYS.length) {
      this.#endSession();
      this.#setStatus({ state: 'error', message: '再接続できませんでした。配信中か確認して、もう一度接続してください。', since: null });
      return;
    }
    const delay = RECONNECT_DELAYS[this.reconnectAttempt++];
    this.#setStatus({ state: 'reconnecting', message: `${delay}秒後に再接続します…` });
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { if (this.status.state === 'reconnecting') this.#open(user); }, delay * 1000);
  }

  disconnect() {
    clearTimeout(this.reconnectTimer);
    const conn = this.conn; this.conn = null;
    conn?.close();
    if (this.session?.mode === 'live') this.#endSession();
    this.#setStatus({ state: 'idle', message: '切断しました。記録を保存しました。', since: null });
  }

  #endSession() {
    if (!this.session) return;
    this.store.endSession(this.session.id);
    this.store.deleteSessionIfEmpty(this.session.id);
    this.session = null; this.streaks.clear();
    this.#resetCounters();
  }

  endTestSession() { if (this.session?.mode === 'test') { this.#endSession(); this.#setStatus({}); } }

  #resetCounters({ keepRecent = false } = {}) {
    const viewers = this.counters.viewers, roomLikes = this.counters.roomLikes;
    this.counters = emptyCounters(); this.gifterSet.clear(); this.userSet.clear(); if (!keepRecent) this.recent = [];
    this.seen.clear(); this.active.clear(); this.visitorCache.clear(); this.ranking.clear();
    if (this.session) {
      const id = this.session.id;
      if (keepRecent) Object.assign(this.counters, { viewers, roomLikes });
      const t = this.store.sessionTotals(id);
      Object.assign(this.counters, { coins: t.coins, gifts: t.gifts, likes: t.likes, follows: t.follows, shares: t.shares, comments: t.comments, joins: t.joins, gifters: t.gifters, users: t.users,
        newcomers: this.store.sessionNewcomers(id) });
      for (const g of this.store.sessionDetail(id).giftBreakdown) if (!g.excluded) this.counters.giftCounts[g.giftId] = { id: g.giftId, name: g.giftName, label: g.giftLabel, count: g.count };
      for (const r of this.store.sessionRanking(id)) { this.ranking.set(r.userId, r); if (r.gifts > 0) this.gifterSet.add(r.userId); }
      for (const u of this.store.sessionUserIds(id)) this.seen.add(u);
      for (const u of this.store.sessionUserIds(id, { activeOnly: true })) this.active.add(u);
    }
    this.#loadGoalState(); this.goalPast.clear();
    this.broadcast({ kind: 'counters', counters: this.counters, recent: this.recent });
    this.broadcast({ kind: 'ranking', ranking: this.rankingView() });
    this.broadcast({ kind: 'jarReload' }); // 瓶の演出は記録から作り直す
    this.#emitGoals();
  }

  // ---------- ギフトの瓶 ----------
  /** 瓶に表示する配信：配信中（テストを含む）ならその配信、なければ今のアカウントの最後の配信 */
  jarSession() { return this.session ?? this.store.latestSession(this.settings.account); }
  jarState() {
    const s = this.jarSession();
    if (!s) return { sessionId: null, items: [] };
    const since = this.store.get('jarClear:' + s.id, 0) ?? 0;
    return { sessionId: s.id, mode: s.mode, items: this.store.jarItems(s.id, { since }) };
  }
  clearJar() {
    const s = this.jarSession();
    if (s) this.store.set('jarClear:' + s.id, Date.now());
    this.broadcast({ kind: 'jarReload' });
  }

  // ---------- ランキング ----------
  rankingView(max = 20) {
    const all = [...this.ranking.values()];
    const top = key => all.filter(r => r[key] > 0).sort((a, b) => b[key] - a[key] || b.coins - a.coins).slice(0, max)
      .map(({ userId, nickname, handle, avatar, coins, likes, gifts }) => ({ userId, nickname: nm(nickname, handle), handle, avatar, coins, likes, gifts }));
    return { coins: top('coins'), likes: top('likes') };
  }
  #bumpRanking(r) {
    const x = this.ranking.get(r.userId) ?? { userId: r.userId, nickname: r.nickname, handle: r.handle, avatar: null, coins: 0, likes: 0, gifts: 0 };
    x.nickname = r.nickname || x.nickname; x.handle = r.handle || x.handle; x.avatar = r.avatar ?? x.avatar;
    if (r.type === 'gift') { x.coins += r.coins; x.gifts += r.count; } else x.likes += r.count;
    this.ranking.set(r.userId, x);
    // いいねは大量に届くので、画面への通知は1秒にまとめる
    if (!this.rankTimer) this.rankTimer = setTimeout(() => { this.rankTimer = null; this.broadcast({ kind: 'ranking', ranking: this.rankingView() }); }, 1000);
  }

  // ---------- 受信処理 ----------
  /** 生の通知を受け取る。test=true はテスト送信。 */
  // 名簿を更新する。ID・名前・アイコン・プロフィールが前と変わっていたら、最近の反応にさりげなく印を付ける
  #touchListener(s, e, r) {
    const changes = this.store.touchListener(s.account, e);
    if (!changes.length) return;
    r.changes = changes;
    this.log('info', `✏️ ${r.nickname} さんの${changes.map(c => CHANGE_NAMES[c.field]).join('・')}が変わりました`);
  }

  ingest(type, payload, { test = false, visitor: visitorOverride = null } = {}) {
    const e = normalize(type, payload);
    if (!e) return null;
    if (!this.session) {
      if (!test) return null;
      this.session = this.store.startSession({ mode: 'test', account: this.settings.account || 'test' });
      this.#resetCounters();
      this.#setStatus({});
    }
    const s = this.session, c = this.counters;
    const counted = !test || s.mode === 'test';

    if (e.type === 'roomUser') {
      if (!counted || e.viewers == null) return null;
      c.viewers = e.viewers;
      this.store.updateSessionMeta(s.id, { peakViewers: e.viewers });
      this.broadcast({ kind: 'counters', counters: c });
      this.#checkGoals({});
      this.#emitGoals();
      return null;
    }

    if (e.type === 'emote') {
      const r = { type: 'emote', at: e.at, userId: e.userId, nickname: e.nickname, handle: e.handle, avatar: e.avatar, test, emotes: e.emotes };
      if (s.mode === 'live' && !test) {
        if (!this.store.recordEmotes(s.account, s.id, e, 'emote') && e.msgId) return null;   // 同じ通知の2回目
        this.#touchListener(s, e, r);
      }
      const view = { ...r, sessionMode: s.mode };
      const feed = pushRecent(this.recent, view);
      this.broadcast({ kind: 'event', event: view, feed, counters: c });
      return view;
    }

    const r = { type: e.type, at: e.at, userId: e.userId, nickname: e.nickname, handle: e.handle, avatar: e.avatar, test, dedupe: e.msgId ? `${e.type}:${e.msgId}` : null };
    if (e.type === 'gift') {
      let count;
      if (e.streakable) {
        if (e.groupId) {
          const key = `${e.userId}|${e.giftId}|${e.groupId}`;
          const prev = this.streaks.get(key) ?? 0;
          count = Math.max(0, e.repeatCount - prev);
          this.streaks.set(key, Math.max(prev, e.repeatCount));
          if (e.repeatEnd) this.streaks.delete(key);
        } else count = e.repeatEnd ? e.repeatCount : 0; // 連打の途中経過を区別できないので終了通知だけ数える
      } else count = e.repeatCount;
      if (!count) return null;
      Object.assign(r, { giftId: e.giftId, giftName: e.giftName, giftLabel: this.store.giftLabel(e.giftId, e.giftName), unitCoins: e.coins, count, coins: e.coins * count, giftIcon: e.giftIcon });
      if (e.giftIcon) { this.store.saveGiftIcon({ giftId: e.giftId, url: e.giftIcon, name: e.giftName, coins: e.coins, at: e.at }); this.#applyPendingName(e.giftId, e.giftIcon); }
      if (e.giftFlags) r.flags = e.giftFlags;
      if (e.random) {
        r.random = 1;
        // 中身や結果の文が届いていれば、メモの初めの文にする
        const inBox = (e.randomInBox ?? []).map(id => this.store.giftLabel(id, this.store.giftNameById(id) ?? `ID ${id}`));
        r.memo = [inBox.length ? `中身: ${inBox.join('、')}` : '', e.randomText ?? ''].filter(Boolean).join(' ／ ') || null;
      }
    } else if (e.type === 'like') {
      r.count = e.count;
      if (counted && e.roomTotal) { c.roomLikes = Math.max(c.roomLikes, e.roomTotal); this.store.updateSessionMeta(s.id, { roomLikes: e.roomTotal }); }
    } else if (e.type === 'chat') {
      r.comment = e.comment;
      if (e.emotes?.length) r.emotes = e.emotes;   // コメントの中のスタンプ
    }

    const stored = { ...r, comment: e.type === 'chat' && this.settings.saveComments ? r.comment : null };
    const eventId = this.store.insertEvent(s.id, stored);
    if (!eventId) return null; // 重複
    r.id = eventId;

    // この配信で初めて反応した人の来訪区分（記録を更新する前に判定する）
    // isFirst：この配信で最初の反応（入室を含む）／isFirstActive：入室以外で最初の反応
    let visitor = null, isFirst = false, isFirstActive = false;
    const judge = () => (s.mode === 'live' && !test
      ? this.store.visitorStatus(s.account, r.userId, s.id, { now: r.at, ...this.settings.welcome })
      : { type: 'new', visits: 0, daysAway: null });
    if (r.userId) {
      if (test && VISITOR_NAMES[visitorOverride] !== undefined) {
        isFirst = true; isFirstActive = r.type !== 'member';
        visitor = { type: visitorOverride, visits: visitorOverride === 'new' ? 0 : visitorOverride === 'regular' ? this.settings.welcome.regularVisits : 3, daysAway: visitorOverride === 'returning' ? this.settings.welcome.returningDays : 2 };
      } else {
        isFirst = !this.seen.has(r.userId);
        isFirstActive = r.type !== 'member' && !this.active.has(r.userId);
        if (isFirst || isFirstActive) visitor = this.visitorCache.get(r.userId) ?? judge();
      }
      this.seen.add(r.userId);
      if (r.type !== 'member') this.active.add(r.userId);
      if (visitor) this.visitorCache.set(r.userId, visitor);
    }
    if (isFirst && counted && visitor?.type === 'new') c.newcomers++;
    const excluded = r.type === 'gift' && this.store.isExcludedGift(r.giftName, r.giftId);
    if (excluded) r.excluded = true;
    const countGift = counted && !excluded;
    if (s.mode === 'live' && !test) {
      this.#touchListener(s, e, r);
      if (r.type === 'chat' && e.emotes?.length) this.store.recordEmotes(s.account, s.id, e, 'chat');
    }
    if (r.userId && ((r.type === 'gift' && countGift) || (r.type === 'like' && counted))) this.#bumpRanking(r);

    const before = { likes: c.likes, coins: c.coins };
    if (counted) {
      if (r.type === 'gift') {
        if (countGift) { // 「集計から外すギフト」は記録だけ残して数えない
          c.coins += r.coins; c.gifts += r.count;
          const g = (c.giftCounts[r.giftId] ??= { id: r.giftId, name: r.giftName, label: r.giftLabel, count: 0 });
          g.count += r.count;
          if (!this.gifterSet.has(r.userId)) { this.gifterSet.add(r.userId); c.gifters = Math.max(c.gifters, this.gifterSet.size); }
        }
      } else if (r.type === 'like') c.likes += r.count;
      else if (r.type === 'follow') c.follows++;
      else if (r.type === 'share') c.shares++;
      else if (r.type === 'chat') c.comments++;
      else if (r.type === 'member') c.joins++;
    }

    const view = { ...r, sessionMode: s.mode, ...(isFirst && visitor && visitor.type !== 'normal' ? { visitor } : {}) };
    const feed = pushRecent(this.recent, view);
    this.broadcast({ kind: 'event', event: view, feed, counters: c });

    const vars = { nickname: r.nickname, name: r.nickname, handle: r.handle, avatar: r.avatar, gift: r.giftLabel ?? r.giftName ?? '', count: r.count ?? 1, coins: r.coins ?? 0, comment: r.comment ?? '', likes: c.likes, totalCoins: c.coins,
      visitor: VISITOR_NAMES[visitor?.type] ?? '', visits: visitor ? visitor.visits + 1 : '', daysAway: visitor?.daysAway ?? '' };
    if (counted) { this.#checkGoals(vars); this.#emitGoals(); this.#saveGoalState(); }
    if (visitor && (isFirst || isFirstActive)) this.#evaluateTriggers({ type: 'welcome', visitorType: visitor.type, isFirst, isFirstActive }, vars);
    this.#evaluateTriggers(
      { type: r.type, giftName: r.giftName, giftLabel: r.giftLabel, giftId: r.giftId, unitCoins: r.unitCoins, count: r.count, comment: r.comment },
      vars,
      counted ? { likesBefore: before.likes, likesAfter: c.likes, coinsBefore: before.coins, coinsAfter: c.coins } : {},
    );
    return view;
  }

  #evaluateTriggers(ev, vars, crossings = {}) {
    for (const t of this.triggers) {
      const n = timesToFire(t, ev, crossings);
      if (n > 0 && t.actions.length) {
        const fired = this.runner.fire(t, { ...vars, alertText: '' }, n);
        if (fired) this.broadcast({ kind: 'triggerFired', id: t.id, name: t.name, times: fired });
      }
    }
  }

  /**
   * TikTok公式画面から集めた日本語名（画像のファイル名 hash と名前）を、記録済みのギフトと突き合わせて
   * 空欄だけに入れる。まだ画像が記録されていないギフトの分は覚えておき、届いたときに入れる。
   */
  harvestGiftNames(items) {
    const s = this.settings, added = [];
    const pending = this.store.get('giftNamePending', {}) ?? {};
    for (const it of items ?? []) {
      const hash = String(it?.hash ?? ''), name = String(it?.name ?? '').trim().slice(0, 40);
      if (!/^[0-9a-f]{32}$/.test(hash) || !name) continue;
      const ids = this.store.giftIdsByImageHash(hash);
      if (!ids.length) { pending[hash] = name; continue; }
      delete pending[hash];
      for (const id of ids) if (this.#applyCollectedName(id, name)) added.push({ id, name });
    }
    const keys = Object.keys(pending);
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete pending[k];
    this.store.set('giftNamePending', pending);
    if (added.length) this.#giftNamesChanged(added);
    return added;
  }
  #applyCollectedName(id, name) {
    const s = this.settings;
    if (s.giftNamesJa[id]) return false; // 手で入れた名前・前に集めた名前は変えない
    if (name === this.store.giftNameById(id)) return false; // 届いた名前と同じ（もともと日本語のギフト）
    s.giftNamesJa[id] = name; s.giftNamesAuto[id] = name;
    return true;
  }
  #giftNamesChanged(added) {
    this.store.set('settings', this.settings);
    this.store.setGiftLabels(this.settings.giftNamesJa);
    if (this.session) this.#resetCounters({ keepRecent: true }); else this.broadcast({ kind: 'jarReload' });
    this.broadcast({ kind: 'settings', settings: this.publicSettings() });
    this.log('info', `ギフトの日本語名を公式画面から取り込みました：${added.map(a => a.name).join('、')}`);
  }
  /** 新しくギフト画像が届いたとき、先に集めておいた名前があれば入れる */
  #applyPendingName(giftId, url) {
    const hash = (String(url).split('/').pop().match(/[0-9a-f]{32}/) ?? [])[0];
    if (!hash) return;
    const pending = this.store.get('giftNamePending', {}) ?? {};
    if (!pending[hash]) return;
    const name = pending[hash]; delete pending[hash]; this.store.set('giftNamePending', pending);
    if (this.#applyCollectedName(String(giftId), name)) this.#giftNamesChanged([{ id: String(giftId), name }]);
  }

  /** ランダムギフトの印・メモを変える（ライブ画面・履歴から） */
  setRandom(id, patch) {
    const row = this.store.setEventRandom(id, patch);
    if (!row) throw Object.assign(new Error('ギフトの記録が見つかりません'), { status: 404 });
    for (const v of this.recent) if (v.id === row.id) Object.assign(v, { random: row.random, memo: row.memo });
    this.broadcast({ kind: 'random', row });
    return row;
  }
  randomState(sessionId) {
    const id = sessionId || this.session?.id || this.store.latestSession(this.settings.account)?.id;
    return { sessionId: id ?? null, live: !!this.session && this.session.id === id, rows: id ? this.store.randomGifts(id) : [] };
  }

  testTrigger(id) {
    const t = this.triggers.find(x => x.id === id);
    if (!t) return false;
    this.runner.fire(t, { nickname: 'テストさん', name: 'テストさん', handle: 'test', gift: 'バラ', count: 1, coins: 1, comment: 'テスト', likes: this.counters.likes, totalCoins: this.counters.coins, goal: 'テスト目標', visitor: '初見', visits: 1, daysAway: '' }, 1, { ignoreCooldown: true });
    return true;
  }

  close() {
    clearTimeout(this.reconnectTimer); clearTimeout(this.rankTimer);
    const conn = this.conn; this.conn = null; conn?.close();
    if (this.session) this.store.endSession(this.session.id);
    this.session = null;
  }
}

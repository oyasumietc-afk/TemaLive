// トリガー（条件）とアクション（OBS操作・オーバーレイ再生）
import { randomUUID } from 'node:crypto';
import { giftMatches, renderTemplate } from './goals.mjs';
import { safeMediaName } from './portable.mjs';

export const TRIGGER_EVENTS = {
  gift: 'ギフト', likes: 'いいね（○回ごと）', coins: 'コイン（合計○コインごと）', follow: 'フォロー', share: 'シェア',
  comment: 'コメント（キーワード）', member: '入室', welcome: '初見・常連の来訪', goal: '目標の達成',
};
export const ACTION_TYPES = {
  obs_source: 'OBS: ソース（動画・音声など）を表示して再生',
  obs_scene: 'OBS: シーンを切り替える',
  obs_media: 'OBS: メディアソースを最初から再生',
  overlay_media: 'アラート画面: 音声・動画ファイルを再生',
  overlay_text: 'アラート画面: メッセージを表示',
  wait: '待機',
};

const int = (v, min, max, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const num = (v, min, max, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const str = (v, max) => String(v ?? '').slice(0, max);
// 素材ファイルの名前は、「素材ファイル」に追加するときと同じ決まりで確かめる（追加できた名前は必ず選べるように）
const mediaFile = v => { try { return v ? safeMediaName(v) : ''; } catch { return ''; } };

export function sanitizeAction(a = {}) {
  const type = ACTION_TYPES[a.type] ? a.type : 'obs_source';
  const base = { type, waitDone: !!a.waitDone };
  if (type === 'obs_source') return { ...base, scene: str(a.scene, 200), source: str(a.source, 200), duration: num(a.duration, 0, 3600, 0), restart: a.restart !== false };
  if (type === 'obs_scene') return { ...base, scene: str(a.scene, 200), returnAfter: num(a.returnAfter, 0, 3600, 0) };
  if (type === 'obs_media') return { ...base, source: str(a.source, 200) };
  if (type === 'overlay_media') return { ...base, file: mediaFile(a.file), volume: num(a.volume, 0, 1, 1), duration: num(a.duration, 0, 600, 0) };
  if (type === 'overlay_text') return { ...base, template: str(a.template, 200) || '{nickname}さん {gift} ×{count} ありがとう！', duration: num(a.duration, 1, 60, 5) };
  return { ...base, type: 'wait', seconds: num(a.seconds, 0, 600, 1) };
}

export function sanitizeTrigger(t = {}) {
  return {
    id: /^[\w-]{1,40}$/.test(t.id ?? '') ? t.id : randomUUID(),
    name: str(t.name, 60) || '新しいトリガー',
    enabled: t.enabled !== false,
    event: TRIGGER_EVENTS[t.event] ? t.event : 'gift',
    gift: str(t.gift, 300),
    minCoins: int(t.minCoins, 0, 1e7, 0),
    perCount: !!t.perCount,
    maxRepeat: int(t.maxRepeat, 1, 100, 10),
    every: int(t.every, 1, 1e9, 100),
    keyword: str(t.keyword, 100),
    keywordMode: t.keywordMode === 'exact' ? 'exact' : 'contains',
    goalId: str(t.goalId, 40),
    welcomeOnJoin: t.welcomeOnJoin !== false,
    visitorTypes: (Array.isArray(t.visitorTypes) ? t.visitorTypes : ['new']).filter(v => ['new', 'returning', 'regular'].includes(v)),
    cooldown: num(t.cooldown, 0, 3600, 0),
    queue: t.queue !== false,
    actions: (Array.isArray(t.actions) ? t.actions : []).slice(0, 20).map(sanitizeAction),
  };
}

/**
 * イベントに対して何回発動するか（0=発動しない）。
 * ev: {type, giftName, giftId, unitCoins, count, comment, goalId}
 * crossings: いいね・コインの「○ごと」判定用 {likesBefore, likesAfter, coinsBefore, coinsAfter}
 */
export function timesToFire(t, ev, crossings = {}) {
  if (!t.enabled) return 0;
  switch (t.event) {
    case 'gift':
      if (ev.type !== 'gift' || !ev.count) return 0;
      if (!giftMatches(t.gift, ev.giftName, ev.giftId, ev.giftLabel)) return 0;
      if ((ev.unitCoins ?? 0) < t.minCoins) return 0;
      return t.perCount ? Math.min(ev.count, t.maxRepeat) : 1;
    case 'likes': case 'coins': {
      if (ev.type !== (t.event === 'likes' ? 'like' : 'gift')) return 0;
      const before = crossings[t.event + 'Before'] ?? 0, after = crossings[t.event + 'After'] ?? 0;
      const n = Math.floor(after / t.every) - Math.floor(before / t.every);
      return Math.max(0, Math.min(n, t.maxRepeat));
    }
    case 'follow': return ev.type === 'follow' ? 1 : 0;
    case 'share': return ev.type === 'share' ? 1 : 0;
    case 'member': return ev.type === 'member' ? 1 : 0;
    case 'comment': {
      if (ev.type !== 'chat' || !t.keyword) return 0;
      const c = String(ev.comment ?? '').trim().toLowerCase(), k = t.keyword.trim().toLowerCase();
      return (t.keywordMode === 'exact' ? c === k : c.includes(k)) ? 1 : 0;
    }
    // 入室でも歓迎する：その配信で最初の反応で発動／しない：入室以外（コメント・いいね・ギフトなど）の最初の反応で発動
    case 'welcome': return ev.type === 'welcome' && t.visitorTypes.includes(ev.visitorType) && (t.welcomeOnJoin ? ev.isFirst : ev.isFirstActive) ? 1 : 0;
    case 'goal': return ev.type === 'goal' && (!t.goalId || t.goalId === ev.goalId) ? 1 : 0;
    default: return 0;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** アクションの実行。キュー（順番待ち）と即時実行を扱う。 */
export class ActionRunner {
  constructor({ obs, broadcast, log, overlayClients = () => 0, maxQueue = 50 }) {
    this.obs = obs; this.broadcast = broadcast; this.log = log; this.overlayClients = overlayClients; this.maxQueue = maxQueue;
    this.queue = []; this.running = false; this.lastFired = new Map(); this.shown = new Map(); this.mediaWaiters = new Map();
    this.sceneBase = null; this.sceneToken = null;   // 「○秒後に元のシーンへ戻す」の、戻り先と、いま待っている動作
  }

  /** トリガーの発動（クールダウンを確認） */
  fire(trigger, vars, times = 1, { ignoreCooldown = false } = {}) {
    const now = Date.now();
    if (!ignoreCooldown && trigger.cooldown > 0) {
      const last = this.lastFired.get(trigger.id) ?? 0;
      if (now - last < trigger.cooldown * 1000) return 0;
    }
    if (!ignoreCooldown) this.lastFired.set(trigger.id, now);   // テスト実行は、本番の「連続発動の制限」に数えない
    const n = trigger.cooldown > 0 && !ignoreCooldown ? 1 : times;
    for (let i = 0; i < n; i++) {
      const job = { trigger, vars };
      if (trigger.queue) {
        if (this.queue.length >= this.maxQueue) { this.queue.shift(); this.log('warn', '順番待ちが多すぎるため、古いアクションを1件スキップしました'); }
        this.queue.push(job);
      } else void this.#run(job);
    }
    this.#pump();
    this.broadcast({ kind: 'queue', length: this.queue.length });
    return n;
  }

  clear() { this.queue.length = 0; this.broadcast({ kind: 'queue', length: 0 }); }

  async #pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        this.broadcast({ kind: 'queue', length: this.queue.length });
        await this.#run(job);
      }
    } finally { this.running = false; }
  }

  async #run({ trigger, vars }) {
    const running = [];
    for (const action of trigger.actions) {
      const p = this.#action(action, vars).catch(err => this.log('error', `「${trigger.name}」${ACTION_TYPES[action.type]}: ${err.message}`));
      if (action.waitDone || action.type === 'wait') await p; else running.push(p);
    }
    await Promise.all(running);
  }

  async #action(a, vars) {
    switch (a.type) {
      case 'wait': return sleep(a.seconds * 1000);
      case 'obs_media': return this.obs.restartMedia(a.source);
      case 'obs_scene': {
        // 切り替えが重なっても、いちばん初めのシーンへ、いちばん後の動作が戻す
        const token = this.sceneToken = Symbol();
        const release = () => { if (this.sceneToken === token) this.sceneToken = this.sceneBase = null; };
        try {
          if (!(a.returnAfter > 0)) { release(); return await this.obs.switchScene(a.scene); }
          const base = await (this.sceneBase ??= this.obs.currentScene());
          await this.obs.switchScene(a.scene);
          if (!base || base === a.scene) return;
          await sleep(a.returnAfter * 1000);
          if (this.sceneToken === token) { release(); await this.obs.switchScene(base); }
        } finally { release(); }
        return;
      }
      case 'obs_source': return this.#showSource(a);
      case 'overlay_text': {
        const text = renderTemplate(a.template, vars);
        this.broadcast({ kind: 'alert', mode: 'text', text, duration: a.duration, avatar: vars.avatar ?? null });
        return sleep(a.duration * 1000);
      }
      case 'overlay_media': {
        if (!a.file) throw new Error('ファイルが選ばれていません');
        if (!this.overlayClients()) { this.log('warn', 'アラート画面（OBSのブラウザソース）が開かれていないため、ファイル再生をスキップしました'); return; }
        const playId = Math.random().toString(36).slice(2);
        const done = new Promise(r => { this.mediaWaiters.set(playId, r); });
        this.broadcast({ kind: 'alert', mode: 'media', playId, url: '/media/' + encodeURIComponent(a.file), volume: a.volume, duration: a.duration, text: vars.alertText ?? '' });
        const limit = a.duration > 0 ? a.duration * 1000 : 120000;
        await Promise.race([done, sleep(limit)]);
        this.mediaWaiters.delete(playId);
        return;
      }
    }
  }

  mediaEnded(playId) { this.mediaWaiters.get(playId)?.(); }

  async #showSource(a) {
    if (!a.scene || !a.source) throw new Error('シーンとソースを選んでください');
    const key = a.scene + '\u0000' + a.source;
    await this.obs.setItemEnabled(a.scene, a.source, false).catch(() => {});
    await this.obs.setItemEnabled(a.scene, a.source, true);
    if (a.restart) await this.obs.restartMedia(a.source).catch(() => {}); // 画像などメディアでないソースは無視
    let ms = a.duration * 1000;
    if (!ms) { await sleep(300); ms = (await this.obs.mediaDurationMs(a.source)) ?? 5000; }
    const token = Symbol(key);
    this.shown.set(key, token);
    await sleep(ms);
    if (this.shown.get(key) === token) { this.shown.delete(key); await this.obs.setItemEnabled(a.scene, a.source, false); }
  }
}

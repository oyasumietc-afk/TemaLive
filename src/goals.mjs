// 目標（ゴール）の進捗計算。数値はセッションの集計値から求める。
import { randomUUID } from 'node:crypto';

export const GOAL_METRICS = {
  likes: 'いいね数', coins: 'コイン数', gifts: 'ギフト個数', follows: 'フォロー数', shares: 'シェア数',
  comments: 'コメント数', joins: '入室数', gifters: 'ギフトをくれた人数', newcomers: '初見の人数', viewers: '同時視聴者数', gift: '特定ギフトの個数',
};

const clampInt = (v, min, max, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const str = (v, max) => String(v ?? '').slice(0, max);
const color = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(String(v)) ? String(v) : d);

export function sanitizeGoal(g = {}) {
  return {
    id: /^[\w-]{1,40}$/.test(g.id ?? '') ? g.id : randomUUID(),
    title: str(g.title, 40) || '目標',
    metric: GOAL_METRICS[g.metric] ? g.metric : 'likes',
    gift: str(g.gift, 200),
    target: clampInt(g.target, 1, 1e12, 1000),
    mode: ['once', 'step'].includes(g.mode) ? g.mode : 'once',
    // session: いま記録中の配信だけで数える / total: 配信をまたいで、リセットするまで数え続ける
    scope: g.scope === 'total' ? 'total' : 'session',
    step: clampInt(g.step, 1, 1e12, clampInt(g.target, 1, 1e12, 1000)),
    style: {
      bar: color(g.style?.bar, '#ff4f8b'), bg: color(g.style?.bg, '#1d1a2b'), text: color(g.style?.text, '#ffffff'),
      template: str(g.style?.template, 80) || '{title} {current} / {target}',
      width: clampInt(g.style?.width, 200, 1920, 600),
    },
  };
}

/** "バラ, 5655" のような指定を、カンマで区切った並びにする */
export const giftKeys = spec => String(spec ?? '').split(/[,、]/).map(s => s.trim().toLowerCase()).filter(Boolean);
/** 指定の並び keys に、名前・日本語の表示名・ギフトIDのどれかがあるか。名前にカンマが入るギフト（Go, Agent Honey! など）は、続きの並びとして探す */
export function giftInKeys(keys, ...names) {
  return names.some(n => { const p = giftKeys(n); return p.length > 0 && keys.some((_, i) => p.every((x, j) => keys[i + j] === x)); });
}
/** 指定（名前・日本語の表示名・ギフトID、カンマ区切り）をギフトと照合。空ならすべて */
export function giftMatches(spec, giftName, giftId, giftLabel) {
  const keys = giftKeys(spec);
  return !keys.length || giftInKeys(keys, giftName, giftId, giftLabel);
}

export function metricValue(goal, c) {
  if (goal.metric === 'gift') {
    let sum = 0;
    for (const g of Object.values(c.giftCounts ?? {})) if (giftMatches(goal.gift, g.name, g.id, g.label)) sum += g.count;
    return sum;
  }
  return Number(c[goal.metric] ?? 0);
}

/** 状態 st = {offset, adjust, level}。raw を渡すと、集計値の代わりにそれを使う（配信をまたぐ目標） */
export function progress(goal, counters, st = {}, raw = metricValue(goal, counters)) {
  const level = st.level ?? 0;
  const current = Math.max(0, raw - (st.offset ?? 0) + (st.adjust ?? 0));
  const target = goal.mode === 'step' ? goal.target + goal.step * level : goal.target;
  return { current, target, level, reached: current >= target, pct: Math.min(100, Math.round((current / target) * 1000) / 10) };
}

/** step型の目標が到達したら次の段階へ進める。到達した段階の一覧を返す。 */
export function advance(goal, counters, st, raw) {
  const hits = [];
  if (goal.mode === 'once') {
    const p = progress(goal, counters, st, raw);
    if (p.reached && !st.done) { st.done = true; st.doneTarget = p.target; hits.push(p.target); }
    // 同時視聴は増えたり減ったりするので、一度達成したら（目標値を変えるまで）達成のままにする
    if (!p.reached && !(goal.metric === 'viewers' && st.doneTarget === p.target)) st.done = false;
    return hits;
  }
  for (let i = 0; i < 20; i++) {
    const p = progress(goal, counters, st, raw);
    if (!p.reached) break;
    hits.push(p.target);
    st.level = (st.level ?? 0) + 1;
  }
  return hits;
}

export function renderTemplate(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? vars[k] === 0 ? String(vars[k]) : m));
}

/** 1回の配信の記録（sessionの集計 totals、初見の人数 newcomers、ギフトの内訳 gifts）から、目標の数値を出す */
export function sessionMetric(goal, { totals = {}, newcomers = 0, gifts = [], peakViewers = 0 } = {}) {
  if (goal.metric === 'gift') return gifts.filter(g => !g.excluded && giftMatches(goal.gift, g.giftName, g.giftId, g.giftLabel)).reduce((a, g) => a + (g.count ?? 0), 0);
  if (goal.metric === 'newcomers') return newcomers;
  if (goal.metric === 'viewers') return peakViewers;
  return Number(totals[goal.metric] ?? 0);
}

// 受信した通知のまとまりから、部品が捨てるものを見つける（接続スレッドで使う。試験できるように分けてある）。
import { salvageGift, shapeOf } from './rawgift.mjs';

const GIFT = 'WebcastGiftMessage';
// 読めてはいるが TemaLive が数えていない、ギフトに近い通知（宝箱・スーパーファンなど）。件数だけ残す
const NEAR_GIFT = /Gift|Envelope|SubNotify|SubPin/;

/**
 * messages: [{ method, payload, decodedData?, decodeError? }]
 * @returns {{ gifts: object[], missed: {method, reason, shape, count}[] }}
 *  reason … decode=読み取り失敗 / salvaged=失敗したが数えられた / unknown=知らない種類 / unused=読めたが数えていない種類
 */
export function inspectMessages(messages) {
  const gifts = [], missed = new Map();
  const miss = (method, reason, payload) => {
    const k = method + '|' + reason, x = missed.get(k);
    if (x) x.count++; else missed.set(k, { method, reason, shape: reason === 'unused' ? '' : shapeOf(payload), count: 1 });
  };
  for (const m of messages ?? []) {
    const method = String(m?.method ?? '').slice(0, 80);
    if (!method) continue;
    if (m.decodedData) { if (method !== GIFT && NEAR_GIFT.test(method)) miss(method, 'unused', m.payload); continue; }
    if (method === GIFT) {
      const g = salvageGift(m.payload);
      if (g) gifts.push(g);
      miss(method, g ? 'salvaged' : 'decode', m.payload);
    } else miss(method, m.decodeError ? 'decode' : 'unknown', m.payload);
  }
  return { gifts, missed: [...missed.values()] };
}

/** TikTok のギフト一覧から、使う項目だけを取り出す */
export function giftListOf(list) {
  const out = [];
  for (const g of Array.isArray(list) ? list : []) {
    const id = String(g?.id ?? ''), name = String(g?.name ?? '').trim();
    if (!/^\d{1,20}$/.test(id) || id === '0' || !name) continue;
    const img = [g.image, g.icon].map(x => x?.url_list?.[0] ?? x?.urlList?.[0]).find(u => typeof u === 'string' && u.startsWith('https://'));
    const n = v => { const x = Number(v); return Number.isInteger(x) && x >= 0 && x <= 1e7 ? x : null; };
    out.push({ id, name: name.slice(0, 60), coins: n(g.diamond_count ?? g.diamondCount) ?? 0, type: n(g.type), icon: img ? img.slice(0, 1000) : null });
  }
  return out;
}

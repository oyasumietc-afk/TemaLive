// ギフト画像の小さな写し。TikTok の画像には数MBの大きなものがあり、28pxで表示するだけでも重いので、
// 一度だけ取りに行って表示に使う大きさへ縮め、データのフォルダ（gift-icons/）に置いて使い回す。
// 縮める処理（resize）はアプリ版では Electron の nativeImage を使う。無いとき（ブラウザ確認用のサーバーだけで動かすとき）は元の画像をそのまま置く。
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const SIZES = [56, 128, 256];
const MAX_BYTES = 15 * 1024 * 1024;
// TikTok の画像の置き場所だけを取りに行く（ほかの場所には取りに行かない）
export const allowedIconUrl = u => {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && /(^|\.)(tiktokcdn(-[a-z]+)?\.com|ibyteimg\.com|byteimg\.com|tiktokv\.com)$/i.test(x.hostname);
  } catch { return false; }
};

const sniff = b => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp'
  : b.subarray(0, 3).toString('latin1') === 'GIF' ? 'image/gif' : null);

export function createGiftIconCache({ dir, resize = null, fetchImpl = globalThis.fetch }) {
  mkdirSync(dir, { recursive: true });
  const pending = new Map();

  async function load(url, size) {
    const key = createHash('sha1').update(url).digest('hex').slice(0, 20) + '-' + size;
    for (const [ext, type] of [['png', 'image/png'], ['orig', null]]) {
      const f = join(dir, `${key}.${ext}`);
      if (existsSync(f)) { const body = readFileSync(f); return { type: type ?? sniff(body) ?? 'application/octet-stream', body }; }
    }
    const res = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 TemaLive' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error('ICON_HTTP_' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES || !sniff(buf)) throw new Error('ICON_BAD');
    let small = null;
    try { small = resize ? await resize(buf, size) : null; } catch { small = null; }
    if (small?.length) { writeFileSync(join(dir, `${key}.png`), small); return { type: 'image/png', body: small }; }
    writeFileSync(join(dir, `${key}.orig`), buf);   // 縮められない形式のときは元のまま（次からは取りに行かない）
    return { type: sniff(buf), body: buf };
  }

  return {
    /** @returns {Promise<{type:string, body:Buffer}>} */
    get(url, size = 56) {
      if (!allowedIconUrl(url)) return Promise.reject(new Error('ICON_URL'));
      const s = SIZES.find(x => x >= Number(size)) ?? SIZES.at(-1);
      const k = url + '|' + s;
      if (!pending.has(k)) pending.set(k, load(url, s).finally(() => pending.delete(k)));
      return pending.get(k);
    },
  };
}

/** 画像の URL を、小さな写しを返すこのアプリの URL にする（オーバーレイ・管理画面で使う） */
export const iconPath = (url, size) => `/gift-icon?s=${size}&u=${encodeURIComponent(url)}`;

// 設定（目標・トリガー・素材ファイル）の書き出しと読み込み。
// パスワードやAPIキー、配信アカウント名、記録データは書き出さない。
import { readdir, readFile, writeFile, stat, access } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';
import { giftKeys } from './goals.mjs';

export const FORMAT = 'livedeck-settings';
export const MEDIA_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.gif', '.png', '.webp', '.jpg', '.jpeg']);
export const MAX_EXPORT_MEDIA = 100 * 1024 * 1024;

export class PortableError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export function safeMediaName(name) {
  let n = basename(String(name ?? '')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  const ext = extname(n);
  if (n.length > 120) n = n.slice(0, 120 - ext.length).toWellFormed().replace(/\uFFFD$/, '') + ext;   // 長い名前は、拡張子を残して縮める
  if (!n || n.startsWith('.') || !MEDIA_EXT.has(extname(n).toLowerCase()))
    throw new PortableError('対応していないファイル形式です（mp3 / wav / ogg / m4a / mp4 / webm / gif / png / webp / jpg）');
  return n;
}

export async function exportBundle({ engine, mediaDir, includeMedia = false, appVersion = '' }) {
  const s = engine.settings;
  const bundle = {
    format: FORMAT, version: 1, appVersion, exportedAt: new Date().toISOString(),
    goals: engine.goals, triggers: engine.triggers,
    settings: { saveComments: s.saveComments, autoReconnect: s.autoReconnect, welcome: s.welcome, excludedGifts: s.excludedGifts, giftNamesJa: s.giftNamesJa, obs: { url: s.obs.url, autoConnect: s.obs.autoConnect } },
    media: [],
  };
  if (includeMedia) {
    const names = (await readdir(mediaDir)).filter(n => MEDIA_EXT.has(extname(n).toLowerCase()));
    let total = 0;
    for (const name of names) {
      total += (await stat(join(mediaDir, name))).size;
      if (total > MAX_EXPORT_MEDIA) throw new PortableError('素材ファイルの合計が100MBを超えるため、まとめて書き出せません。素材なしで書き出し、素材フォルダは別にコピーしてください。', 413);
      bundle.media.push({ name, data: (await readFile(join(mediaDir, name))).toString('base64') });
    }
  }
  return bundle;
}

export function inspectBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || bundle.format !== FORMAT) throw new PortableError('TemaLive の設定ファイルではありません');
  if (bundle.version !== 1) throw new PortableError('このバージョンでは読み込めない設定ファイルです。TemaLive を更新してください');
  return {
    goals: Array.isArray(bundle.goals) ? bundle.goals.length : 0,
    triggers: Array.isArray(bundle.triggers) ? bundle.triggers.length : 0,
    media: Array.isArray(bundle.media) ? bundle.media.map(m => m?.name).filter(Boolean) : [],
    hasSettings: !!bundle.settings,
  };
}

/**
 * mode: 'replace'（今の目標・トリガーを置き換える）| 'merge'（追加。同じIDは上書き）
 */
export async function importBundle({ engine, mediaDir, bundle, mode = 'merge', applySettings = true, overwriteMedia = false }) {
  inspectBundle(bundle);
  const merge = (current, incoming) => {
    if (mode === 'replace') return incoming;
    const out = [...current];
    for (const item of incoming) {
      const i = out.findIndex(x => x.id === item?.id);
      if (i >= 0) out[i] = item; else out.push(item);
    }
    return out;
  };
  const media = { written: [], skipped: [] };
  for (const m of Array.isArray(bundle.media) ? bundle.media : []) {
    const name = safeMediaName(m?.name);
    if (typeof m.data !== 'string' || !/^[A-Za-z0-9+/=\s]*$/.test(m.data)) throw new PortableError(`素材ファイル ${name} のデータが壊れています`);
    const file = join(mediaDir, name);
    const exists = await access(file).then(() => true, () => false);
    if (exists && !overwriteMedia) { media.skipped.push(name); continue; }
    await writeFile(file, Buffer.from(m.data, 'base64'));
    media.written.push(name);
  }
  // 目標を先に入れる（トリガーの「目標の達成」が目標IDを参照するため）
  const goals = engine.setGoals(merge(engine.goals, Array.isArray(bundle.goals) ? bundle.goals : []));
  const triggers = engine.setTriggers(merge(engine.triggers, Array.isArray(bundle.triggers) ? bundle.triggers : []));
  if (applySettings && bundle.settings && typeof bundle.settings === 'object') {
    let { saveComments, autoReconnect, welcome, excludedGifts, giftNamesJa, obs } = bundle.settings;
    if (mode !== 'replace') {   // 追加のときは、今ある日本語名・集計から外すギフトを残して足す（同じものは読み込む側で上書き）
      const cur = engine.settings;
      if (giftNamesJa && typeof giftNamesJa === 'object') giftNamesJa = { ...cur.giftNamesJa, ...giftNamesJa };
      if (typeof excludedGifts === 'string') {
        const have = giftKeys(cur.excludedGifts);
        excludedGifts = [cur.excludedGifts, ...excludedGifts.split(/[,、]/).map(x => x.trim()).filter(x => x && !have.includes(x.toLowerCase()))].filter(Boolean).join(', ');
      }
    }
    engine.saveSettings({ saveComments, autoReconnect, welcome, excludedGifts, giftNamesJa, obs: obs && typeof obs === 'object' ? { url: obs.url, autoConnect: obs.autoConnect } : undefined });
  }
  return { goals: goals.length, triggers: triggers.length, media };
}

// 高額ギフトの自動録画。
// 1つで 5,000コイン以上のギフトが届いたら前後30秒（1分）、10,000コイン以上なら前後1分（2分）を録る。
// 録画そのものは「ギフト演出の録画」の視聴画面（アプリ版だけ）が直近の映像をため続けて切り出す。
// ここは「いつ・どれだけ録るか」を決め、録れた動画を「確認待ち」として持ち、
// 配信が終わったら1本ずつ「保存する／しない」を聞くための状態を受け持つ。
import { EventEmitter } from 'node:events';
import { mkdirSync, existsSync } from 'node:fs';
import { writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// 金額の高いほうから見る。pre=ギフトの前に何秒、post=後に何秒
export const CLIP_TIERS = [
  { coins: 10000, pre: 60, post: 60 },
  { coins: 5000, pre: 30, post: 30 },
];
export const MAX_PRE = Math.max(...CLIP_TIERS.map(t => t.pre));
export const tierFor = unitCoins => CLIP_TIERS.find(t => (unitCoins ?? 0) >= t.coins) ?? null;

const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
/** ファイル名に使えない文字・見えない文字を除く */
export const safePart = s => String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001f\u007f​-‏‪-‮⁠-⁯﻿]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
export const PENDING_NAME = /^clip-[0-9a-f-]{36}\.mp4$/;

export class GiftClips extends EventEmitter {
  constructor({ engine, dir, now = () => Date.now() }) {
    super();
    this.engine = engine; this.store = engine.store; this.now = now;
    this.dir = dir;                              // 保存先（ギフト演出の録画と同じフォルダ）
    this.pendingDir = join(dir, '確認待ち');      // 保存するか決める前の動画
    const saved = this.store.get('giftClips', {}) ?? {};
    this.prefs = { auto: saved.auto === true };
    // 確認待ちの一覧（アプリを閉じても残る）。ファイルが消えていたものは除く
    this.pending = (Array.isArray(saved.pending) ? saved.pending : []).filter(p => p && PENDING_NAME.test(p.file) && existsSync(join(this.pendingDir, p.file)));
    this.available = false;   // 録画の仕組みがある（アプリ版）
    this.ready = false;       // 視聴画面を取り込んでいて、すぐ録れる
    this.open = null;         // いま録っている（後ろの時間を待っている）1本 { id, start, end, gifts }
    this.active = new Map();  // 録画が保存されるのを待っている id → { gifts, start, end }
    this.review = false;      // 確認の画面を出す
    this.wantReview = false;  // 配信が終わった。録り終えたら確認の画面を出す
    this.hadSession = !!engine.session;
    this.missed = 0;
    engine.on('broadcast', m => {
      if (m.kind === 'event' && m.event?.type === 'gift') this.onGift(m.event);
      else if (m.kind === 'status') {
        const has = !!engine.session;
        if (this.hadSession && !has) this.sessionEnded();
        this.hadSession = has;
      }
    });
  }

  #save() { this.store.set('giftClips', { auto: this.prefs.auto, pending: this.pending }); }
  #emit() { this.engine.broadcast({ kind: 'clips', clips: this.view() }); }
  view() {
    return { auto: this.prefs.auto, available: this.available, ready: this.ready, recording: this.active.size, review: this.review, missed: this.missed,
      tiers: CLIP_TIERS, pending: this.pending.map(p => ({ ...p, url: '/clips/' + p.file })) };
  }

  setPrefs({ auto }) {
    if (typeof auto === 'boolean') this.prefs.auto = auto;
    this.#save(); this.emit('prefs', this.prefs); this.#emit();
    return this.view();
  }
  /** 録画の仕組み（アプリ版の視聴画面）の状態 */
  setRecorder({ available, ready }) {
    const was = this.ready;
    if (typeof available === 'boolean') this.available = available;
    if (typeof ready === 'boolean') this.ready = ready;
    // 録っている途中で取り込みが止まった：少し待っても保存されなかった分はあきらめる
    if (was && !this.ready && this.active.size) {
      clearTimeout(this.giveUp);
      this.giveUp = setTimeout(() => { for (const id of [...this.active.keys()]) this.failed(id); }, 8000);
    }
    this.#emit();
  }

  onGift(e) {
    if (!this.prefs.auto) return;
    const tier = tierFor(e.unitCoins);
    if (!tier) return;
    const gift = { at: e.at ?? this.now(), nickname: e.nickname ?? '', giftName: e.giftLabel || e.giftName || 'ギフト', unitCoins: e.unitCoins ?? 0, count: e.count ?? 1, coins: e.coins ?? 0, test: !!e.test };
    if (!this.ready) {
      this.missed++;
      this.engine.log('warn', `🎬 ${gift.nickname} さんの ${gift.giftName}（${gift.unitCoins.toLocaleString()}コイン）を自動で録画できませんでした。「ギフト演出の録画」で視聴画面を開いておいてください`);
      this.#emit();
      return;
    }
    const t = this.now();
    // 前の1本の後ろの時間に重なるなら、1本にまとめて後ろをのばす
    if (this.open && t - tier.pre * 1000 <= this.open.end) {
      this.open.end = Math.max(this.open.end, t + tier.post * 1000);
      this.open.start = Math.min(this.open.start, t - tier.pre * 1000);
      this.open.gifts.push(gift);
    } else {
      this.open = { id: randomUUID(), start: t - tier.pre * 1000, end: t + tier.post * 1000, gifts: [gift] };
      this.active.set(this.open.id, this.open);
    }
    this.engine.log('info', `🎬 ${gift.nickname} さんの ${gift.giftName}（${gift.unitCoins.toLocaleString()}コイン）を自動で録画しています（前後${tier.pre}秒）`);
    this.emit('capture', { id: this.open.id, pre: tier.pre, post: tier.post });
    this.#emit();
  }

  /** 録画用ウィンドウが切り出した動画を受け取って、確認待ちにする */
  async saved(id, buf, seconds) {
    const c = this.active.get(id);
    this.active.delete(id);
    if (this.open?.id === id) this.open = null;
    if (!c || !buf?.length) { this.#after(); return null; }
    mkdirSync(this.pendingDir, { recursive: true });
    const file = `clip-${id}.mp4`;
    await writeFile(join(this.pendingDir, file), buf);
    this.pending.push({ id, file, at: c.gifts[0].at, seconds: Math.round(seconds ?? 0), size: buf.length, gifts: c.gifts });
    this.#save();
    this.engine.log('info', `🎬 高額ギフトの録画（${Math.round(seconds ?? 0)}秒）ができました。配信が終わったら保存するか確かめます`);
    this.#after();
    return file;
  }
  failed(id) {
    if (!this.active.delete(id)) return;
    if (this.open?.id === id) this.open = null;
    this.engine.log('warn', '🎬 高額ギフトの録画が途中で止まり、保存できませんでした（視聴画面が閉じられたなど）');
    this.#after();
  }
  #after() {
    if (this.wantReview && !this.active.size) { this.wantReview = false; if (this.pending.length) this.review = true; }
    this.#emit();
  }

  sessionEnded() { this.wantReview = true; this.#after(); }
  /** 確認の画面を開く・閉じる（「あとで決める」） */
  setReview(on) { this.review = !!on && this.pending.length > 0; this.#emit(); return this.view(); }

  #take(id) {
    const i = this.pending.findIndex(p => p.id === id);
    if (i < 0) throw Object.assign(new Error('その録画はもうありません'), { status: 404 });
    const [p] = this.pending.splice(i, 1);
    this.#save();
    if (!this.pending.length) this.review = false;
    return p;
  }
  async keep(id) {
    const p = this.#take(id);
    const g = p.gifts.reduce((a, b) => (b.unitCoins > a.unitCoins ? b : a), p.gifts[0]);
    mkdirSync(this.dir, { recursive: true });
    let name = `高額ギフト_${stamp(new Date(p.at))}_${safePart(g.nickname) || 'リスナー'}_${safePart(g.giftName) || 'ギフト'}.mp4`;
    for (let n = 2; existsSync(join(this.dir, name)); n++) name = name.replace(/(?:_\d+)?\.mp4$/, `_${n}.mp4`);
    const file = join(this.dir, name);
    await rename(join(this.pendingDir, p.file), file);
    this.engine.log('info', `🎬 録画を保存しました：${name}`);
    this.emit('kept', { name, file, at: Date.now(), seconds: p.seconds, size: p.size });
    this.#emit();
    return { name, file };
  }
  async discard(id) {
    const p = this.#take(id);
    await unlink(join(this.pendingDir, p.file)).catch(() => {});
    this.#emit();
    return true;
  }
  close() { clearTimeout(this.giveUp); }
}

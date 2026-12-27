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
export const MAX_CLIP_MS = 5 * 60 * 1000;   // まとめた1本の長さの上限（高額ギフトが続いたとき、映像をためすぎないように）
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
    this.maxPre = MAX_PRE;    // 録画の仕組みが、直近を何秒ためておけばよいか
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
    if (typeof available === 'boolean') this.available = available;
    if (typeof ready === 'boolean') this.ready = ready;
    this.#emit();
  }
  // 録り終わるはずの時刻を30秒過ぎても届かなければあきらめる（取り込みが途中で止まったときなど）。
  // 「録画中」のまま残ると、配信後の確認がいつまでも出ないため
  #deadline(c) {
    clearTimeout(c.timer);
    c.timer = setTimeout(() => this.failed(c.id), Math.max(0, c.end - this.now()) + 30000);
    c.timer.unref?.();
  }

  onGift(e) {
    if (!this.prefs.auto) return;
    const tier = tierFor(e.unitCoins);
    if (!tier) return;
    const gift = { at: e.at ?? this.now(), nickname: e.nickname ?? '', giftName: e.giftLabel || e.giftName || 'ギフト', unitCoins: e.unitCoins ?? 0, count: e.count ?? 1, coins: e.coins ?? 0, test: !!e.test };
    if (!this.ready) {
      if (!this.available) return;   // 録画の仕組みが無い（ブラウザで開いている）ときは何もしない
      this.missed++;
      this.engine.log('warn', `🎬 ${gift.nickname} さんの ${gift.giftName}（${gift.unitCoins.toLocaleString()}コイン）を自動で録画できませんでした。「ギフト演出の録画」で視聴画面を開いておいてください`);
      this.#emit();
      return;
    }
    const t = this.now();
    // 前の1本をまだ録っている間なら、1本にまとめて後ろをのばす（録り終えて切り出している最中なら、別の1本にする）
    if (this.open && t <= this.open.end && t + tier.post * 1000 - this.open.start <= MAX_CLIP_MS) {
      this.open.end = Math.max(this.open.end, t + tier.post * 1000);
      this.open.start = Math.min(this.open.start, t - tier.pre * 1000);
      this.open.gifts.push(gift);
    } else {
      this.open = { id: randomUUID(), start: t - tier.pre * 1000, end: t + tier.post * 1000, gifts: [gift] };
      this.active.set(this.open.id, this.open);
    }
    this.#deadline(this.open);
    this.engine.log('info', `🎬 ${gift.nickname} さんの ${gift.giftName}（${gift.unitCoins.toLocaleString()}コイン）を自動で録画しています（前後${tier.pre}秒）`);
    this.emit('capture', { id: this.open.id, pre: tier.pre, post: tier.post });
    this.#emit();
  }

  /** 録画用ウィンドウが切り出した動画を受け取って、確認待ちにする */
  async saved(id, buf, seconds) {
    if (!buf?.length) { this.failed(id); return null; }   // 録画用ウィンドウが「録れなかった」と知らせてきた
    const c = this.active.get(id);
    if (!c) return null;   // あきらめた後に届いた
    clearTimeout(c.timer);
    this.active.delete(id);
    if (this.open?.id === id) this.open = null;
    const file = `clip-${id}.mp4`;
    try {
      mkdirSync(this.pendingDir, { recursive: true });
      await writeFile(join(this.pendingDir, file), buf);
    } catch (err) {
      this.engine.log('error', `🎬 高額ギフトの録画を書き込めませんでした：${err.message}`);
      this.#after();
      return null;
    }
    this.pending.push({ id, file, at: c.gifts[0].at, seconds: Math.round(seconds ?? 0), size: buf.length, gifts: c.gifts });
    this.#save();
    this.engine.log('info', `🎬 高額ギフトの録画（${Math.round(seconds ?? 0)}秒）ができました。配信が終わったら保存するか確かめます`);
    this.#after();
    return file;
  }
  failed(id) {
    const c = this.active.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    this.active.delete(id);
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

  #find(id) {
    const p = this.pending.find(x => x.id === id);
    if (!p) throw Object.assign(new Error('その録画はもうありません'), { status: 404 });
    return p;
  }
  #drop(p) {
    this.pending = this.pending.filter(x => x !== p);
    this.#save();
    if (!this.pending.length) this.review = false;
  }
  async keep(id) {
    const p = this.#find(id);
    const g = p.gifts.reduce((a, b) => (b.unitCoins > a.unitCoins ? b : a), p.gifts[0]);
    mkdirSync(this.dir, { recursive: true });
    let name = `高額ギフト_${stamp(new Date(p.at))}_${safePart(g.nickname) || 'リスナー'}_${safePart(g.giftName) || 'ギフト'}.mp4`;
    for (let n = 2; existsSync(join(this.dir, name)); n++) name = name.replace(/(?:_\d+)?\.mp4$/, `_${n}.mp4`);
    const file = join(this.dir, name);
    await rename(join(this.pendingDir, p.file), file);   // 動かせなかったときは確認待ちに残す
    this.#drop(p);
    this.engine.log('info', `🎬 録画を保存しました：${name}`);
    this.emit('kept', { name, file, at: Date.now(), seconds: p.seconds, size: p.size });
    this.#emit();
    return { name, file };
  }
  async discard(id) {
    const p = this.#find(id);
    this.#drop(p);
    await unlink(join(this.pendingDir, p.file)).catch(() => {});
    this.#emit();
    return true;
  }
  close() { for (const c of this.active.values()) clearTimeout(c.timer); }
}

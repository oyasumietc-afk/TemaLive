import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';

export const CONNECT_MESSAGES = {
  USER_OFFLINE: '配信中ではないようです。配信を開始してから接続してください。',
  SignatureMissingTokensError: '署名サービスからトークンを取得できませんでした。少し待って再接続してください。',
  SignatureRateLimitError: '署名サービスの利用回数制限に達しました。時間を置くか、設定で Euler Stream のAPIキーを入れてください。',
  PremiumFeatureError: '署名サービスがこの要求を許可しませんでした（有料機能の可能性）。',
  SignAPIError: '署名サービスの応答エラーです。ネットワークを確認して再接続してください。',
  InvalidUniqueIdError: 'ユーザー名の形式が正しくありません。@から始まるTikTokのIDを入れてください。',
  TIMEOUT: '接続がタイムアウトしました。ネットワークを確認して再接続してください。',
  WORKER_EXIT: '接続処理が途中で終了しました。再接続してください。',
  GIFT_METADATA_UNAVAILABLE: 'ギフト一覧を取得できませんでした。知らないギフトは「不明なギフト」として個数だけ数え、一覧が取れたら名前とコイン数を入れます。',
  SOURCE_ERROR: '接続元で受信エラーが通知されました。一部の通知が取れていない可能性があります。',
};
export const messageFor = code => CONNECT_MESSAGES[code] ?? `接続できませんでした（${code}）。`;

/** 1回分の接続。'event' 'connected' 'failed' 'closed' 'warning' 'giftList' 'missed' を発行する。 */
export class TikTokConnection extends EventEmitter {
  constructor({ user, signApiKey = '', timeoutMs = 30000, workerUrl = new URL('./connector-worker.mjs', import.meta.url) }) {
    super();
    this.user = user;
    this.state = 'connecting';
    this.worker = new Worker(workerUrl, { workerData: { user, signApiKey } });
    this.timer = setTimeout(() => this.#fail('TIMEOUT'), timeoutMs);
    this.worker.on('message', m => this.#onMessage(m));
    this.worker.on('error', () => this.#fail('WORKER_EXIT'));
    this.worker.on('exit', () => {
      if (this.state === 'connecting') this.#fail('WORKER_EXIT');
      else if (this.state === 'connected') this.#close('disconnected');
    });
  }
  #onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'event' && this.state === 'connected') this.emit('event', m.type, m.payload);
    else if (m.kind === 'connected' && this.state === 'connecting') {
      clearTimeout(this.timer); this.state = 'connected'; this.emit('connected', m);
    } else if (m.kind === 'failed') this.#fail(m.code);
    else if (m.kind === 'warning') this.emit('warning', m.code);
    else if (m.kind === 'giftList') this.emit('giftList', m.gifts);
    else if (m.kind === 'missed') this.emit('missed', m.missed);
    else if (m.kind === 'disconnected') this.#close('disconnected');
    else if (m.kind === 'ended') this.#close('ended');
  }
  #fail(code) {
    if (this.state === 'closed' || this.state === 'failed') return;
    if (this.state === 'connected') return this.#close('disconnected');   // つながった後に受信の部品が落ちたときは、切断と同じに扱う（自動で再接続する）
    clearTimeout(this.timer); this.state = 'failed';
    this.emit('failed', code);
    this.#terminate();
  }
  #close(reason) {
    if (this.state === 'closed' || this.state === 'failed') return;
    clearTimeout(this.timer); this.state = 'closed';
    this.emit('closed', reason);
    this.#terminate();
  }
  #terminate() {
    const w = this.worker; this.worker = null;
    if (!w) return;
    try { w.postMessage({ kind: 'disconnect' }); } catch {}
    setTimeout(() => w.terminate().catch(() => {}), 1500).unref?.();
  }
  /** ギフト一覧を取り直す（知らないギフトが届いたとき。間隔は接続スレッド側で空ける） */
  refreshGifts() { try { this.worker?.postMessage({ kind: 'refreshGifts' }); } catch {} }
  close() { this.#close('user'); }
}

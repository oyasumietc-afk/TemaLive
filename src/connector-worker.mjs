// TikTok LIVE への接続は別スレッドで行う（本体の画面・記録処理を止めないため）。
// GlassPlay の probe/connector-worker.mjs を元にしている。
import { parentPort, workerData } from 'node:worker_threads';

const EVENTS = { CHAT: 'chat', MEMBER: 'member', FOLLOW: 'follow', GIFT: 'gift', LIKE: 'like', SHARE: 'share', ROOM_USER: 'roomUser', EMOTE: 'emote' };
const SIGN_ERRORS = new Set(['SignatureMissingTokensError', 'SignatureRateLimitError', 'PremiumFeatureError', 'SignAPIError']);

// BigInt などは postMessage できるが、念のため JSON 化できる形にする
const plain = v => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : Buffer.isBuffer?.(x) ? undefined : x)));

let client, connected = false;
parentPort.on('message', async msg => {
  if (msg?.kind === 'disconnect') { try { await client?.disconnect(); } catch {} process.exit(0); }
});

try {
  const lib = await import('tiktok-live-connector');
  const options = { processInitialData: false, enableExtendedGiftInfo: true, fetchRoomInfoOnConnect: true };
  if (workerData.signApiKey) options.signApiKey = workerData.signApiKey;
  client = new lib.TikTokLiveConnection(workerData.user, options);
  for (const [key, type] of Object.entries(EVENTS)) {
    const name = lib.WebcastEvent?.[key];
    if (!name) continue;
    client.on(name, payload => {
      try { parentPort.postMessage({ kind: 'event', type, payload: plain(payload) }); } catch {}
    });
  }
  // 接続前のエラーは connect() の失敗として扱うので、ここでは接続後のものだけ通知する
  client.on('error', () => { if (connected) parentPort.postMessage({ kind: 'warning', code: 'SOURCE_ERROR' }); });
  client.on('disconnected', () => parentPort.postMessage({ kind: 'disconnected' }));
  client.on(lib.WebcastEvent?.STREAM_END ?? 'streamEnd', () => parentPort.postMessage({ kind: 'ended' }));

  // ギフト一覧の取得失敗は致命的ではない（名前・価格が通知本体に入っていることが多い）
  const original = client.fetchAvailableGifts;
  if (typeof original === 'function') {
    client.fetchAvailableGifts = async function (...args) {
      try { return await original.apply(this, args); } catch (error) {
        if (!SIGN_ERRORS.has(error?.name)) throw error;
        parentPort.postMessage({ kind: 'warning', code: 'GIFT_METADATA_UNAVAILABLE' });
        return [];
      }
    };
  }
  const state = await client.connect();
  connected = true;
  const info = client.roomInfo?.data ?? client.roomInfo ?? {};
  parentPort.postMessage({
    kind: 'connected',
    roomId: String(state?.roomId ?? client.roomId ?? ''),
    title: String(info?.title ?? '').slice(0, 100),
    ownerName: String(info?.owner?.nickname ?? '').slice(0, 40),
  });
} catch (error) {
  // エラー本文にはトークン付きURLが含まれ得るので、種類だけを返す
  const name = String(error?.name ?? 'Error');
  const message = String(error?.message ?? '');
  const offline = /isn't online|not online|not live|offline|UserOffline/i.test(message + name);
  parentPort.postMessage({ kind: 'failed', code: offline ? 'USER_OFFLINE' : (/^[A-Za-z0-9_]{1,70}$/.test(name) ? name : 'ConnectionError') });
}

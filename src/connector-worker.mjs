// TikTok LIVE への接続は別スレッドで行う（本体の画面・記録処理を止めないため）。
// GlassPlay の probe/connector-worker.mjs を元にしている。
import { parentPort, workerData } from 'node:worker_threads';
import { inspectMessages, giftListOf } from './receive.mjs';

const EVENTS = { CHAT: 'chat', MEMBER: 'member', FOLLOW: 'follow', GIFT: 'gift', LIKE: 'like', SHARE: 'share', ROOM_USER: 'roomUser', EMOTE: 'emote' };
const GIFT_LIST_MIN_GAP = 60_000;     // ギフト一覧を取り直す間隔の下限
const GIFT_LIST_RETRY = 5 * 60_000;   // 取れなかったときにやり直すまで
const GIFT_LIST_TIMEOUT = 30_000;     // 返事が無いときにあきらめるまで

// BigInt などは postMessage できるが、念のため JSON 化できる形にする
const plain = v => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : Buffer.isBuffer?.(x) ? undefined : x)));

let client, connected = false;
const early = [];   // 「接続できた」と伝える前に届いた通知（伝えたあとに順番どおり渡す）
const post = m => { if (connected) parentPort.postMessage(m); else if (early.length < 1000) early.push(m); };

// ---------- ギフト一覧（新しいギフトの名前・コイン数・画像） ----------
let listAt = 0, listTimer = null, listBusy = false, listWarned = false;
async function loadGiftList() {
  if (listBusy || !connected) return;
  const wait = listAt + GIFT_LIST_MIN_GAP - Date.now();
  if (wait > 0) { listTimer ??= setTimeout(() => { listTimer = null; loadGiftList(); }, wait); return; }
  listBusy = true; listAt = Date.now();
  let gifts = [], timer;
  try { gifts = giftListOf(await Promise.race([client.fetchAvailableGifts(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('TIMEOUT')), GIFT_LIST_TIMEOUT); })])); } catch {}
  clearTimeout(timer);
  listBusy = false;
  if (gifts.length) parentPort.postMessage({ kind: 'giftList', gifts });
  else {
    if (!listWarned) { listWarned = true; parentPort.postMessage({ kind: 'warning', code: 'GIFT_METADATA_UNAVAILABLE' }); }
    listTimer ??= setTimeout(() => { listTimer = null; loadGiftList(); }, GIFT_LIST_RETRY);
  }
}

parentPort.on('message', async msg => {
  if (msg?.kind === 'refreshGifts') loadGiftList();
  if (msg?.kind === 'disconnect') { try { await client?.disconnect(); } catch {} process.exit(0); }
});

try {
  const lib = await import('tiktok-live-connector');
  // ギフト一覧は接続を待たせないように、つながってから別に取る（loadGiftList）
  const options = { processInitialData: false, enableExtendedGiftInfo: false, fetchRoomInfoOnConnect: true };
  if (workerData.signApiKey) options.apiKey = workerData.signApiKey;
  client = new lib.TikTokLiveConnection(workerData.user, options);

  // 部品が読めずに捨てる通知を、捨てる前に見る。ギフトなら読めるところだけで数え、ほかは種類と件数だけを残す
  const original = client.processProtoMessageFetchResult;
  if (typeof original === 'function') {
    client.processProtoMessageFetchResult = function (result) {
      try {
        const { gifts, missed } = inspectMessages(result?.messages);
        for (const payload of gifts) post({ kind: 'event', type: 'gift', payload });
        if (missed.length) post({ kind: 'missed', missed });
      } catch {}
      return original.call(this, result);
    };
  }

  for (const [key, type] of Object.entries(EVENTS)) {
    const name = lib.WebcastEvent?.[key];
    if (!name) continue;
    client.on(name, payload => {
      try { post({ kind: 'event', type, payload: plain(payload) }); }
      catch { post({ kind: 'missed', missed: [{ method: 'event:' + type, reason: 'convert', shape: '', count: 1 }] }); }
    });
  }
  // 接続前のエラーは connect() の失敗として扱うので、ここでは接続後のものだけ通知する。ギフト一覧の失敗は loadGiftList が知らせる
  client.on('error', e => { if (connected && !/gift/i.test(String(e?.info ?? ''))) parentPort.postMessage({ kind: 'warning', code: 'SOURCE_ERROR' }); });
  client.on('disconnected', () => parentPort.postMessage({ kind: 'disconnected' }));
  client.on(lib.WebcastEvent?.STREAM_END ?? 'streamEnd', () => parentPort.postMessage({ kind: 'ended' }));

  const state = await client.connect();
  const info = client.roomInfo?.data ?? client.roomInfo ?? {};
  parentPort.postMessage({
    kind: 'connected',
    roomId: String(state?.roomId ?? client.roomId ?? ''),
    title: String(info?.title ?? '').slice(0, 100),
    ownerName: String(info?.owner?.nickname ?? '').slice(0, 40),
  });
  connected = true;
  for (const m of early.splice(0)) parentPort.postMessage(m);
  loadGiftList();
} catch (error) {
  // エラー本文にはトークン付きURLが含まれ得るので、種類だけを返す
  const name = String(error?.name ?? 'Error');
  const message = String(error?.message ?? '');
  const offline = /isn't online|not online|not live|offline|UserOffline/i.test(message + name);
  parentPort.postMessage({ kind: 'failed', code: offline ? 'USER_OFFLINE' : (/^[A-Za-z0-9_]{1,70}$/.test(name) ? name : 'ConnectionError') });
}

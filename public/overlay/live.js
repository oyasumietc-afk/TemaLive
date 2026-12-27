// OBS用の画面で共通に使うもの：アプリからの知らせの受け取りと、ギフトの画像の読み込み。
// 知らせは WebSocket で受け取る。前に使っていた EventSource は通信の枠を1本ずつ使い続け、ブラウザ（OBSも同じ）は
// 同じ相手への通信を6本までしか開かないので、画面を6つ置くと画像も音も読み込めなくなっていた。WebSocket はこの6本に入らない。

/** role の知らせを受け取り続ける。切れたら自動でつなぎ直す（つながるたびに kind:'hello' が届く） */
function liveEvents(role, onMessage, onLost) {
  let wait = 1000;
  const open = () => {
    const ws = new WebSocket(`ws://${location.host}/events?role=${encodeURIComponent(role)}`);
    ws.onopen = () => { wait = 1000; };
    ws.onmessage = ev => onMessage(JSON.parse(ev.data));
    ws.onclose = () => { onLost?.(); setTimeout(open, wait); wait = Math.min(5000, wait * 1.5); };
  };
  open();
}

/** 「このギフトだけ」（?only=Rose,5655）の指定に当たるか。only はカンマで区切った並び。名前にカンマが入るギフトは、続きの並びとして探す（src/goals.mjs の giftInKeys と同じ） */
function giftAccepts(only, item) {
  if (!only.length) return true;
  const parts = v => String(v ?? '').split(/[,、]/).map(s => s.trim().toLowerCase()).filter(Boolean);
  return [item.giftName, item.giftLabel, item.giftId].some(n => { const p = parts(n); return p.length > 0 && only.some((_, i) => p.every((x, j) => only[i + j] === x)); });
}

/**
 * ギフトの画像を読み込む。まずアプリが用意した小さな写し（数MBある画像もあるため）、だめなら元の画像。
 * どちらも読めないとき・返事が無いときは、間を空けて何度でもやり直す（一度の失敗でずっと頭文字の丸にならないように）。
 * cors … 画素を読む画面（ドット絵にする演出）で使う。許可の無い画像は、許可なしで読み直す
 */
const iconImages = new Map();
function iconImage(url, { cors = false } = {}) {
  if (!url || !/^https:\/\//.test(url)) return null;
  if (iconImages.has(url)) return iconImages.get(url);
  const im = new Image();
  im.referrerPolicy = 'no-referrer';
  const small = '/gift-icon?s=256&u=' + encodeURIComponent(url);
  const steps = [[small, cors], [url, cors], ...(cors ? [[url, false]] : [])];
  let step = 0, round = 0, timer = 0;
  const load = () => {
    clearTimeout(timer);
    const [src, useCors] = steps[step];
    if (useCors) im.crossOrigin = 'anonymous'; else im.removeAttribute('crossorigin');
    timer = setTimeout(next, 25000);
    im.src = src + (round && src === small ? '&retry=' + round : '');
  };
  const next = () => {
    clearTimeout(timer);
    if (++step < steps.length) return load();
    step = 0; round++;
    timer = setTimeout(load, Math.min(120000, 3000 * 2 ** Math.min(round - 1, 6)));
  };
  im.onload = () => clearTimeout(timer);
  im.onerror = next;
  iconImages.set(url, im);
  load();
  return im;
}

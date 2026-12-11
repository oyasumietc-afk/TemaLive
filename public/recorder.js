// 見えない録画用ウィンドウ。視聴画面の映像と音を取り込み、H.264/AAC に圧縮してメモリにため、MP4にして保存する。
// ・今から○秒：押した時点から圧縮したものを○秒分まとめる
// ・さかのぼり：準備中は直近（○秒＋余裕）をため続け、押した時点から○秒前までをまとめる
// ・自動録画：オンの間は直近（最長のさかのぼり＋余裕）をため続け、高額ギフトの前後を切り出す
import { Muxer, ArrayBufferTarget } from '/vendor/mp4-muxer.mjs';

const host = window.recHost;
const FPS = 30, KEY_US = 2e6, MAX_SIDE = 1280, EXTRA_S = 15;
const log = (...a) => console.log('[rec]', ...a);

let stream = null, running = false, armed = false, length = 120;
let venc = null, aenc = null, vMeta = null, aMeta = null, aInfo = null, outW = 0, outH = 0;
let V = [], A = []; // { data, type, ts, dur }
let forceKey = true, lastKeyTs = -1e12, lastFrameTs = -1e12, lastVTs = 0;
let rect = null, rectTimer = null, stateTimer = null;
let rec = null; // 今から録る：{ pressTs, startTs, seconds, timer, began }
let auto = false, autoPre = 60;
const clips = new Map(); // 自動録画で切り出す予定：id → { from, to, timer }
// 映像と音は別々の時計で時刻が付いてくるので、どちらもこのページの時計（performance.now、マイクロ秒）にそろえる
let vOff = null, aOff = null;
let level = -1, levelAt = 0; // 音の大きさ（直近の最大）。-1 は音の取り込みなし
const nowUs = () => performance.now() * 1000;

const state = patch => host.state(patch).catch(() => {});

async function getRect() { rect = await host.rect().catch(() => null) ?? rect; }

async function start() {
  if (running) return;
  await getRect();
  stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: FPS }, audio: { suppressLocalAudioPlayback: true } });
  const vTrack = stream.getVideoTracks()[0], aTrack = stream.getAudioTracks()[0];
  if (!vTrack) throw new Error('視聴画面の映像を取り込めませんでした');
  running = true; V = []; A = []; vMeta = aMeta = aInfo = null; vOff = aOff = null; nextDue = 0; forceKey = true; lastKeyTs = lastFrameTs = -1e12;
  vTrack.addEventListener('ended', () => stop('視聴画面が閉じられました'));
  rectTimer = setInterval(getRect, 3000);
  stateTimer = setInterval(report, 1000);
  videoLoop(vTrack).catch(e => fail(e));
  if (aTrack) audioLoop(aTrack).catch(e => log('audio', e.message));
  await state({ capturing: true, error: '' });
}

// 何も使っていなければ取り込みを止める
const idle = () => !armed && !rec && !auto && !clips.size;

function stop(reason = '') {
  if (!running) return;
  for (const [id, k] of clips) { clearTimeout(k.timer); saveClipNow(id, k).catch(e => clipFailed(id, e)); }
  clips.clear();
  running = false;
  clearInterval(rectTimer); clearInterval(stateTimer);
  if (rec) { clearTimeout(rec.timer); rec = null; }
  const tracks = stream?.getTracks() ?? [];
  stream = null;
  try { venc?.close(); } catch {} try { aenc?.close(); } catch {}
  venc = aenc = null; V = []; A = []; armed = false; level = -1;
  // 先に視聴画面を消音にしてもらってから取り込みを止める（止めた瞬間にPCから音が出ないように）
  state({ capturing: false, armed: false, buffered: 0, recording: null, audio: 'none', ...(reason ? { error: reason } : {}) })
    .finally(() => { for (const t of tracks) t.stop(); });
}

function fail(e) { log('error', e?.message); stop(`録画できませんでした：${e?.message ?? e}`); }

// 取り込んだ画面から、録る範囲（配信の映像の枠／ウィンドウ全体）を切り出す
function sourceRect(frame) {
  const fw = frame.displayWidth, fh = frame.displayHeight;
  if (!rect || !rect.vw || !rect.vh) return [0, 0, fw, fh];
  const sx = fw / rect.vw, sy = fh / rect.vh;
  const x = Math.max(0, Math.round(rect.x * sx)), y = Math.max(0, Math.round(rect.y * sy));
  const w = Math.min(fw - x, Math.round(rect.w * sx)), h = Math.min(fh - y, Math.round(rect.h * sy));
  return w > 16 && h > 16 ? [x, y, w, h] : [0, 0, fw, fh];
}
const even = n => Math.max(2, Math.round(n / 2) * 2);

async function makeVideoEncoder(w, h) {
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.42001f']) {
    const cfg = { codec, width: w, height: h, bitrate: 6_000_000, framerate: FPS, avc: { format: 'avc' }, latencyMode: 'realtime' };
    if ((await VideoEncoder.isConfigSupported(cfg)).supported) {
      const enc = new VideoEncoder({
        output: (chunk, meta) => {
          if (meta?.decoderConfig) vMeta = { decoderConfig: { ...meta.decoderConfig } };
          const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
          V.push({ data, type: chunk.type, ts: chunk.timestamp, dur: chunk.duration ?? 0 });
          if (rec && rec.startTs == null && chunk.type === 'key' && chunk.timestamp >= rec.pressTs) rec.startTs = chunk.timestamp;
          lastVTs = chunk.timestamp;
          trim();
        },
        error: e => fail(e),
      });
      enc.configure(cfg);
      log('video', codec, w, h);
      return enc;
    }
  }
  throw new Error('このPCでは動画の圧縮（H.264）が使えません');
}

async function videoLoop(track) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let canvas = null, ctx = null;
  while (running) {
    const { value: frame, done } = await reader.read();
    if (done || !running) { frame?.close(); break; }
    if (vOff == null) vOff = nowUs() - frame.timestamp;
    const ts = frame.timestamp + vOff;
    stats.read++;
    // 毎秒30枚を平均で守る（届く間隔のばらつきでは落とさない）
    if (ts < nextDue) { frame.close(); stats.skip++; continue; }
    nextDue = Math.max(nextDue + 1e6 / FPS, ts - 1e6 / FPS);
    lastFrameTs = ts;
    const [x, y, w, h] = sourceRect(frame);
    if (!venc) {
      const s = Math.min(1, MAX_SIDE / Math.max(w, h));
      outW = even(w * s); outH = even(h * s);
      canvas = new OffscreenCanvas(outW, outH); ctx = canvas.getContext('2d', { alpha: false });
      venc = await makeVideoEncoder(outW, outH);
    }
    // 録る範囲の形が途中で変わっても、出力の大きさは変えずに収める
    const s = Math.min(outW / w, outH / h), dw = w * s, dh = h * s;
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(frame, x, y, w, h, (outW - dw) / 2, (outH - dh) / 2, dw, dh);
    frame.close();
    if (venc.encodeQueueSize > 8) { stats.behind++; continue; } // 追いつかないときは間引く
    stats.enc++;
    const vf = new VideoFrame(canvas, { timestamp: ts });
    const key = forceKey || ts - lastKeyTs >= KEY_US;
    venc.encode(vf, { keyFrame: key });
    vf.close();
    if (key) { lastKeyTs = ts; forceKey = false; }
  }
}

let audioN = 0, nextDue = 0;
const stats = { read: 0, skip: 0, behind: 0, enc: 0 };
async function audioLoop(track) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  while (running) {
    const { value: ad, done } = await reader.read();
    if (done || !running) { ad?.close(); break; }
    if (!aenc) {
      aInfo = { sampleRate: ad.sampleRate, numberOfChannels: Math.min(2, ad.numberOfChannels) };
      for (const [codec, name] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
        const cfg = { codec, sampleRate: aInfo.sampleRate, numberOfChannels: aInfo.numberOfChannels, bitrate: 160_000 };
        if ((await AudioEncoder.isConfigSupported(cfg)).supported) {
          aInfo.codec = name;
          aenc = new AudioEncoder({
            output: (chunk, meta) => {
              if (meta?.decoderConfig) aMeta = { decoderConfig: { ...meta.decoderConfig } };
              const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
              const ts = Math.round(chunk.timestamp + (aOff ?? 0));
              if (A.length && ts <= A.at(-1).ts) return; // 時刻のそろえ直しで前後した分は捨てる
              A.push({ data, type: chunk.type, ts, dur: chunk.duration ?? 0 });
            },
            error: e => { log('audio error', e.message); aenc = null; },
          });
          aenc.configure(cfg);
          log('audio', codec, aInfo.sampleRate, aInfo.numberOfChannels);
          break;
        }
      }
      if (!aenc) { ad.close(); log('audio encoder unavailable'); break; }
    }
    if (ad.numberOfChannels > aInfo.numberOfChannels) { ad.close(); continue; }
    // 届いた時点（＝この音の終わり）で時計の差を測る。少しずつ追いかけ、大きくずれたら合わせ直す
    const off = nowUs() - (ad.timestamp + ad.duration);
    aOff = aOff == null || Math.abs(off - aOff) > 150_000 ? off : aOff + (off - aOff) * 0.02;
    if (++audioN % 8 === 0) { // 音が入っているかの目安
      const n = Math.min(ad.numberOfFrames, 2048), buf = new Float32Array(n);
      try { ad.copyTo(buf, { planeIndex: 0, format: 'f32-planar', frameCount: n }); let p = 0; for (const x of buf) p = Math.max(p, Math.abs(x)); const t = performance.now(); level = t - levelAt > 3000 ? p : Math.max(level, p); if (p >= level) levelAt = t; } catch {}
    }
    aenc.encode(ad); ad.close();
  }
}

// ため過ぎないように、古い分を捨てる（キーフレームの切れ目で）
function trim() {
  const c = [lastVTs - 3e6];
  if (armed || rec) c.push(lastVTs - (length + EXTRA_S) * 1e6);
  if (rec) c.push(rec.pressTs - 3e6);
  if (auto) c.push(lastVTs - (autoPre + EXTRA_S) * 1e6);
  for (const k of clips.values()) c.push(k.from - 3e6);
  const keepFrom = Math.min(...c);
  let cut = 0;
  for (let i = 1; i < V.length; i++) { if (V[i].ts > keepFrom) break; if (V[i].type === 'key') cut = i; }
  if (cut > 0) {
    V.splice(0, cut);
    const t0 = V[0].ts - 1e6; let j = 0; while (j < A.length && A[j].ts < t0) j++; if (j) A.splice(0, j);
  }
}

function buffered() {
  const k = V.find(c => c.type === 'key');
  return k ? Math.max(0, (lastVTs - k.ts) / 1e6) : 0;
}
function report() {
  state({
    armed, capturing: running,
    audio: !running ? 'none' : level < 0 ? 'none' : level < 0.003 ? 'silent' : 'ok',
    buffered: armed ? Math.min(length, Math.round(buffered())) : 0,
    clips: clips.size,
    recording: rec ? { seconds: rec.seconds, elapsed: Math.max(0, Math.round((lastVTs - (rec.startTs ?? lastVTs)) / 1e6)) } : null,
  });
}

// [fromTs, toTs] をMP4にする（fromTs はキーフレーム）
function mux(fromTs, toTs) {
  const vs = V.filter(c => c.ts >= fromTs && c.ts <= toTs);
  if (!vs.length || vs[0].type !== 'key' || !vMeta) throw new Error('録画がまだたまっていません');
  const as = aMeta && aInfo ? A.filter(c => c.ts >= fromTs && c.ts <= toTs) : [];
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: outW, height: outH, frameRate: FPS },
    ...(as.length ? { audio: { codec: aInfo.codec, numberOfChannels: aInfo.numberOfChannels, sampleRate: aInfo.sampleRate } } : {}),
    fastStart: 'in-memory', firstTimestampBehavior: 'offset',
  });
  vs.forEach((c, i) => {
    // 画面が動かない間は新しい絵が来ないので、最後の絵を終わりの時刻まで出し続ける（音の長さとそろえる）
    const next = vs[i + 1]; const dur = next ? next.ts - c.ts : Math.max(c.dur || 1e6 / FPS, toTs - c.ts);
    muxer.addVideoChunkRaw(c.data, c.type, c.ts - fromTs, dur, i === 0 ? vMeta : undefined);
  });
  as.forEach((c, i) => muxer.addAudioChunkRaw(c.data, c.type, c.ts - fromTs, c.dur || 21333, i === 0 ? aMeta : undefined));
  muxer.finalize();
  return { buffer: muxer.target.buffer, seconds: (Math.max(vs.at(-1).ts, toTs) - fromTs) / 1e6 };
}

async function flush() { try { await venc?.flush(); } catch {} try { await aenc?.flush(); } catch {} }

async function saveBack() {
  await flush();
  const target = lastVTs - length * 1e6;
  let from = null;
  for (const c of V) { if (c.type !== 'key') continue; if (from == null || c.ts <= target) from = c.ts; if (c.ts > target) break; }
  if (from == null) throw new Error('録画がまだたまっていません');
  const { buffer, seconds } = mux(from, lastVTs);
  await host.save('back', seconds, buffer);
}

async function finishRecord() {
  if (!rec) return;
  const r = rec; clearTimeout(r.timer);
  await flush();
  rec = null;
  try {
    if (r.startTs == null) throw new Error('録画が始まる前に止められました');
    const { buffer, seconds } = mux(r.startTs, lastVTs);
    await host.save('record', seconds, buffer);
  } finally {
    if (idle()) stop(); else report();
  }
}

// 自動録画：id の範囲（ギフトの前 pre 秒〜後 post 秒）を決める。同じ id がまた来たら範囲を広げる
function clip(id, pre, post) {
  const t = lastFrameTs > 0 ? lastFrameTs : nowUs();
  const k = clips.get(id) ?? { from: Infinity, to: -Infinity };
  k.from = Math.min(k.from, t - pre * 1e6); k.to = Math.max(k.to, t + post * 1e6);
  clearTimeout(k.timer);
  k.timer = setTimeout(() => finishClip(id).catch(e => log('clip', e.message)), Math.max(0, (k.to - nowUs()) / 1000) + 1500);
  clips.set(id, k);
}
async function finishClip(id) {
  const k = clips.get(id); if (!k) return;
  await flush();
  clips.delete(id);
  try { await saveClipNow(id, k); } catch (e) { clipFailed(id, e); } finally { if (idle()) stop(); else report(); }
}
// 録れなかったことを本体に知らせる（知らせないと「録画中」のまま残り、配信後の確認が出なくなる）
function clipFailed(id, e) {
  log('clip', e?.message);
  host.save('clip', 0, new Uint8Array(0), id).catch(() => {});
}
// たまっている分のうち [from, to] をMP4にして渡す（from より前で一番近いキーフレームから）
async function saveClipNow(id, k) {
  let from = null;
  for (const c of V) { if (c.type !== 'key') continue; if (from == null || c.ts <= k.from) from = c.ts; if (c.ts > k.from) break; }
  if (from == null) throw new Error('録画がたまっていません');
  const { buffer, seconds } = mux(from, Math.min(k.to, Math.max(lastVTs, nowUs())));
  return host.save('clip', seconds, buffer, id);
}

async function onCommand(msg) {
  const { cmd, on, seconds, pre } = msg;
  try {
    if (seconds) length = seconds;
    if (cmd === 'shutdown') return stop();
    if (cmd === 'arm') {
      armed = on;
      if (armed) { await start(); armed = true; }
      else if (idle()) stop();
      return report();
    }
    if (cmd === 'record') {
      if (rec) return;
      await start();
      forceKey = true;
      rec = { pressTs: lastFrameTs > 0 ? lastFrameTs : 0, startTs: null, seconds: length, began: Date.now() };
      rec.timer = setTimeout(() => finishRecord().catch(fail), length * 1000 + 1500);
      return report();
    }
    if (cmd === 'stop') return await finishRecord();
    if (cmd === 'auto') {
      auto = !!on; if (pre) autoPre = pre;
      if (auto) await start(); else if (idle()) stop();
      return report();
    }
    if (cmd === 'clip') {
      if (!running) return clipFailed(msg.id, new Error('視聴画面を取り込んでいません'));
      clip(msg.id, msg.pre, msg.post);
      return report();
    }
    if (cmd === 'saveBack') {
      if (!armed || !running) throw new Error('先に「さかのぼり録画の準備」をオンにしてください');
      await state({ saving: true });
      try { await saveBack(); } finally { await state({ saving: false }); }
    }
  } catch (e) {
    log('cmd error', e?.message);
    state({ error: e?.message ?? String(e), saving: false });
  }
}

host.onCommand(msg => { onCommand(msg); });
log('ready');
// 調べもの用（開発者ツールから見る）
window.recDebug = () => ({ stats, running, armed, V: V.length, A: A.length, v0: V[0]?.ts, vN: V.at(-1)?.ts, a0: A[0]?.ts, aN: A.at(-1)?.ts, aMeta: !!aMeta, aInfo, outW, outH });

// TemaLive 管理画面
import { MANUAL } from './manual.mjs';
const $ = s => document.querySelector(s);
// 子要素の配列・null を扱いやすくする（null が「null」と表示されないように）
for (const m of ['replaceChildren', 'append']) {
  const native = Element.prototype[m];
  Element.prototype[m] = function (...kids) { return native.apply(this, kids.flat(Infinity).filter(k => k != null && k !== false)); };
}
const main = $('#main');

// ---------- 小さな道具 ----------
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false && k !== 'value' && k !== 'checked') continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (['value', 'checked', 'disabled', 'selected', 'open'].includes(k)) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : String(kid));
  return e;
}
const fmt = n => Number(n ?? 0).toLocaleString('ja-JP');
const time = ms => new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateTime = ms => (ms ? new Date(ms).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const duration = (a, b) => { if (!a) return '—'; const m = Math.round(((b ?? Date.now()) - a) / 60000); return m >= 60 ? `${Math.floor(m / 60)}時間${m % 60}分` : `${m}分`; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
const clone = o => JSON.parse(JSON.stringify(o));

async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch(path, {
    method, headers: { 'x-livedeck': '1', ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `エラー (${res.status})`);
  return data;
}
let toastTimer;
function toast(msg, err = false) {
  document.querySelector('.toast')?.remove();
  const t = el('div', { class: 'toast' + (err ? ' err' : '') }, msg);
  document.body.append(t);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), err ? 6000 : 3000);
}
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
async function copy(text) {
  try { if (window.livedeck?.copy) await window.livedeck.copy(text); else await navigator.clipboard.writeText(text); toast('コピーしました：' + text); }
  catch { prompt('コピーしてください', text); }
}
const avatar = url => (url ? el('img', { class: 'avatar', src: url, loading: 'lazy', referrerpolicy: 'no-referrer', onerror: e => { e.target.style.visibility = 'hidden'; } }) : el('span', { class: 'avatar', style: 'display:inline-block' }));
const switchEl = (checked, onchange) => el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked, onchange }), el('span'));
const field = (label, input, hint) => el('label', { class: 'field' }, label, input, hint ? el('span', { class: 'small muted' }, hint) : null);
// 見えない文字だけの名前は @ID で代用する（古い記録用。新しい記録は受信時に置き換え済み）
const isBlankName = n => !String(n ?? '').replace(/[\s\u00AD\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF]/g, '');
const nm = (name, handle) => (isBlankName(name) ? (handle ? '@' + handle : '（名前なし）') : name);
/** 「ギフトの一覧から追加」：選ぶと入力欄にカンマ区切りで足す。まだ届いていないギフト（新しいギフトなど）も選べる */
function giftPicker(input, { onPick } = {}) {
  const sel = el('select', { style: 'max-width:260px' }, el('option', { value: '' }, 'ギフトの一覧から追加…'));
  Promise.all([api('/api/gifts'), api('/api/gifts?unseen=1')]).then(([list, unseen]) => {
    if (!list.length && !unseen.length) { sel.replaceChildren(el('option', { value: '' }, '（まだギフトの記録がありません）')); return; }
    // 同じ名前で値段の違うギフトがあるときは、IDで指定する（名前だと両方に当たるため）
    const names = new Map();
    for (const g of [...list, ...unseen]) for (const n of new Set([g.name, g.label].filter(Boolean).map(x => x.toLowerCase()))) names.set(n, (names.get(n) ?? 0) + 1);
    const shared = g => names.get((g.label || g.name || '').toLowerCase()) > 1;
    const opt = g => el('option', { value: shared(g) ? g.id : /^不明なギフト/.test(g.name ?? '') ? g.label || g.id : g.label || g.name || g.id }, `${g.label ? `${g.label}・${g.name}` : g.name || '（名前なし）'}（${fmt(g.coins)}コイン・ID ${g.id}）${g.excluded ? '・集計外' : ''}`);
    if (list.length) sel.append(el('optgroup', { label: '届いたことのあるギフト' }, list.map(opt)));
    if (unseen.length) sel.append(el('optgroup', { label: 'まだ届いていないギフト（コインの少ない順）' }, unseen.map(opt)));
  }).catch(() => {});
  sel.onchange = () => {
    const v = sel.value; sel.value = '';
    if (!v) return;
    const cur = input.value.split(/[,、]/).map(x => x.trim()).filter(Boolean);
    if (!cur.some(x => x.toLowerCase() === v.toLowerCase())) cur.push(v);
    input.value = cur.join(', ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    onPick?.(input.value);
  };
  return sel;
}
const select = (options, value, onchange) => el('select', { onchange }, Object.entries(options).map(([k, v]) => el('option', { value: k, selected: k === value }, v)));

// ---------- 状態 ----------
const VISITOR_LABEL = { new: () => '🌱 初見', returning: v => `👋 ${v.daysAway ?? '?'}日ぶり`, regular: v => `⭐ 常連（${v.visits + 1}回目）`, normal: () => '' };
const S = { tab: 'live', rankBy: 'coins', ranking: { coins: [], likes: [] }, status: {}, settings: {}, counters: {}, recent: [], goals: [], triggers: [], obs: {}, logs: [], meta: {}, port: 21213, queue: 0, feedFilter: '' };
const origin = () => `http://127.0.0.1:${S.port}`;
// ギフトの日本語の表示名（登録されていなければ届いた名前のまま）
const gname = (id, name) => S.settings.giftNamesJa?.[String(id ?? '')] || name || '（名前なし）';
const ICON = { gift: '🎁', like: '❤️', follow: '➕', share: '🔁', chat: '💬', member: '👋', emote: '✨' };
// スタンプ（TikTokの emoteScene から）。スーパーファン・ファンクラブ用は色の付いた印を出す
const EMOTE_SCENE = { super: 'スーパーファン', fanclub: 'ファンクラブ', game: 'ゲーム' };
const stampImg = (m, size = 22) => el('img', { class: 'stamp', src: m.image ?? '', width: size, height: size, loading: 'lazy', referrerpolicy: 'no-referrer', title: EMOTE_SCENE[m.scene] ? EMOTE_SCENE[m.scene] + 'のスタンプ' : 'スタンプ',
  onerror: e => { e.target.replaceWith(el('span', { class: 'stamp none', title: e.target.title }, '✨')); } });
const sceneTag = scene => (EMOTE_SCENE[scene] && scene !== 'game' ? el('span', { class: 'tag scene ' + scene }, EMOTE_SCENE[scene]) : null);
// ID・名前・アイコン・プロフィールが変わったときの、さりげない印
const CHANGE_NAME = { handle: 'ID', nickname: '名前', avatar: 'アイコン', bio: 'プロフィール' };
function changeText(c) {
  if (c.field === 'handle') return `@${c.old} → @${c.new}`;
  if (c.field === 'nickname') return `${c.old} → ${c.new}`;
  if (c.field === 'bio') return `「${c.old}」→「${c.new}」`;
  return '';
}
// アイコンの前後。画像が読めなかったら（古いアイコンの場所は期限切れになることがある）絵は出さない
function avatarChange(c) {
  const box = el('span', { class: 'avChange' }, ' ');
  const img = url => el('img', { class: 'avatar', src: url ?? '', referrerpolicy: 'no-referrer', onerror: () => box.remove() });
  box.append(img(c.old), '→', img(c.new));
  return box;
}
function changeTags(changes) {
  if (!changes?.length) return null;
  return changes.map(c => el('span', { class: 'tag changed', title: `${CHANGE_NAME[c.field]}が変わりました${changeText(c) ? '：' + changeText(c) : ''}` },
    '✏️ ', CHANGE_NAME[c.field], c.field === 'avatar' ? avatarChange(c) : c.field === 'bio' ? '' : ['：', changeText(c)]));
}
const STATE_NAME = { idle: '未接続', connecting: '接続中…', live: '配信に接続中', reconnecting: '再接続中', error: 'エラー' };
const OBS_NAME = { disconnected: '未接続', connecting: '接続中…', connected: '接続済み', error: 'エラー' };

function takeState(d) {
  Object.assign(S, { status: d.status, settings: d.settings, counters: d.counters, recent: d.recent, goals: d.goals, triggers: d.triggers, obs: d.obs, logs: d.logs, meta: d.meta, port: d.port, dataDir: d.dataDir, queue: d.status.queue, ranking: d.ranking, decoRank: !!d.decoRank, clips: d.clips ?? null, version: d.version, profileFile: d.profileFile ?? {} });
}
async function load() {
  const d = await api('/api/state');
  takeState(d);
  renderNav(); render(); renderClipReview(); renderProfileFile();
  if (d.notice && !load.told) { load.told = true; toast(d.notice.text, !d.notice.ok); }
  api('/api/update').then(u => { S.update = u; renderUpdate(); }).catch(() => {});
}

// 通信が切れて戻ったとき：切れていた間の変化を読み直す。編集中の画面には手を付けない
async function resync() {
  const d = await api('/api/state');
  if (d.version !== S.version) return location.reload();   // アプリが新しい版に入れ替わった
  const switched = d.settings.account !== S.settings.account;
  takeState(d);
  renderNav(); renderClipReview(); renderProfileFile(); refreshDecoRankButtons();
  if (switched) { goalEditor = null; triggerEditor = null; if (['goals', 'triggers'].includes(S.tab)) render(); }
  if (S.tab === 'live') { renderConn(); renderStats(); renderFeed(); renderLiveGoals(); renderLiveRanking(); renderLogs(); renderRecorder(); }
  else if (S.tab === 'goals' && !goalEditor) renderGoals();
  else if (S.tab === 'triggers' && !triggerEditor) renderTriggers();
  else if (S.tab === 'settings') refreshObsCard();
}

let lost = false;
function connectEvents() {
  window.liveEvents('dashboard', m => {
    switch (m.kind) {
      case 'status': S.status = m.status; S.queue = m.status.queue; renderNav(); renderProfileAsk(); if (S.tab === 'live') { renderConn(); } break;
      case 'counters': S.counters = m.counters; if (m.recent) S.recent = m.recent; if (S.tab === 'live') { renderStats(); if (m.recent) renderFeed(); } break;
      case 'random': applyRandom(m.row); break;
      case 'recorder': S.recorder = m.recorder; renderRecorder(); break;
      case 'settings': S.settings = m.settings; if (S.tab === 'settings' && !document.activeElement?.closest?.('#giftNamesCard')) { const c = $('#giftNamesCard'); if (c) c.replaceWith(giftNamesCard()); } break;
      case 'event': if (m.event.random > 0) for (const c of document.querySelectorAll('.randomCard')) if (c._live) c._upsert({ ...m.event, session: c._session });
        S.counters = m.counters; addRecent(m.feed ?? m.event); if (S.tab === 'live') { renderStats(); renderFeed(); } break;
      case 'goals': S.goals = m.goals; if (S.tab === 'live') renderLiveGoals(); if (S.tab === 'goals' && !goalEditor) renderGoals(); break;
      case 'update': S.update = m.update; renderUpdate(); break;
      case 'updateProgress': renderUpdateProgress(m); break;
      case 'obs': S.obs = m.obs; renderNav(); if (S.tab === 'settings') refreshObsCard(); break;
      case 'log': S.logs.unshift({ at: m.at, level: m.level, message: m.message }); S.logs.length = Math.min(S.logs.length, 100); if (S.tab === 'live') renderLogs(); break;
      case 'queue': S.queue = m.length; if (S.tab === 'live') renderLogs(); break;
      case 'goalReached': toast(`🎉 目標「${m.title}」${fmt(m.target)} 達成！`); break;
      case 'ranking': S.ranking = m.ranking; if (S.tab === 'live') renderLiveRanking(); break;
      case 'decoRank': S.decoRank = !!m.show; refreshDecoRankButtons(); break;
      case 'profileFile': S.profileFile = m.profile; renderProfileFile(); break;
      case 'clips': S.clips = m.clips; renderRecorder(); renderClipReview(); break;
      case 'profile':
        S.settings = m.settings; S.goals = m.goals; S.triggers = m.triggers; goalEditor = null; triggerEditor = null;
        if (['goals', 'triggers', 'live'].includes(S.tab)) render();
        break;
      case 'hello': if (lost) { lost = false; resync().catch(() => { lost = true; }); } break;
    }
  }, () => { lost = true; $('#navTiktok').textContent = '再接続中…'; });
}

function renderNav() {
  const t = $('#navTiktok'); t.className = 'pill ' + (S.status.state ?? ''); t.textContent = STATE_NAME[S.status.state] ?? '未接続';
  const o = $('#navObs'); o.className = 'pill ' + (S.obs.state === 'connected' ? 'live' : S.obs.state ?? ''); o.textContent = OBS_NAME[S.obs.state] ?? '未接続';
}

// 新しい版のお知らせ：左下に出し、押すとダウンロードのページが開く（入れ替えは利用者がインストーラーで行う）
// 「いま更新する」を押したあとの進み具合（アプリ版）
function renderUpdateProgress(m) {
  let bar = $('#updateBar');
  if (!bar) { bar = el('div', { id: 'updateBar' }); document.body.append(bar); }
  if (m.state === 'failed') { bar.remove(); return; }
  bar.textContent = m.state === 'installing' ? `新しい版 ${m.latest} に入れ替えています。終わると自動で開き直します…` : `新しい版 ${m.latest} をダウンロードしています… ${m.percent}%`;
  bar.style.setProperty('--p', (m.percent ?? 0) + '%');
}

function renderUpdate() {
  const box = $('#navUpdate'), u = S.update ?? {};
  if (box) box.replaceChildren(u.state === 'available' ? el('a', { class: 'updateLink', href: u.url, target: '_blank', rel: 'noopener', title: 'ダウンロードのページを開きます' }, `🆕 新しい版 ${u.latest}`) : '');
  const info = $('#updateInfo'); if (!info) return;
  const text = { unconfigured: '新しい版の確認：このアプリでは行っていません', idle: '新しい版の確認：まだ確かめていません', current: '新しい版の確認：最新です', failed: '新しい版の確認：確かめられませんでした（インターネットにつながっていないなど）' }[u.state];
  info.replaceChildren(u.state === 'available'
    ? el('span', {}, `新しい版 ${u.latest} があります。`, el('a', { href: u.url, target: '_blank', rel: 'noopener' }, 'ダウンロードのページを開く'), '（ダウンロードしたインストーラーを実行すると、設定や記録はそのままで新しい版になります）')
    : el('span', {}, text ?? ''),
    u.state && u.state !== 'unconfigured' ? el('button', { class: 'btn small', style: 'margin-left:8px', onclick: guard(async () => { S.update = await api('/api/update/check', { method: 'POST' }); renderUpdate(); toast(S.update.state === 'available' ? '新しい版があります' : S.update.state === 'current' ? '最新です' : '確かめられませんでした'); }) }, '今すぐ確かめる') : '');
}

document.querySelectorAll('#nav button[data-tab]').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('active', x === b));
  S.tab = b.dataset.tab; goalEditor = null; triggerEditor = null; render();
}));

// 画面を切り替えるたびに増やす番号。読み込みを待つ間に別の画面へ移っていたら、あとから上書きしない
let viewNo = 0;
function render() {
  viewNo++;
  main.replaceChildren();
  main.scrollTop = 0;
  ({ live: renderLive, goals: renderGoals, triggers: renderTriggers, effects: renderEffects, media: renderMedia, history: renderHistory, listeners: renderListeners, settings: renderSettings, manual: () => renderManual() })[S.tab]();
}

// =====================================================================
// 説明書（中身は manual.mjs）
// =====================================================================
/** 画面の見出し。右に、その画面の説明へのボタンを付ける */
const pageTitle = (title, id) => el('div', { class: 'row pageTitle' }, el('h1', { class: 'grow' }, title), manualLink(id));
/** 画面の短い説明。最後に説明書の該当の所へのリンクを付ける */
const hint = (text, id, ...extra) => el('div', { class: 'help' }, text, id ? [' ', el('a', { href: '#', class: 'more', onclick: e => { e.preventDefault(); openManual(id); } }, '📖 くわしく')] : null, ...extra);
function manualLink(id) {
  return el('button', { class: 'btn small manualLink', title: 'この画面の説明を開く', onclick: e => { e.stopPropagation(); openManual(id); } }, '📖 説明');
}
function openManual(id) {
  S.tab = 'manual';
  document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('active', x.dataset.tab === 'manual'));
  renderManual(id);
}
// 「**太字**」と「`値`」だけを飾る（HTMLとしては読まない）
function inline(text) {
  return String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map(p =>
    p.startsWith('**') ? el('b', {}, p.slice(2, -2)) : p.startsWith('`') ? el('span', { class: 'code' }, p.slice(1, -1)) : p);
}
function manualBody(lines) {
  const out = []; let list = null, kind = '';
  for (const line of lines) {
    const m = /^(- |1\. )/.exec(line);
    if (m) {
      const k = m[1] === '- ' ? 'ul' : 'ol';
      if (!list || kind !== k) { list = el(k, {}); kind = k; out.push(list); }
      list.append(el('li', {}, inline(line.slice(m[1].length))));
      continue;
    }
    list = null;
    out.push(line.startsWith('## ') ? el('h3', {}, line.slice(3)) : el('p', {}, inline(line)));
  }
  return out;
}
let manualQ = '';
function renderManual(focus) {
  viewNo++;
  main.replaceChildren();
  const search = el('input', { type: 'search', placeholder: '説明書の中を探す（例：録画、初見、OBS）', value: manualQ, style: 'width:100%' });
  const toc = el('div', { class: 'manualToc' });
  const body = el('div', { class: 'manualBody' });
  const draw = () => {
    const q = manualQ.trim();
    const list = MANUAL.filter(sec => !q || sec.title.includes(q) || sec.body.some(l => l.includes(q)));
    toc.replaceChildren(...list.map(sec => el('a', { href: '#', onclick: e => { e.preventDefault(); $('#man-' + sec.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, sec.title)));
    body.replaceChildren(...(list.length ? list.map(sec => el('section', { class: 'card manualSec', id: 'man-' + sec.id }, el('h2', {}, sec.title), manualBody(sec.body)))
      : [el('div', { class: 'empty' }, '見つかりませんでした')]));
  };
  search.oninput = () => { manualQ = search.value; draw(); };
  draw();
  main.append(el('h1', {}, '📖 説明書'), el('div', { class: 'manualWrap' }, el('div', { class: 'manualSide' }, search, toc), body));
  main.scrollTop = 0;
  if (focus) { manualQ = ''; search.value = ''; draw(); requestAnimationFrame(() => { const t = $('#man-' + focus); if (t) { t.scrollIntoView({ block: 'start' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1600); } }); }
}

// =====================================================================
// ギフト演出の録画（アプリ版のみ）
// =====================================================================
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const lenLabel = s => s % 60 ? `${s}秒` : `${s / 60}分`;
function recorderCard() {
  const card = el('div', { class: 'card', id: 'recorderCard' });
  if (window.livedeck?.recorder) window.livedeck.recorder('state').then(r => { S.recorder = r; renderRecorder(); }).catch(() => {});
  setTimeout(renderRecorder);
  return card;
}
function renderRecorder() {
  const card = $('#recorderCard'); if (!card) return;
  const head = el('div', { class: 'row' }, el('h2', { class: 'grow', style: 'margin:0' }, '🎬 ギフト演出の録画'), manualLink('record'));
  const help = hint('TikTokの録画に映らないギフトの演出を、PCの視聴画面から録ります。', 'record');
  if (!window.livedeck?.recorder) { card.replaceChildren(head, help, el('div', { class: 'muted small' }, 'この機能はアプリ版（インストールしたTemaLive）でだけ使えます。')); return; }
  const r = S.recorder; if (!r) { card.replaceChildren(head, help, el('div', { class: 'muted' }, '読み込み中…')); return; }
  const rc = (cmd, arg) => guard(async () => { S.recorder = await window.livedeck.recorder(cmd, arg); renderRecorder(); });
  const len = lenLabel(r.prefs.length);
  const acct = el('input', { type: 'text', value: r.account || S.status.user || S.settings.account || '', placeholder: 'TikTokのユーザーID', style: 'width:180px' });
  const rows = [head, help];
  rows.push(el('div', { class: 'row', style: 'margin:8px 0' }, acct,
    el('button', { class: 'btn' + (r.viewer ? '' : ' primary'), onclick: rc('open', acct.value) }, r.viewer ? '視聴画面を表示' : '視聴画面を開く'),
    r.viewer ? el('button', { class: 'btn', onclick: rc('close') }, '閉じる') : null));
  rows.push(el('div', { class: 'small muted', style: 'margin-bottom:8px' }, r.viewer
    ? '視聴画面を開いています。録画中は閉じないでください（後ろに隠れていても録れます）。'
    : '配信中に開いてください。録画の前に、視聴画面にギフトの演出が出ることを確かめてください。'));
  rows.push(el('div', { class: 'row', style: 'margin-bottom:8px' },
    field('長さ', select(Object.fromEntries(r.lengths.map(s => [s, lenLabel(s)])), String(r.prefs.length), e => rc('prefs', { length: Number(e.target.value) })()))));
  const off = !r.viewer;
  if (r.recording) {
    rows.push(el('div', { class: 'row' }, el('b', { class: 'grow', style: 'color:#ff4f8b' }, `⏺ 録画中 ${mmss(r.recording.elapsed)} / ${mmss(r.recording.seconds)}`),
      el('button', { class: 'btn', onclick: rc('stop') }, 'ここで止めて保存')));
  } else {
    rows.push(el('div', { class: 'row' }, el('button', { class: 'btn primary', disabled: off, onclick: rc('record') }, `⏺ 今から${len}録る`)));
  }
  rows.push(el('div', { class: 'row', style: 'margin-top:10px;align-items:center' },
    el('label', { class: 'row grow', style: 'gap:6px' }, el('input', { type: 'checkbox', checked: r.armed, disabled: off, onchange: e => rc('arm', e.target.checked)() }),
      el('span', {}, 'さかのぼり録画の準備', el('span', { class: 'small muted' }, r.armed ? `（直近 ${mmss(r.buffered)} をためています）` : '（オンの間、直近の映像をため続けます）'))),
    el('button', { class: 'btn primary', disabled: off || !r.armed || r.saving || r.buffered < 2, onclick: rc('saveBack') }, r.saving ? '保存中…' : `⏪ ${len}前から保存`)));
  rows.push(autoClipRow(r));
  if (r.capturing) rows.push(el('div', { class: 'small', style: 'margin-top:6px' }, r.audio === 'ok' ? '🔊 音も録れています' : r.audio === 'silent' ? '🔇 音が入っていません（配信が無音か、視聴画面の再生が止まっています）' : '🔇 音を取り込めていません（映像だけ録ります）'));
  if (r.error) rows.push(el('div', { class: 'small', style: 'color:#ff8a8a;margin-top:6px' }, r.error));
  rows.push(el('div', { class: 'row', style: 'margin-top:10px' }, el('b', { class: 'grow small' }, '保存した録画'), el('button', { class: 'btn small', onclick: rc('folder') }, 'フォルダを開く')));
  rows.push(r.files.length
    ? el('div', {}, r.files.map(f => el('div', { class: 'row small' }, el('span', { class: 'grow' }, f.name), el('span', { class: 'muted' }, `${(f.size / 1048576).toFixed(1)}MB`), el('button', { class: 'btn small', onclick: rc('show', f.name) }, '表示'))))
    : el('div', { class: 'small muted' }, 'まだありません（このアプリを起動してから保存した分がここに出ます）'));
  card.replaceChildren(...rows);
}

// 高額ギフトの自動録画（オン・オフ、いまの様子、確認待ちの本数）
function autoClipRow(r) {
  const c = S.clips; if (!c) return null;
  const tiers = c.tiers.slice().reverse().map(t => `${fmt(t.coins)}コイン以上 → 前後${lenLabel(t.pre)}（${lenLabel(t.pre + t.post)}）`).join('　');
  const status = !c.auto ? el('span', { class: 'small muted' }, 'オフ')
    : !r.viewer ? el('span', { class: 'small', style: 'color:var(--warn)' }, '⚠ 視聴画面が開いていないので録れません。配信中は上の「視聴画面を開く」を押しておいてください')
    : c.recording ? el('b', { class: 'small', style: 'color:#ff4f8b' }, `⏺ 自動録画中（${c.recording}本）`)
    : c.ready ? el('span', { class: 'small', style: 'color:var(--ok)' }, '● 準備OK（高額ギフトが来たら自動で録ります）')
    : el('span', { class: 'small muted' }, '準備しています…');
  return el('div', { class: 'autoClip' },
    el('label', { class: 'row', style: 'gap:6px' }, el('input', { type: 'checkbox', checked: c.auto, onchange: guard(async e => { S.clips = await api('/api/clips/prefs', { method: 'POST', body: { auto: e.target.checked } }); renderRecorder(); }) }),
      el('b', {}, '🎁 高額ギフトを自動で録画'), status),
    el('div', { class: 'small muted' }, tiers, '。配信が終わったら1本ずつ保存するか聞きます。'),
    c.pending.length ? el('div', { class: 'row', style: 'margin-top:6px' }, el('span', { class: 'grow small' }, `確認待ちの録画が ${c.pending.length}本 あります`),
      el('button', { class: 'btn small primary', onclick: guard(async () => { S.clips = await api('/api/clips/review', { method: 'POST', body: { open: true } }); renderClipReview(); }) }, '確認する')) : null);
}

// 配信が終わったら出る、自動録画を1本ずつ「保存する／しない」を決める画面
let reviewShown = '';
function renderClipReview() {
  const c = S.clips, old = $('#clipReview');
  const p = c?.review ? c.pending[0] : null;
  if (!p) { old?.remove(); reviewShown = ''; return; }
  const key = p.id + ':' + c.pending.length;
  if (old && reviewShown === key) return;   // 同じ動画を見ている間は作り直さない（再生が止まらないように）
  reviewShown = key;
  const act = (path, msg) => guard(async () => {
    for (const b of box.querySelectorAll('button')) b.disabled = true;
    const r = await api(path, { method: 'POST', body: { id: p.id } });
    S.clips = r.clips; toast(msg(r)); renderRecorder(); renderClipReview();
  });
  const giftLine = g => el('div', { class: 'row small' }, el('span', { class: 'muted' }, time(g.at)), el('b', {}, g.nickname), el('span', {}, `${g.giftName} ×${fmt(g.count)}`),
    el('span', { style: 'color:var(--accent)' }, `1つ ${fmt(g.unitCoins)}コイン`), g.test ? el('span', { class: 'tag test' }, 'テスト') : null);
  const box = el('div', { class: 'clipBox' },
    el('div', { class: 'row' }, el('h2', { class: 'grow', style: 'margin:0' }, '🎬 高額ギフトの録画を保存しますか？'), el('span', { class: 'muted' }, `残り ${c.pending.length}本`)),
    el('video', { src: p.url, controls: true, preload: 'metadata', class: 'clipVideo' }),
    el('div', {}, p.gifts.map(giftLine)),
    el('div', { class: 'small muted' }, `長さ ${mmss(p.seconds)}・${(p.size / 1048576).toFixed(1)}MB`),
    el('div', { class: 'row', style: 'margin-top:10px' },
      el('button', { class: 'btn primary', onclick: act('/api/clips/keep', r => `保存しました：${r.name}`) }, '💾 保存する'),
      el('button', { class: 'btn danger', onclick: act('/api/clips/discard', () => '消しました') }, '🗑 保存しない（消す）'),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn', onclick: guard(async () => { S.clips = await api('/api/clips/review', { method: 'POST', body: { open: false } }); renderClipReview(); toast('「📡 ライブ」の「ギフト演出の録画」からあとで確認できます'); }) }, 'あとで決める')));
  const wrap = el('div', { id: 'clipReview' }, box);
  if (old) old.replaceWith(wrap); else document.body.append(wrap);
}

// =====================================================================
// ライブ
// =====================================================================
function renderLive() {
  main.append(
    pageTitle('ライブ', 'live'),
    el('div', { class: 'card', id: 'conn' }),
    el('div', { class: 'card' }, el('div', { id: 'stats', class: 'stats' }),
      el('div', { class: 'row small muted', style: 'margin-top:6px' }, el('span', { class: 'grow' }, '項目はドラッグで並べ替えられます'),
        el('button', { id: 'statsReset', class: 'btn small', style: 'display:none', onclick: () => { saveStatOrder(null); renderStats(); } }, '元の並びに戻す'))),
    el('div', { class: 'grid2' },
      el('div', {},
        el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, '最近の反応'),
          select({ '': 'すべて', gift: 'ギフト', like: 'いいね', follow: 'フォロー', share: 'シェア', chat: 'コメント', emote: 'スタンプ', member: '入室', changed: '✏️ 名前などが変わった人' }, S.feedFilter, e => { S.feedFilter = e.target.value; renderFeed(); })),
        el('div', { id: 'feed', class: 'feed' })),
        randomCard(null, true),
        recorderCard()),
      el('div', {},
        el('div', { class: 'card' }, el('h2', {}, '目標', el('span', { class: 'small muted', style: 'margin-left:8px;font-weight:normal' }, accountLabel(S.settings.account) + ' 用')), el('div', { id: 'liveGoals' })),
        el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, '🎄 季節の演出'), decoRankButton()),
          el('div', { class: 'small muted' }, '配信画面の季節の演出に、いま飾られているギフトの順位（誰が何個・何Pt）を出し入れします')),
        el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, 'この配信のランキング'),
          select({ coins: 'コイン', likes: 'いいね' }, S.rankBy, e => { S.rankBy = e.target.value; renderLiveRanking(); })), el('div', { id: 'liveRanking' })),
        testPanel(),
        el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, 'アクションの記録'), el('span', { id: 'queue', class: 'small muted' }),
          el('button', { class: 'btn small', onclick: guard(async () => { await api('/api/queue/clear', { method: 'POST' }); toast('順番待ちを空にしました'); }) }, '待ちを消す')),
        el('div', { id: 'logs', class: 'logs' })))));
  renderConn(); renderStats(); renderFeed(); renderLiveGoals(); renderLiveRanking(); renderLogs();
}

function renderLiveRanking() {
  const box = $('#liveRanking'); if (!box) return;
  const by = S.rankBy, list = (S.ranking?.[by] ?? []).slice(0, 10);
  if (!list.length) { box.replaceChildren(el('div', { class: 'muted small' }, by === 'coins' ? 'ギフトが届くとここに並びます' : 'いいねが届くとここに並びます')); return; }
  box.replaceChildren(el('table', {}, list.map((r, i) => el('tr', {},
    el('td', { style: 'width:28px' }, el('b', {}, i + 1)), el('td', { style: 'width:36px' }, avatar(r.avatar)), el('td', {}, nm(r.nickname, r.handle)),
    el('td', { class: 'num' }, by === 'coins' ? `${fmt(r.coins)}コイン` : `${fmt(r.likes)}いいね`)))));
}

function renderConn() {
  const c = $('#conn'); if (!c) return;
  const st = S.status.state ?? 'idle', busy = ['connecting', 'live', 'reconnecting'].includes(st);
  const input = el('input', { type: 'text', placeholder: '例: your_tiktok_id', value: S.settings.account ?? '', disabled: busy, style: 'width:240px', onkeydown: e => { if (e.key === 'Enter') doConnect(); } });
  const doConnect = guard(async () => { await api('/api/connect', { method: 'POST', body: { user: input.value } }); S.settings.account = input.value.trim().replace(/^@/, ''); });
  const session = S.status.session;
  c.replaceChildren(
    el('div', { class: 'row' },
      el('span', { class: 'muted' }, '@'), input,
      busy ? el('button', { class: 'btn danger', onclick: guard(() => api('/api/disconnect', { method: 'POST' })) }, '切断')
        : el('button', { class: 'btn primary', onclick: doConnect }, '接続'),
      el('span', { class: 'pill ' + st }, STATE_NAME[st]),
      el('span', { class: 'muted grow' }, S.status.message ?? ''),
      session ? el('span', { class: 'small muted' }, session.mode === 'test' ? el('span', { class: 'tag test' }, 'テスト記録中') : `記録開始 ${dateTime(session.started)}`) : null,
      session?.mode === 'test' ? el('button', { class: 'btn small', onclick: guard(() => api('/api/test-session/end', { method: 'POST' })) }, 'テストを終了') : null),
    S.status.roomTitle ? el('div', { class: 'small muted', style: 'margin-top:6px' }, '配信タイトル：', S.status.roomTitle) : null,
    st === 'idle' && !S.settings.account ? hint('TikTokのユーザーID（@の後ろ）を入れて、配信を始めてから「接続」を押します。', 'start') : null,
  );
}

// ライブ画面の数字の並び。ドラッグで並べ替えられ、並びはこのPC（このブラウザ）に覚えておく
const STAT_DEFS = [['coins', 'コイン', true], ['gifts', 'ギフト'], ['likes', 'いいね', true], ['follows', 'フォロー'], ['shares', 'シェア'], ['comments', 'コメント'], ['joins', '入室'], ['newcomers', '初見'], ['gifters', 'ギフトした人'], ['viewers', '同時視聴']];
const STAT_KEY = 'temalive.statOrder';
function statOrder() {
  let o = null; try { o = JSON.parse(localStorage.getItem(STAT_KEY)); } catch { /* 壊れていたら元の並び */ }
  o = Array.isArray(o) ? o.filter((k, i) => STAT_DEFS.some(d => d[0] === k) && o.indexOf(k) === i) : [];
  for (const [k] of STAT_DEFS) if (!o.includes(k)) o.push(k);
  return o;
}
function saveStatOrder(o) { try { if (o) localStorage.setItem(STAT_KEY, JSON.stringify(o)); else localStorage.removeItem(STAT_KEY); } catch { /* 保存できなくても並べ替えは効く */ } }
let statDrag = null;
function renderStats() {
  const s = $('#stats'); if (!s) return;
  const c = S.counters, order = statOrder();
  // 並びが変わったときだけ作り直す（数字が増えるたびに作り直すと、ドラッグが途切れる）
  if ([...s.children].map(x => x.dataset.key).join(',') !== order.join(',')) {
    s.replaceChildren(...order.map(key => {
      const [, label, hl] = STAT_DEFS.find(d => d[0] === key);
      return el('div', {
        class: 'stat' + (hl ? ' hl' : ''), draggable: 'true', 'data-key': key,
        ondragstart: e => { statDrag = key; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); e.currentTarget.classList.add('dragging'); },
        ondragend: e => { statDrag = null; e.currentTarget.classList.remove('dragging'); for (const x of s.children) x.classList.remove('dropBefore', 'dropAfter'); },
        ondragover: e => {
          if (!statDrag || statDrag === key) return;
          e.preventDefault(); e.dataTransfer.dropEffect = 'move';
          const r = e.currentTarget.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
          for (const x of s.children) x.classList.remove('dropBefore', 'dropAfter');
          e.currentTarget.classList.add(after ? 'dropAfter' : 'dropBefore');
        },
        ondragleave: e => e.currentTarget.classList.remove('dropBefore', 'dropAfter'),
        ondrop: e => {
          e.preventDefault();
          if (!statDrag || statDrag === key) return;
          const r = e.currentTarget.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
          const o = statOrder().filter(k => k !== statDrag);
          o.splice(o.indexOf(key) + (after ? 1 : 0), 0, statDrag);
          saveStatOrder(o); statDrag = null; renderStats(); renderStatsReset();
        },
      }, el('div', { class: 'k' }, label), el('div', { class: 'v' }));
    }));
  }
  for (const tile of s.children) tile.querySelector('.v').textContent = fmt(c[tile.dataset.key] ?? 0);
  renderStatsReset();
}
// 並べ替えたときだけ「元の並びに戻す」を出す
function renderStatsReset() {
  const b = $('#statsReset'); if (!b) return;
  const custom = statOrder().join(',') !== STAT_DEFS.map(d => d[0]).join(',');
  b.style.display = custom ? '' : 'none';
}

function feedItem(e) {
  let what = '', val = '';
  if (e.type === 'gift') { what = `${gname(e.giftId ?? e.gift_id, e.giftName)} ×${fmt(e.count)}`; val = `${fmt(e.coins)}コイン`; }
  else if (e.type === 'like') { what = `いいね ×${fmt(e.count)}`; }
  else if (e.type === 'chat') what = e.emotes?.length ? [e.comment ?? '', ' ', ...e.emotes.map(m => stampImg(m)), sceneTag(e.emotes[0].scene)] : e.comment ?? '';
  else if (e.type === 'emote') what = [...(e.emotes ?? []).map(m => stampImg(m, 28)), ' ', sceneTag(e.emotes?.[0]?.scene)];
  else what = { follow: 'フォローしました', share: '配信をシェアしました', member: '入室しました' }[e.type] ?? e.type;
  return el('div', { class: 'item' }, el('span', { class: 'time' }, time(e.at)), el('span', { class: 'ico' }, ICON[e.type] ?? '・'),
    el('span', {}, e.visitor ? el('span', { class: 'tag visitor ' + e.visitor.type, style: 'margin-right:6px' }, VISITOR_LABEL[e.visitor.type](e.visitor)) : null,
      el('span', { class: 'who' }, nm(e.nickname, e.handle), ' '), changeTags(e.changes), el('span', { class: 'what' }, what), e.excluded ? el('span', { class: 'tag', style: 'margin-left:6px', title: '「⚙ 設定」の「集計から外すギフト」に当たるため、コイン・個数に数えていません' }, '集計外') : null, e.test ? el('span', { class: 'tag test', style: 'margin-left:6px' }, 'テスト') : null),
    el('span', { class: 'val' }, val, e.type === 'gift' && e.id ? randomSwitch(e) : null));
}
// ギフトの記録ごとの「🎲 ランダム」スイッチ。オンにすると「ランダムギフトの結果」にメモ欄が出る
function randomSwitch(e) {
  const on = (e.random ?? 0) > 0;
  const b = el('button', { class: 'rnd' + (on ? ' on' : ''), 'data-ev': e.id, title: on ? 'ランダムギフトの印を外す' : 'ランダムギフトとして結果をメモする' }, '🎲');
  b.onclick = guard(async () => { await api(`/api/events/${e.id}/random`, { method: 'POST', body: { random: !b.classList.contains('on') } }); });
  return el('span', { class: 'rndwrap' }, on && e.memo ? el('span', { class: 'rndmemo', title: e.memo }, e.memo) : null, b);
}
function randomCard(sessionId, live) {
  const list = el('div', { class: 'rlist' }, el('div', { class: 'muted small' }, '読み込み中…'));
  const card = el('div', { class: 'card randomCard' }, el('h2', {}, '🎲 ランダムギフトの結果'),
    hint('ランダムギフトで何が出たかをメモできます。', 'random'),
    list);
  const rows = new Map();
  const empty = () => { if (!rows.size) list.replaceChildren(el('div', { class: 'muted small' }, 'まだありません')); };
  card._live = live;
  card._upsert = row => {
    const old = rows.get(row.id);
    if (!(row.random > 0)) { if (old) { old.remove(); rows.delete(row.id); empty(); } return; }
    if (old) {
      const inp = old.querySelector('input');
      if (document.activeElement !== inp) inp.value = row.memo ?? '';
      old.querySelector('.tag').textContent = row.random === 1 ? '自動で判別' : '手で指定';
      return;
    }
    if (!rows.size) list.replaceChildren();
    const memo = el('input', { type: 'text', value: row.memo ?? '', placeholder: '結果（例：何が出たか）', maxlength: 300, style: 'flex:1;min-width:160px' });
    const save = guard(async () => { if (memo.value.trim() === (memo.dataset.saved ?? '')) return; const r = await api(`/api/events/${row.id}/random`, { method: 'POST', body: { memo: memo.value } }); memo.dataset.saved = r.memo ?? ''; toast('メモを保存しました'); });
    memo.dataset.saved = row.memo ?? '';
    memo.onchange = save; memo.onkeydown = ev => { if (ev.key === 'Enter') memo.blur(); };
    const off = el('button', { class: 'btn small', title: 'ランダムギフトの印を外す（メモは残ります）', onclick: guard(async () => { await api(`/api/events/${row.id}/random`, { method: 'POST', body: { random: false } }); }) }, '外す');
    const item = el('div', { class: 'rrow' }, el('span', { class: 'time' }, time(row.at)),
      el('span', { class: 'who' }, nm(row.nickname, row.handle)), el('span', {}, `${gname(row.giftId, row.giftLabel ?? row.giftName)} ×${fmt(row.count)}`),
      el('span', { class: 'tag' }, row.random === 1 ? '自動で判別' : '手で指定'), memo, off);
    rows.set(row.id, item); list.prepend(item);
  };
  api('/api/random' + (sessionId ? '?session=' + encodeURIComponent(sessionId) : '')).then(d => {
    card._session = d.sessionId; list.replaceChildren(); rows.clear();
    for (const r of d.rows.slice().reverse()) card._upsert(r);
    empty();
  }).catch(() => { list.replaceChildren(el('div', { class: 'muted small' }, '読み込めませんでした')); });
  return card;
}
function applyRandom(row) {
  for (const v of S.recent) if (v.id === row.id) Object.assign(v, { random: row.random, memo: row.memo });
  for (const c of document.querySelectorAll('.randomCard')) if (c._session === row.session || (c._live && !c._session)) c._upsert(row);
  // 履歴の一覧などに出ている 🎲 も合わせる
  for (const b of document.querySelectorAll(`.rnd[data-ev="${row.id}"]`)) { const w = b.parentElement; w.replaceWith(randomSwitch({ ...row, type: 'gift' })); }
  if (S.tab === 'live') renderFeed();
}
// 同じ人のいいねは1行にまとめる（回数はサーバーで足し済み）。いいねの行は20行まで
function addRecent(e) {
  if (e.type === 'like' && e.userId) { const i = S.recent.findIndex(v => v.type === 'like' && v.userId === e.userId && (e.at ?? 0) - (v.at ?? 0) <= 5 * 60 * 1000); if (i >= 0) S.recent.splice(i, 1); }
  S.recent.unshift(e);
  let likes = 0;
  for (let k = 0; k < S.recent.length; k++) if (S.recent[k].type === 'like' && ++likes > 20) S.recent.splice(k--, 1);
  if (S.recent.length > 100) S.recent.length = 100;
}
function renderFeed() {
  const f = $('#feed'); if (!f) return;
  const list = S.recent.filter(e => !S.feedFilter || e.type === S.feedFilter || (S.feedFilter === 'changed' && e.changes?.length)).slice(0, 100);
  f.replaceChildren(...(list.length ? list.map(feedItem) : [el('div', { class: 'empty' }, '接続すると、ここにギフト・いいね・コメントなどが流れます')]));
}

const goalResetText = g => g.scope === 'total' ? `「${g.title}」を0からやり直しますか？\n（これまでの配信で数えた分も0になり、いまから数え直します）` : `「${g.title}」を0からやり直しますか？`;
function goalAdjust(id, body) { return guard(() => api(`/api/goals/${id}/adjust`, { method: 'POST', body })); }
function renderLiveGoals() {
  const g = $('#liveGoals'); if (!g) return;
  if (!S.goals.length) { g.replaceChildren(el('div', { class: 'muted small' }, '目標はまだありません。「🎯 目標」から追加できます。')); return; }
  g.replaceChildren(...S.goals.map(goal => {
    const p = goal.progress;
    return el('div', { class: 'goal' },
      el('div', { class: 'row' }, el('b', { class: 'grow' }, goal.title, p.reached && goal.mode === 'once' ? ' 🎉' : ''), el('span', { class: 'small' }, `${fmt(p.current)} / ${fmt(p.target)}`)),
      el('div', { class: 'bar' }, el('div', { style: `width:${p.pct}%` })),
      el('div', { class: 'row' },
        ...[-10, -1, 1, 10].map(d => el('button', { class: 'btn small', onclick: goalAdjust(goal.id, { delta: d }) }, d > 0 ? `+${d}` : String(d))),
        el('button', { class: 'btn small', onclick: () => { if (confirm(goalResetText(goal))) goalAdjust(goal.id, { reset: true })(); } }, 'リセット'),
        goal.mode === 'step' && p.level ? el('span', { class: 'small muted' }, `${p.level}回達成`) : null,
        goal.scope === 'total' ? el('span', { class: 'tag', title: 'リセットするまで、配信をまたいで数え続けます' }, '配信をまたいで') : null));
  }));
}

function renderLogs() {
  const l = $('#logs'); if (!l) return;
  $('#queue').textContent = S.queue ? `順番待ち ${S.queue}件` : '';
  l.replaceChildren(...(S.logs.length ? S.logs.slice(0, 50).map(x => el('div', { class: x.level }, `${time(x.at)}  ${x.message}`)) : [el('div', { class: 'muted' }, 'トリガーの実行やエラーがここに出ます')]));
}

function testPanel() {
  const giftName = el('input', { type: 'text', value: 'バラ', style: 'width:110px' });
  const coins = el('input', { type: 'number', value: 1, min: 0, style: 'width:80px' });
  const count = el('input', { type: 'number', value: 1, min: 1, style: 'width:70px' });
  const nick = el('input', { type: 'text', placeholder: '名前（空ならランダム）', style: 'width:170px' });
  const comment = el('input', { type: 'text', value: 'こんにちは！', style: 'width:170px' });
  const likeN = el('input', { type: 'number', value: 50, min: 1, style: 'width:80px' });
  const visitor = select({ '': '来訪：自動（はじめての送り主は初見）', new: '来訪：初見として送る', returning: '来訪：久しぶりとして送る', regular: '来訪：常連として送る' }, '', () => {});
  const send = body => guard(async () => { await api('/api/test-event', { method: 'POST', body: { nickname: nick.value || undefined, visitorType: visitor.value || undefined, ...body } }); });
  return el('details', { class: 'card' }, el('summary', {}, '🧪 テスト送信（配信なしでトリガー・目標を試す）'),
    hint('テストの分は配信の集計に入りません。', 'live'),
    el('div', { class: 'row', style: 'margin:8px 0' }, '送り主', nick, visitor),
    el('div', { class: 'row', style: 'margin:8px 0' }, 'ギフト', giftName, '単価', coins, '個数', count,
      el('button', { class: 'btn', onclick: () => send({ type: 'gift', giftName: giftName.value, coins: coins.value, count: count.value })() }, '🎁 送る')),
    el('div', { class: 'row', style: 'margin:8px 0' }, 'いいね', likeN, el('button', { class: 'btn', onclick: () => send({ type: 'like', count: likeN.value })() }, '❤️ 送る'),
      el('button', { class: 'btn', onclick: send({ type: 'follow' }) }, '➕ フォロー'),
      el('button', { class: 'btn', onclick: send({ type: 'share' }) }, '🔁 シェア'),
      el('button', { class: 'btn', onclick: send({ type: 'member' }) }, '👋 入室')),
    el('div', { class: 'row', style: 'margin:8px 0' }, 'コメント', comment, el('button', { class: 'btn', onclick: () => send({ type: 'chat', comment: comment.value })() }, '💬 送る')));
}

// =====================================================================
// 目標
// =====================================================================
let goalEditor = null;
async function saveGoals(list) { S.goals = (await api('/api/goals', { method: 'PUT', body: { goals: list } })).map(g => ({ ...g, progress: S.goals.find(x => x.id === g.id)?.progress ?? { current: 0, target: g.target, pct: 0 } })); }
const plainGoals = () => S.goals.map(({ progress, ...g }) => g);

const accountLabel = a => (a ? '@' + a : '（ID未設定）');
/** 目標・トリガーは「どのアカウント用か」を切り替えて編集する。配信に接続中はそのアカウントに固定 */
function profileBar(kind) {
  const bar = el('div', { class: 'card', style: 'padding:10px 14px' }, el('div', { class: 'small muted' }, '読み込み中…'));
  const busy = ['connecting', 'live', 'reconnecting'].includes(S.status.state);
  api('/api/profiles').then(list => {
    const cur = S.settings.account ?? '';
    const sw = el('select', { disabled: busy }, list.map(p => el('option', { value: p.account, selected: p.account === cur }, `${accountLabel(p.account)}（目標${p.goals}・トリガー${p.triggers}）`)),
      el('option', { value: '__new' }, '＋ 別のアカウントを追加…'));
    sw.onchange = guard(async () => {
      let acc = sw.value;
      if (acc === '__new') { acc = (prompt('TikTokのID（@の後ろ）を入れてください') ?? '').trim().replace(/^@/, ''); if (!acc) { sw.value = cur; return; } }
      await api('/api/profile', { method: 'POST', body: { account: acc } });
      toast(`${accountLabel(acc)} の${kind}に切り替えました`);
    });
    const others = list.filter(p => p.account !== cur && (p.goals || p.triggers));
    const copySel = others.length ? el('select', {}, el('option', { value: '' }, '別のアカウントから写す…'), others.map(p => el('option', { value: p.account }, `${accountLabel(p.account)}（目標${p.goals}・トリガー${p.triggers}）`))) : null;
    if (copySel) copySel.onchange = guard(async () => {
      const from = copySel.value; copySel.value = '';
      if (!from || !confirm(`${accountLabel(from)} の目標とトリガーを、${accountLabel(cur)} に写しますか？（今あるものは残り、同じものは上書きされます）`)) return;
      const r = await api('/api/profile/copy', { method: 'POST', body: { from } });
      await load(); toast(`写しました：目標 ${r.goals}件・トリガー ${r.triggers}件`);
    });
    bar.replaceChildren(el('div', { class: 'row' }, el('b', {}, 'アカウント'), sw, el('span', { class: 'grow' }), copySel),
      el('div', { class: 'small muted', style: 'margin-top:6px' }, busy
        ? `配信に接続している間は、接続中のアカウント（${accountLabel(cur)}）の${kind}が使われます。切り替えは切断してからできます。`
        : `目標とトリガーはアカウントごとに別々に保存されます。「📡 ライブ」で接続したアカウントの${kind}が自動で使われます。`));
  }).catch(e => bar.replaceChildren(el('div', { class: 'small', style: 'color:var(--err)' }, e.message)));
  return bar;
}

function renderGoals() {
  main.replaceChildren(pageTitle('目標', 'goals'), profileBar('目標'));
  main.append(hint('URLをOBSのブラウザソースに貼ると、配信画面に目標バーが出ます。', 'goals',
    el('div', { class: 'row', style: 'margin-top:6px' }, 'すべての目標をまとめて表示：', el('span', { class: 'code' }, origin() + '/overlay/goal'), el('button', { class: 'btn small', onclick: () => copy(origin() + '/overlay/goal') }, 'コピー'))));
  if (goalEditor) { main.append(goalEditorCard()); return; }
  main.append(el('div', { class: 'row', style: 'margin-bottom:12px' }, el('button', { class: 'btn primary', onclick: () => { goalEditor = { id: uid(), title: 'いいね目標', metric: 'likes', target: 1000, mode: 'step', step: 1000, gift: '', scope: 'session', style: {}, isNew: true }; renderGoals(); } }, '＋ 目標を追加')));
  if (!S.goals.length) main.append(el('div', { class: 'empty card' }, 'まだ目標がありません'));
  for (const g of S.goals) {
    const url = `${origin()}/overlay/goal?id=${g.id}`;
    const p = g.progress ?? { current: 0, target: g.target, pct: 0 };
    main.append(el('div', { class: 'card' },
      el('div', { class: 'row' }, el('h2', { class: 'grow' }, g.title), el('span', { class: 'tag' }, S.meta.goalMetrics?.[g.metric] ?? g.metric), el('span', { class: 'tag' }, g.mode === 'step' ? `達成ごとに +${fmt(g.step)}` : '達成で完了'),
        el('span', { class: 'tag' }, g.scope === 'total' ? '配信をまたいで（リセットまで）' : 'この配信だけ'),
        el('button', { class: 'btn small', onclick: () => { goalEditor = clone(g); renderGoals(); } }, '編集'),
        el('button', { class: 'btn small danger', onclick: guard(async () => { if (!confirm(`目標「${g.title}」を削除しますか？`)) return; await saveGoals(plainGoals().filter(x => x.id !== g.id)); renderGoals(); }) }, '削除')),
      el('div', { class: 'row small' }, `${fmt(p.current)} / ${fmt(p.target)}（${p.pct}%）`),
      el('div', { class: 'bar' }, el('div', { style: `width:${p.pct}%` })),
      el('div', { class: 'row small' }, 'OBS用URL：', el('span', { class: 'code' }, url), el('button', { class: 'btn small', onclick: () => copy(url) }, 'コピー'),
        el('button', { class: 'btn small', onclick: () => window.open(url, '_blank') }, 'プレビュー'))));
  }
}

function goalEditorCard() {
  const g = goalEditor; g.style ??= {};
  const set = (k, v) => { g[k] = v; };
  const bind = (k, type = 'text', attrs = {}) => el('input', { type, value: g[k] ?? '', ...attrs, oninput: e => set(k, type === 'number' ? Number(e.target.value) : e.target.value) });
  const sbind = (k, type, d) => el('input', { type, value: g.style[k] ?? d, oninput: e => { g.style[k] = type === 'number' ? Number(e.target.value) : e.target.value; } });
  const giftInput = bind('gift', 'text', { placeholder: '例: Rose, 5655' });
  const giftRow = el('div', { style: g.metric === 'gift' ? '' : 'display:none' }, field('ギフト名またはギフトID（カンマ区切りで複数）', el('div', { class: 'row' }, giftInput, giftPicker(giftInput)), 'TikTokからはギフト名がおもに英語で届きます（例：ローズ → Rose）。迷ったら右の一覧から選んでください'));
  const stepRow = el('div', { style: g.mode === 'step' ? '' : 'display:none' }, field('次の目標までの増加分', bind('step', 'number', { min: 1 })));
  return el('div', { class: 'card editor' }, el('h2', {}, g.isNew ? '目標を追加' : '目標を編集'),
    el('div', { class: 'formgrid' },
      field('タイトル', bind('title')),
      field('数えるもの', select(S.meta.goalMetrics ?? {}, g.metric, e => { g.metric = e.target.value; giftRow.style.display = g.metric === 'gift' ? '' : 'none'; })),
      field('目標値', bind('target', 'number', { min: 1 })),
      field('数える範囲', select({ session: 'この配信だけ（配信ごとに0から）', total: '配信をまたいで（リセットするまで数え続ける）' }, g.scope ?? 'session', e => { g.scope = e.target.value; }),
        '配信をまたぐときは、保存した時点から数え始めます'),
      field('達成したら', select({ once: '達成で完了（バーは満タンのまま）', step: '次の目標へ進む（自動で目標値を上げる）' }, g.mode, e => { g.mode = e.target.value; stepRow.style.display = g.mode === 'step' ? '' : 'none'; })),
      stepRow, giftRow),
    el('h3', {}, '表示（OBSのブラウザソース）'),
    el('div', { class: 'formgrid' },
      field('表示する文字', sbind('template', 'text', '{title} {current} / {target}'), '{title} {current} {target} {pct} {remaining} が使えます'),
      field('バーの色', sbind('bar', 'color', '#ff4f8b')), field('背景の色', sbind('bg', 'color', '#1d1a2b')), field('文字の色', sbind('text', 'color', '#ffffff')),
      field('幅（px）', sbind('width', 'number', 600))),
    hint('達成したときに音や演出を出すには「⚡ トリガー」で「目標の達成」を選びます。'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', onclick: guard(async () => { const { isNew, progress, ...clean } = g; const list = plainGoals(); const i = list.findIndex(x => x.id === clean.id); if (i >= 0) list[i] = clean; else list.push(clean); await saveGoals(list); goalEditor = null; toast('目標を保存しました'); renderGoals(); }) }, '保存'),
      el('button', { class: 'btn', onclick: () => { goalEditor = null; renderGoals(); } }, 'キャンセル')));
}

// =====================================================================
// トリガー
// =====================================================================
let triggerEditor = null;
const obsCache = { scenes: [], items: {}, inputs: [] };
async function saveTriggers(list) { S.triggers = await api('/api/triggers', { method: 'PUT', body: { triggers: list } }); }

function triggerSummary(t) {
  const e = S.meta.triggerEvents?.[t.event] ?? t.event;
  if (t.event === 'gift') return `${t.gift ? `ギフト「${t.gift}」` : 'すべてのギフト'}${t.minCoins ? `（単価${fmt(t.minCoins)}コイン以上）` : ''}${t.perCount ? ` ×個数分（最大${t.maxRepeat}回）` : ''}`;
  if (t.event === 'likes') return `いいね ${fmt(t.every)} 回ごと`;
  if (t.event === 'coins') return `コイン合計 ${fmt(t.every)} ごと`;
  if (t.event === 'comment') return `コメントに「${t.keyword}」${t.keywordMode === 'exact' ? '（完全一致）' : 'を含む'}`;
  if (t.event === 'welcome') return `${t.visitorTypes.map(v => ({ new: '初見', returning: '久しぶり', regular: '常連' })[v]).join('・') || '（区分なし）'}の人が${t.welcomeOnJoin === false ? '最初に反応した' : '来た'}とき`;
  if (t.event === 'goal') return `目標「${S.goals.find(g => g.id === t.goalId)?.title ?? 'どれか'}」を達成`;
  return e;
}

function renderTriggers() {
  main.replaceChildren(pageTitle('トリガー', 'triggers'), profileBar('トリガー'));
  if (triggerEditor) { main.append(triggerEditorCard()); return; }
  main.append(hint('「どの反応で」「何をするか」を決めます。', 'triggers'),
    el('div', { class: 'row', style: 'margin-bottom:12px' }, el('button', { class: 'btn primary', onclick: () => { triggerEditor = { id: uid(), name: '新しいトリガー', enabled: true, event: 'gift', gift: '', minCoins: 0, perCount: false, maxRepeat: 10, every: 100, keyword: '', keywordMode: 'contains', goalId: '', cooldown: 0, queue: true, actions: [{ type: 'obs_source', scene: '', source: '', duration: 0, restart: true }], isNew: true }; renderTriggers(); } }, '＋ トリガーを追加')));
  if (!S.triggers.length) main.append(el('div', { class: 'empty card' }, 'まだトリガーがありません'));
  for (const t of S.triggers) {
    main.append(el('div', { class: 'list-item' + (t.enabled ? '' : ' off') },
      switchEl(t.enabled, guard(async e => { await saveTriggers(S.triggers.map(x => (x.id === t.id ? { ...x, enabled: e.target.checked } : x))); renderTriggers(); })),
      el('div', { class: 'grow' }, el('b', {}, t.name), el('div', { class: 'small muted' }, '⚡ ', triggerSummary(t), ' → ', t.actions.map(a => S.meta.actionTypes?.[a.type]?.replace(/^.*?: /, '') ?? a.type).join(' / ') || '（動作なし）',
        t.cooldown ? `　⏱ ${t.cooldown}秒に1回まで` : '', t.queue ? '' : '　（順番待ちせず即実行）')),
      el('button', { class: 'btn small', onclick: guard(async () => { await api(`/api/triggers/${t.id}/test`, { method: 'POST' }); toast(`「${t.name}」をテスト実行しました`); }) }, '▶ テスト'),
      el('button', { class: 'btn small', onclick: () => { triggerEditor = clone(t); renderTriggers(); } }, '編集'),
      el('button', { class: 'btn small', onclick: guard(async () => { await saveTriggers([...S.triggers, { ...clone(t), id: uid(), name: t.name + ' のコピー' }]); renderTriggers(); }) }, '複製'),
      el('button', { class: 'btn small danger', onclick: guard(async () => { if (!confirm(`「${t.name}」を削除しますか？`)) return; await saveTriggers(S.triggers.filter(x => x.id !== t.id)); renderTriggers(); }) }, '削除')));
  }
}

async function loadObsLists() {
  obsCache.scenes = (await api('/api/obs/scenes')).scenes;
  obsCache.inputs = (await api('/api/obs/inputs')).inputs;
  obsCache.items = {};
  await Promise.all(obsCache.scenes.map(async s => { obsCache.items[s] = (await api('/api/obs/items?scene=' + encodeURIComponent(s))).items; }));
}

function triggerEditorCard() {
  const t = triggerEditor;
  const card = el('div', { class: 'card editor' });
  const draw = () => {
    const num = (k, attrs = {}) => el('input', { type: 'number', value: t[k], ...attrs, oninput: e => { t[k] = Number(e.target.value); } });
    const txt = (k, attrs = {}) => el('input', { type: 'text', value: t[k] ?? '', ...attrs, oninput: e => { t[k] = e.target.value; } });
    const chk = (k, label) => el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!t[k], onchange: e => { t[k] = e.target.checked; draw(); } }), label);
    const cond = [];
    if (t.event === 'gift') cond.push(
      (() => { const gi = txt('gift', { placeholder: '例: Rose, 5655' }); return field('ギフト名またはID（カンマ区切り、空=すべて）', el('div', { class: 'row' }, gi, giftPicker(gi)), 'TikTokからはギフト名がおもに英語で届きます（例：ローズ → Rose）。迷ったら右の一覧から選んでください'); })(),
      field('単価が何コイン以上で発動', num('minCoins', { min: 0 })),
      el('div', {}, chk('perCount', '個数の分だけくり返す'), t.perCount ? field('最大くり返し回数', num('maxRepeat', { min: 1, max: 100 })) : null));
    if (t.event === 'likes' || t.event === 'coins') cond.push(field(t.event === 'likes' ? '何いいねごと' : '何コインごと', num('every', { min: 1 })), field('一度に発動する最大回数', num('maxRepeat', { min: 1, max: 100 })));
    if (t.event === 'comment') cond.push(field('キーワード', txt('keyword', { placeholder: '例: !拍手' })), field('一致のしかた', select({ contains: '含む', exact: '完全一致' }, t.keywordMode, e => { t.keywordMode = e.target.value; })));
    if (t.event === 'welcome') {
      t.visitorTypes ??= ['new']; t.welcomeOnJoin ??= true;
      const toggle = v => e => { t.visitorTypes = e.target.checked ? [...new Set([...t.visitorTypes, v])] : t.visitorTypes.filter(x => x !== v); };
      const w = S.settings.welcome ?? { regularVisits: 5, returningDays: 14 };
      cond.push(el('div', {},
        el('div', { class: 'small muted', style: 'margin-bottom:4px' }, '1回の配信で1人につき1回だけ発動します'),
        el('div', { style: 'margin-bottom:6px' }, select({ join: '入室したときに歓迎する（見ているだけの人も含む）', active: 'コメント・いいね・ギフトなどをしたときに歓迎する' }, t.welcomeOnJoin ? 'join' : 'active', e => { t.welcomeOnJoin = e.target.value === 'join'; })),
        ...[['new', '🌱 初見（今までの配信の記録に無い人）'], ['returning', `👋 久しぶり（${w.returningDays}日以上来ていなかった人）`], ['regular', `⭐ 常連（過去${w.regularVisits}回以上来た人）`]]
          .map(([v, label]) => el('div', {}, el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: t.visitorTypes.includes(v), onchange: toggle(v) }), label))),
        el('div', { class: 'small muted', style: 'margin-top:4px' }, '日数・回数は「⚙ 設定」で変えられます。アプリを使い始めたばかりの頃は、みんな「初見」になります')));
    }
    if (t.event === 'goal') cond.push(field('対象の目標', select({ '': 'どの目標でも', ...Object.fromEntries(S.goals.map(g => [g.id, g.title])) }, t.goalId, e => { t.goalId = e.target.value; })));

    const scenesList = el('datalist', { id: 'dl-scenes' }, obsCache.scenes.map(s => el('option', { value: s })));
    const inputsList = el('datalist', { id: 'dl-inputs' }, obsCache.inputs.map(i => el('option', { value: i.name })));
    const mediaList = el('datalist', { id: 'dl-media' });
    api('/api/media').then(r => mediaList.replaceChildren(...r.files.map(f => el('option', { value: f.name })))).catch(() => {});

    const actionEl = (a, i) => {
      const upd = (k, v) => { a[k] = v; };
      const at = (k, type = 'text', attrs = {}) => el('input', { type, value: a[k] ?? '', ...attrs, oninput: e => upd(k, type === 'number' ? Number(e.target.value) : e.target.value) });
      const sceneInput = at('scene', 'text', { list: 'dl-scenes', placeholder: 'シーン名' });
      const itemsId = 'dl-items-' + i;
      const itemsList = el('datalist', { id: itemsId }, (obsCache.items[a.scene] ?? []).map(x => el('option', { value: x.source })));
      sceneInput.addEventListener('change', () => itemsList.replaceChildren(...(obsCache.items[a.scene] ?? []).map(x => el('option', { value: x.source }))));
      const body = [];
      if (a.type === 'obs_source') body.push(field('シーン', sceneInput), field('ソース（SE・動画など）', at('source', 'text', { list: itemsId, placeholder: 'ソース名' })), itemsList,
        field('表示する秒数（0=動画・音声の長さに合わせる）', at('duration', 'number', { min: 0, step: 0.5 })),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: a.restart !== false, onchange: e => upd('restart', e.target.checked) }), '最初から再生する'));
      if (a.type === 'obs_scene') body.push(field('切り替え先のシーン', sceneInput), field('○秒後に元のシーンへ戻す（0=戻さない）', at('returnAfter', 'number', { min: 0 })));
      if (a.type === 'obs_media') body.push(field('メディアソース', at('source', 'text', { list: 'dl-inputs', placeholder: 'ソース名' })));
      if (a.type === 'overlay_media') body.push(field('ファイル（「🎵 素材ファイル」に追加したもの）', at('file', 'text', { list: 'dl-media', placeholder: 'ファイル名' })),
        field('音量（0〜1）', at('volume', 'number', { min: 0, max: 1, step: 0.1 })), field('再生する秒数（0=最後まで）', at('duration', 'number', { min: 0 })));
      if (a.type === 'overlay_text') body.push(field('メッセージ', at('template', 'text'), '{nickname} {gift} {count} {coins} {comment} {likes} {goal} {visitor}（初見・常連など） {visits}（何回目の来訪か） {daysAway}（何日ぶりか） が使えます'), field('表示する秒数', at('duration', 'number', { min: 1, max: 60 })));
      if (a.type === 'wait') body.push(field('待つ秒数', at('seconds', 'number', { min: 0, step: 0.5 })));
      return el('div', { class: 'action' },
        el('div', { class: 'row', style: 'margin-bottom:8px' }, el('b', {}, `${i + 1}.`),
          select(S.meta.actionTypes ?? {}, a.type, e => { t.actions[i] = { type: e.target.value }; draw(); }),
          el('span', { class: 'grow' }),
          a.type !== 'wait' ? el('label', { class: 'check small' }, el('input', { type: 'checkbox', checked: !!a.waitDone, onchange: e => upd('waitDone', e.target.checked) }), '終わるまで次の動作を待つ') : null,
          el('button', { class: 'btn small', disabled: i === 0, onclick: () => { [t.actions[i - 1], t.actions[i]] = [t.actions[i], t.actions[i - 1]]; draw(); } }, '↑'),
          el('button', { class: 'btn small danger', onclick: () => { t.actions.splice(i, 1); draw(); } }, '削除')),
        el('div', { class: 'formgrid' }, body));
    };

    card.replaceChildren(scenesList, inputsList, mediaList,
      el('h2', {}, t.isNew ? 'トリガーを追加' : 'トリガーを編集'),
      el('div', { class: 'formgrid' },
        field('名前', txt('name')),
        field('きっかけ', select(S.meta.triggerEvents ?? {}, t.event, e => { t.event = e.target.value; draw(); })),
        field('連続発動の制限（秒、0=制限なし）', num('cooldown', { min: 0 })),
        el('div', {}, chk('queue', '他のアクションが終わるまで順番待ちする'), el('div', { class: 'small muted' }, 'オフにすると重なっても即座に実行します'))),
      cond.length ? el('div', { class: 'formgrid' }, cond) : null,
      el('div', { class: 'row', style: 'margin:12px 0 8px' }, el('h2', { class: 'grow', style: 'margin:0' }, '実行する動作'),
        el('span', { class: 'small muted' }, S.obs.state === 'connected' ? `OBS: シーン${obsCache.scenes.length}件を読み込み済み` : 'OBS未接続（名前を手入力しても保存できます）'),
        el('button', { class: 'btn small', disabled: S.obs.state !== 'connected', onclick: guard(async () => { await loadObsLists(); draw(); toast('OBSのシーン・ソースを読み込みました'); }) }, 'OBSから読み込む')),
      t.actions.map(actionEl),
      el('button', { class: 'btn', onclick: () => { t.actions.push({ type: 'obs_source', restart: true, duration: 0 }); draw(); } }, '＋ 動作を追加'),
      el('div', { class: 'row', style: 'margin-top:14px' },
        el('button', { class: 'btn primary', onclick: guard(async () => { const { isNew, ...clean } = t; const list = clone(S.triggers); const i = list.findIndex(x => x.id === clean.id); if (i >= 0) list[i] = clean; else list.push(clean); await saveTriggers(list); triggerEditor = null; toast('トリガーを保存しました'); renderTriggers(); }) }, '保存'),
        el('button', { class: 'btn', onclick: guard(async () => { const { isNew, ...clean } = t; const list = clone(S.triggers); const i = list.findIndex(x => x.id === clean.id); if (i >= 0) list[i] = clean; else list.push(clean); await saveTriggers(list); t.isNew = false; await api(`/api/triggers/${t.id}/test`, { method: 'POST' }); toast('保存してテスト実行しました'); }) }, '保存してテスト'),
        el('button', { class: 'btn', onclick: () => { triggerEditor = null; renderTriggers(); } }, 'キャンセル')));
  };
  if (S.obs.state === 'connected' && !obsCache.scenes.length) loadObsLists().then(draw).catch(() => {});
  draw();
  return card;
}

// =====================================================================
// 素材ファイル
// =====================================================================
async function renderMedia() {
  viewNo++;
  const alertsUrl = origin() + '/overlay/alerts';
  const fileInput = el('input', { type: 'file', multiple: true, accept: 'audio/*,video/mp4,video/webm,image/gif,image/png,image/webp,image/jpeg', style: 'display:none', onchange: guard(async e => {
    for (const f of e.target.files) { toast(`アップロード中：${f.name}`); await api('/api/media?name=' + encodeURIComponent(f.name), { method: 'POST', raw: f }); }
    toast('追加しました'); if (S.tab === 'media') renderMedia();
  }) });
  const list = el('div');
  main.replaceChildren(pageTitle('素材ファイル', 'media'),
    hint('ここに入れた音声・動画・画像を、下のURLのアラート画面で出せます（幅1920・高さ1080）。', 'media',
      el('div', { class: 'row', style: 'margin-top:6px' }, el('span', { class: 'code' }, alertsUrl), el('button', { class: 'btn small', onclick: () => copy(alertsUrl) }, 'コピー'), el('button', { class: 'btn small', onclick: () => window.open(alertsUrl, '_blank') }, 'プレビュー'))),
    el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, 'ファイル一覧'), fileInput,
      window.livedeck ? el('button', { class: 'btn', onclick: () => window.livedeck.openMediaFolder() }, 'フォルダを開く') : null,
      el('button', { class: 'btn primary', onclick: () => fileInput.click() }, '＋ ファイルを追加')),
      el('div', { class: 'small muted' }, '対応形式：mp3 / wav / ogg / m4a / mp4 / webm / gif / png / webp / jpg（1ファイル300MBまで）'), list));
  const { files } = await api('/api/media');
  list.replaceChildren(...(files.length ? [el('table', {}, el('tr', {}, el('th', {}, '名前'), el('th', { class: 'num' }, 'サイズ'), el('th', {}, '確認'), el('th', {})),
    files.map(f => {
      const url = '/media/' + encodeURIComponent(f.name);
      const isVideo = /\.(mp4|webm)$/i.test(f.name), isImg = /\.(gif|png|webp|jpe?g)$/i.test(f.name);
      return el('tr', {}, el('td', {}, f.name), el('td', { class: 'num' }, `${(f.size / 1048576).toFixed(1)} MB`),
        el('td', {}, isImg ? el('img', { src: url, style: 'max-height:40px' }) : el(isVideo ? 'video' : 'audio', { src: url, controls: true, preload: 'none', style: isVideo ? 'max-height:60px' : 'height:32px' })),
        el('td', { class: 'num' }, el('button', { class: 'btn small danger', onclick: guard(async () => { if (!confirm(`${f.name} を削除しますか？`)) return; await api('/api/media?name=' + encodeURIComponent(f.name), { method: 'DELETE' }); renderMedia(); }) }, '削除')));
    }))] : [el('div', { class: 'empty' }, 'まだファイルがありません')]));
}

// =====================================================================
// 配信履歴
// =====================================================================
let historyMode = 'live';
let historyAccount = '';
async function renderHistory() {
  viewNo++;
  main.replaceChildren(pageTitle('配信履歴', 'history'));
  const box = el('div', { class: 'card' });
  const accSel = el('select', { onchange: e => { historyAccount = e.target.value; renderHistory(); } }, el('option', { value: '' }, 'すべてのアカウント'));
  main.append(el('div', { class: 'row', style: 'margin-bottom:12px' }, select({ live: '配信の記録', test: 'テストの記録', '': 'すべて' }, historyMode, e => { historyMode = e.target.value; renderHistory(); }), accSel), box);
  api('/api/accounts').then(list => accSel.append((list.accounts ?? list).map(a => el('option', { value: a.account, selected: a.account === historyAccount }, '@' + a.account)))).catch(() => {});
  const { sessions } = await api('/api/sessions?' + new URLSearchParams({ mode: historyMode, account: historyAccount }));
  if (!sessions.length) { box.append(el('div', { class: 'empty' }, 'まだ記録がありません。配信に接続すると自動で記録されます。')); return; }
  box.append(el('table', {},
    el('tr', {}, ['開始', 'アカウント / メモ', '長さ'].map(h => el('th', {}, h)), ['コイン', 'ギフト', 'いいね', 'フォロー', 'コメント', 'ギフトした人', '最大視聴'].map(h => el('th', { class: 'num' }, h))),
    sessions.map(s => el('tr', { class: 'click', onclick: () => renderSession(s.id) },
      el('td', {}, dateTime(s.started), s.ended ? '' : el('span', { class: 'tag', style: 'margin-left:6px' }, '記録中')),
      el('td', {}, s.mode === 'test' ? el('span', { class: 'tag test' }, 'テスト') : '@' + s.account, s.title ? el('div', { class: 'small muted' }, s.title) : null),
      el('td', {}, duration(s.started, s.ended)),
      [s.coins, s.gifts, s.likes, s.follows, s.comments, s.gifters, s.peak_viewers].map(v => el('td', { class: 'num' }, fmt(v)))))));
}

/** 配信の長さに合わせて、棒が多くなりすぎない幅（分）を選ぶ */
function chartBucket(minutes) { return [1, 2, 5, 10, 15, 30, 60].find(b => Math.ceil(minutes / b) <= 72) ?? 120; }
function barChart(rows, key, color, { start, minutes } = {}) {
  const w = 600, h = 110;
  const total = Math.max(30, minutes ?? 0, (rows.at(-1)?.minute ?? 0) + 1);
  const b = chartBucket(total), n = Math.ceil(total / b), bw = w / n;
  const sums = new Array(n).fill(0);
  for (const r of rows) sums[Math.min(n - 1, Math.floor(r.minute / b))] += r[key];
  const max = Math.max(1, ...sums);
  const clock = m => (start ? new Date(start + m * 60000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : `${m}分`);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'chart');
  sums.forEach((v, i) => {
    if (!v) return;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    const bh = Math.max(2, (v / max) * (h - 4));
    Object.entries({ x: i * bw, y: h - bh, width: Math.max(1, bw - 1), height: bh, fill: color, rx: 1 }).forEach(([k, val]) => rect.setAttribute(k, val));
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'title'); t.textContent = `${clock(i * b)}〜${clock((i + 1) * b)}: ${fmt(v)}`; rect.append(t);
    svg.append(rect);
  });
  // 時刻の目盛り（おおよそ6か所）
  const step = Math.max(1, Math.round(n / 6));
  const ticks = [];
  for (let i = 0; i < n; i += step) ticks.push(el('span', { style: `position:absolute;left:${(i / n) * 100}%;transform:translateX(${i ? '-50%' : '0'})` }, clock(i * b)));
  return el('div', {}, svg, el('div', { class: 'small muted', style: 'position:relative;height:16px;margin-top:2px' }, ticks));
}

async function renderSession(id, eventType = '') {
  const no = ++viewNo, d = await api('/api/sessions/' + id);
  if (no !== viewNo) return;
  const s = d.session, t = d.totals;
  const events = el('div');
  const loadEvents = async type => {
    const { events: list } = await api(`/api/sessions/${id}/events?limit=500${type ? '&type=' + type : ''}`);
    events.replaceChildren(el('div', { class: 'feed', style: 'max-height:500px' }, list.length ? list.map(e => feedItem({ ...e, giftName: e.gift_name, at: e.at })) : el('div', { class: 'empty' }, 'ありません')));
  };
  const titleInput = el('input', { type: 'text', value: s.title ?? '', placeholder: '配信のメモ（例：歌枠・雑談）', style: 'width:280px' });
  main.replaceChildren(
    el('button', { class: 'btn back', onclick: renderHistory }, '← 一覧へ'),
    el('h1', {}, dateTime(s.started), '　', s.mode === 'test' ? el('span', { class: 'tag test' }, 'テスト') : '@' + s.account),
    el('div', { class: 'row', style: 'margin-bottom:12px' }, titleInput, el('button', { class: 'btn', onclick: guard(async () => { await api(`/api/sessions/${id}/title`, { method: 'POST', body: { title: titleInput.value } }); toast('メモを保存しました'); }) }, 'メモを保存'),
      el('span', { class: 'grow' }),
      el('a', { class: 'btn', href: `/api/sessions/${id}/csv`, download: '' }, 'CSVで保存'),
      el('button', { class: 'btn danger', onclick: guard(async () => { if (!confirm('この配信の記録を削除しますか？元に戻せません。')) return; await api('/api/sessions/' + id, { method: 'DELETE' }); toast('削除しました'); renderHistory(); }) }, '削除')),
    el('div', { class: 'card' }, el('div', { class: 'stats' },
      [['長さ', duration(s.started, s.ended)], ['コイン', fmt(t.coins)], ['ギフト', fmt(t.gifts)], ['いいね', fmt(t.likes)], ['フォロー', fmt(t.follows)], ['シェア', fmt(t.shares)], ['コメント', fmt(t.comments)], ['入室', fmt(t.joins)], ['ギフトした人', fmt(t.gifters)], ['反応した人', fmt(t.users)], ['最大視聴', fmt(s.peak_viewers)]]
        .map(([k, v]) => el('div', { class: 'stat' }, el('div', { class: 'k' }, k), el('div', { class: 'v', style: 'font-size:18px' }, v))))),
    randomCard(id, false),
    el('div', { class: 'grid2' },
      (() => { const opt = { start: s.started, minutes: Math.ceil(((s.ended ?? Date.now()) - s.started) / 60000) }; const b = chartBucket(Math.max(30, opt.minutes, (d.timeline.at(-1)?.minute ?? 0) + 1));
        return el('div', { class: 'card' }, el('h2', {}, `${b}分ごとのコイン`), barChart(d.timeline, 'coins', '#ff4f8b', opt), el('h2', { style: 'margin-top:12px' }, `${b}分ごとのいいね`), barChart(d.timeline, 'likes', '#25d0c4', opt)); })(),
      el('div', { class: 'card' }, el('h2', {}, 'ギフトの内訳'), d.giftBreakdown.length ? el('table', {}, el('tr', {}, el('th', {}, 'ギフト'), el('th', { class: 'num' }, '単価'), el('th', { class: 'num' }, '個数'), el('th', { class: 'num' }, 'コイン')),
        d.giftBreakdown.map(g => el('tr', g.excluded ? { class: 'muted', title: '集計から外すギフトに指定されています' } : {}, el('td', {}, gname(g.giftId, g.giftName), g.excluded ? el('span', { class: 'tag', style: 'margin-left:6px' }, '集計外') : null), el('td', { class: 'num' }, fmt(g.unitCoins)), el('td', { class: 'num' }, fmt(g.count)), el('td', { class: 'num' }, fmt(g.coins))))) : el('div', { class: 'muted' }, 'ギフトはありません'))),
    sessionListenersCard(id, s),
    el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, '明細'),
      select({ '': 'すべて', gift: 'ギフト', like: 'いいね', follow: 'フォロー', share: 'シェア', chat: 'コメント', member: '入室' }, eventType, e => loadEvents(e.target.value))), events));
  main.scrollTop = 0;
  await loadEvents(eventType);
}

// 配信ごとのリスナー一覧（見出しを押すか、上の選択で並べ替え）
const SL_COLS = [['coins', 'コイン'], ['gifts', 'ギフト'], ['likes', 'いいね'], ['comments', 'コメント'], ['shares', 'シェア'], ['memberLevel', 'メンバーLv'], ['gifterLevel', 'ギフターLv']];
const SL_SORTS = { coins: 'コインが多い順', gifts: 'ギフトが多い順', likes: 'いいねが多い順', comments: 'コメントが多い順', shares: 'シェアが多い順', memberLevel: 'メンバーLvが高い順', gifterLevel: 'ギフターLvが高い順', first: '来た順', name: '名前順' };
let slSort = 'coins';
function sessionListenersCard(id, s) {
  const box = el('div', { class: 'muted' }, '読み込み中…');
  const count = el('span', { class: 'muted small' });
  const onlyNew = el('input', { type: 'checkbox', onchange: () => draw() });
  const search = el('input', { type: 'search', placeholder: '名前・@IDで絞り込み', style: 'width:200px', oninput: () => { clearTimeout(search.t); search.t = setTimeout(draw, 200); } });
  const sortSel = select(SL_SORTS, slSort, e => { slSort = e.target.value; draw(); });
  let rows = [];
  const live = s.mode === 'live';
  const cmp = {
    first: (a, b) => a.firstAt - b.firstAt,
    name: (a, b) => nm(a.nickname, a.handle).localeCompare(nm(b.nickname, b.handle), 'ja'),
  };
  function draw() {
    const q = search.value.trim().toLowerCase();
    let list = rows.filter(r => (!onlyNew.checked || r.isNew) && (!q || String(r.nickname ?? '').toLowerCase().includes(q) || String(r.handle ?? '').toLowerCase().includes(q)));
    const by = cmp[slSort] ?? ((a, b) => (b[slSort] ?? 0) - (a[slSort] ?? 0) || b.coins - a.coins || b.likes - a.likes || a.firstAt - b.firstAt);
    list = list.sort(by);
    count.textContent = `${fmt(list.length)}人${list.length !== rows.length ? `（全${fmt(rows.length)}人）` : ''}`;
    if (!list.length) { box.replaceChildren(el('div', { class: 'empty' }, rows.length ? '当てはまる人がいません' : 'この配信にはリスナーの記録がありません')); return; }
    const head = (key, label, num = true) => el('th', { class: (num ? 'num ' : '') + 'sortable' + (slSort === key ? ' on' : ''), title: '押すと並べ替え', onclick: () => { slSort = key; sortSel.value = key; draw(); } }, label, slSort === key ? (key === 'first' || key === 'name' ? ' ▲' : ' ▼') : '');
    box.replaceChildren(el('div', { class: 'tableScroll' }, el('table', {},
      el('tr', {}, el('th', {}, '#'), el('th', {}, ''), head('name', '名前', false), ...SL_COLS.map(([k, l]) => head(k, l)), el('th', {}, 'フォロー'), head('first', '最初の反応', false)),
      list.map((r, i) => el('tr', { class: live ? 'click' : '', onclick: () => live && renderListener(s.account, r.userId) },
        el('td', { class: 'muted' }, i + 1),
        el('td', { style: 'width:36px' }, avatar(r.avatar)),
        el('td', {}, el('b', {}, nm(r.nickname, r.handle)), r.isNew ? el('span', { class: 'tag', style: 'margin-left:6px' }, '初見') : null, r.note ? ' 📝' : '', r.handle ? el('div', { class: 'small muted' }, '@' + r.handle) : null),
        SL_COLS.map(([k]) => el('td', { class: 'num' + (r[k] ? '' : ' muted') }, r[k] == null ? '—' : fmt(r[k]))),
        el('td', {}, r.follows ? '✓' : ''),
        el('td', { class: 'small' }, new Date(r.firstAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })))))));
  }
  api(`/api/sessions/${id}/listeners`).then(d => { rows = d.listeners; draw(); }).catch(e => box.replaceChildren(el('div', { class: 'muted' }, '読み込めませんでした：' + e.message)));
  return el('div', { class: 'card' },
    el('div', { class: 'row', style: 'margin-bottom:8px' }, el('h2', { style: 'margin:0' }, 'この配信のリスナー'), count, el('span', { class: 'grow' }),
      search, sortSel, live ? el('label', { class: 'small' }, onlyNew, ' 初見だけ') : null,
      el('a', { class: 'btn', href: `/api/sessions/${id}/listeners.csv`, download: '' }, 'CSVで保存')),
    box);
}

// =====================================================================
// リスナー
// =====================================================================
const LQ = { account: null, q: '', sort: 'coins' };
async function renderListeners() {
  const no = ++viewNo, { accounts } = await api('/api/accounts');
  if (no !== viewNo) return;
  if (LQ.account == null) LQ.account = accounts[0]?.account ?? '';
  const box = el('div', { class: 'card' });
  const search = el('input', { type: 'search', placeholder: '名前・@IDで検索', value: LQ.q, style: 'width:240px', oninput: e => { LQ.q = e.target.value; clearTimeout(search.t); search.t = setTimeout(draw, 250); } });
  main.replaceChildren(pageTitle('リスナー名簿', 'listeners'),
    el('div', { class: 'row', style: 'margin-bottom:12px' },
      select({ '': 'すべてのアカウント', ...Object.fromEntries(accounts.map(a => [a.account, '@' + a.account])) }, LQ.account, e => { LQ.account = e.target.value; draw(); }),
      search,
      select({ coins: 'コインが多い順', likes: 'いいねが多い順', gifts: 'ギフトが多い順', comments: 'コメントが多い順', sessions: '来訪回数が多い順', last: '最近来た順', first: '新しく来た順', follow: 'フォローが古い順', heart: 'ハートミーが古い順', member: 'メンバーLvが高い順', gifter: 'ギフターLvが高い順', emotes: 'スタンプが多い順' }, LQ.sort, e => { LQ.sort = e.target.value; draw(); }),
      el('span', { class: 'grow' }),
      el('a', { class: 'btn', href: '/api/listeners/csv?account=' + encodeURIComponent(LQ.account), download: '' }, 'CSVで保存')),
    box);
  let drawNo = 0;
  async function draw() {
    const mine = ++drawNo;   // 続けて絞り込んだとき、前の結果があとから届いても使わない
    const { listeners } = await api(`/api/listeners?account=${encodeURIComponent(LQ.account)}&q=${encodeURIComponent(LQ.q)}&sort=${LQ.sort}`);
    if (mine !== drawNo) return;
    if (!listeners.length) { box.replaceChildren(el('div', { class: 'empty' }, LQ.q ? '見つかりませんでした' : 'まだリスナーの記録がありません（配信に接続すると記録されます。テスト送信は含みません）')); return; }
    box.replaceChildren(hint('フォロー・ハートミー（日数）は表の中で直接入れられます。レベルは配信中に自動で入ります。', 'listeners'),
      el('div', { class: 'tableScroll', style: 'max-height:none' }, el('table', { class: 'roster' },
      el('tr', {}, el('th', {}, ''), el('th', {}, '名前'), el('th', { title: 'よく使うスタンプ（多い順に3つ）' }, 'よく使うスタンプ'), ...['コイン', 'ギフト', 'いいね', 'コメント', '来訪'].map(h => el('th', { class: 'num' }, h)), ...['フォロー（日）', 'ハートミー（日）', 'メンバーLv', 'ギフターLv'].map(h => el('th', { class: 'num rosterHead' }, h)), el('th', {}, '最終来訪')),
      listeners.map(l => el('tr', { class: 'click', onclick: () => renderListener(l.account, l.user_id) },
        el('td', { style: 'width:36px' }, avatar(l.avatar)),
        el('td', {}, el('b', {}, nm(l.nickname, l.handle)), el('div', { class: 'small muted' }, l.handle ? '@' + l.handle : '', !LQ.account ? `（@${l.account} の配信）` : '', l.note ? ' 📝' : '')),
        el('td', { class: 'stamps' }, (l.topEmotes ?? []).map(m => el('span', { class: 'stampN' }, stampImg(m), el('span', { class: 'small muted' }, '×' + fmt(m.n))))),
        [l.coins, l.gifts, l.likes, l.comments, l.sessions].map(v => el('td', { class: 'num' }, fmt(v))),
        ['follow', 'heart'].map(k => el('td', { class: 'num' }, rosterInput(l, k))),
        ['member', 'gifter'].map(k => el('td', { class: 'num', title: levelTip(l, k) }, l[k + '_level'] ? 'Lv ' + l[k + '_level'] : el('span', { class: 'muted' }, '—'))),
        el('td', { class: 'small' }, dateTime(l.last_seen)))))));
  }
  await draw();
}

// メンバー・ギフターのレベルは配信中に名前の横のバッジから自動で入る（手では入れない）
const levelTip = (l, k) => (l[k + '_level'] ? `${md(l[k + '_level_at'])}に確認` + (l[k + '_level_src'] === 'manual' ? '（前の版で手で入力）' : '') : '配信中に自動で入ります');
const md = ms => { if (!ms) return '—'; const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}`; };

// フォロー・ハートミーした日からの日数
/** 名簿の表の中で直接入れる欄。「何日たったか」で入れる */
function rosterInput(l, k) {
  const col = k + '_since', srcCol = k + '_src';
  const shown = () => (l[col] ? String(daysSince(l[col])) : '');
  const tip = () => [l[col] ? ymd(l[col]) + ' から' : '', l[srcCol] ? SRC_NAME[l[srcCol]] : ''].filter(Boolean).join('・') || '未入力';
  const input = el('input', { type: 'number', min: 0, max: 4000, step: 1, class: 'cellInput' + (l[srcCol] === 'auto' ? ' auto' : ''), placeholder: '—', value: shown(), title: tip(),
    onclick: e => e.stopPropagation(), onkeydown: e => { if (e.key === 'Enter') e.target.blur(); } });
  input.onchange = guard(async () => {
    const v = input.value.trim();
    if (v === shown()) return;
    const n = Number(v);
    if (v !== '' && (!Number.isInteger(n) || n < 0)) { toast('日数は0以上の数で入れてください'); input.value = shown(); return; }
    const value = v === '' ? null : dayStart(Date.now()) - n * DAY_MS;
    const key = k + 'Since';
    try { await api('/api/listeners/info', { method: 'POST', body: { account: l.account, user: l.user_id, [key]: value } }); }
    catch (e) { input.value = shown(); throw e; }
    l[col] = value; l[srcCol] = value == null ? null : 'manual';
    input.title = tip(); input.classList.remove('auto');
    toast(`${nm(l.nickname, l.handle)} さんの${{ follow: 'フォロー', heart: 'ハートミー' }[k]}を保存しました`);
  });
  return input;
}
const DAY_MS = 86400000;
const dayStart = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const daysSince = ms => (ms ? Math.round((dayStart(Date.now()) - dayStart(ms)) / DAY_MS) : null);
const ymd = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const SRC_NAME = { auto: '配信の記録から自動', manual: '手で入力' };
const FOLLOW_STATUS = { 0: 'フォローしていない', 1: 'フォロー中', 2: '相互フォロー' };

function listenerInfoCard(account, user, p, levels) {
  const dateRow = (label, key, help) => {
    const date = el('input', { type: 'date', value: p[key + '_since'] ? ymd(p[key + '_since']) : '', max: ymd(Date.now()) });
    const days = el('input', { type: 'number', min: 0, step: 1, style: 'width:90px', value: p[key + '_since'] ? daysSince(p[key + '_since']) : '' });
    date.oninput = () => { days.value = date.value ? daysSince(new Date(date.value + 'T00:00:00').getTime()) : ''; };
    days.oninput = () => { const n = Number(days.value); date.value = days.value !== '' && Number.isInteger(n) && n >= 0 ? ymd(dayStart(Date.now()) - n * DAY_MS) : ''; };
    const src = p[key + '_src'];
    return { label, key: key + 'Since', changed: () => date.value !== (p[key + '_since'] ? ymd(p[key + '_since']) : ''), get: () => (date.value ? new Date(date.value + 'T00:00:00').getTime() : null),
      row: el('tr', {}, el('th', {}, label), el('td', {}, date), el('td', {}, '今日で ', days, ' 日'),
        el('td', { class: 'small muted' }, src ? SRC_NAME[src] : help)) };
  };
  // レベルは見るだけ（配信中に名前の横のバッジから自動で入る）
  const levelRow = (label, key) => {
    const lv = p[key + '_level'], at = p[key + '_level_at'];
    return { row: el('tr', {}, el('th', {}, label), el('td', {}, lv ? el('b', {}, 'Lv ' + lv) : el('span', { class: 'muted' }, 'まだ分かっていません')),
      el('td', { class: 'small' }, lv && at ? `${md(at)}に確認` : ''),
      el('td', { class: 'small muted' }, p[key + '_level_src'] === 'manual' ? '前の版で手で入力' : '配信中に名前の横のバッジから自動で入ります')) };
  };
  const follow = dateRow('フォローした日', 'follow', '配信中にフォローされると自動で入ります');
  const heart = dateRow('ハートミーした日', 'heart', '配信中にハートミーが届くと自動で入ります');
  const member = levelRow('メンバーレベル', 'member'), gifter = levelRow('ギフターレベル', 'gifter');
  const save = guard(async () => {
    const body = { account, user };   // 変えた項目だけ送る（変えていない自動の値を「手で入力」にしない）
    for (const r of [follow, heart]) if (r.changed()) body[r.key] = r.get();
    if (Object.keys(body).length === 2) { toast('変更はありません'); return; }
    await api('/api/listeners/info', { method: 'POST', body });
    toast('リスナー情報を保存しました'); renderListener(account, user);
  });
  const kindName = { member: 'メンバー', gifter: 'ギフター' };
  return el('div', { class: 'card' },
    el('div', { class: 'row' }, el('h2', { class: 'grow', style: 'margin:0' }, 'リスナー情報'), p.follow_status != null ? el('span', { class: 'tag' }, FOLLOW_STATUS[p.follow_status] ?? '') : null),
    hint('フォロー・ハートミーした日は、記録より前のことを手で入れられます。レベルは配信中に自動で入ります。', 'listeners'),
    el('table', { class: 'infoTable' }, [follow, heart, member, gifter].map(r => r.row)),
    el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { class: 'btn primary', onclick: save }, '保存')),
    levels.length ? el('details', { style: 'margin-top:10px' }, el('summary', { class: 'small' }, `レベルの記録（${levels.length}件）`),
      el('table', {}, el('tr', {}, el('th', {}, '日時'), el('th', {}, '種類'), el('th', { class: 'num' }, 'レベル'), el('th', {}, '')),
        levels.map(l => el('tr', {}, el('td', { class: 'small' }, dateTime(l.at)), el('td', {}, kindName[l.kind] ?? l.kind), el('td', { class: 'num' }, 'Lv ' + l.level), el('td', { class: 'small muted' }, SRC_NAME[l.src] ?? ''))))) : null);
}

// よく使うスタンプ（多い順）。スーパーファン・ファンクラブ用には印を付ける
function emoteCard(list) {
  if (!list.length) return null;
  return el('div', { class: 'card' }, el('h2', {}, '✨ よく使うスタンプ'),
    hint('多い順です。スーパーファン・ファンクラブのスタンプには印が付きます。'),
    el('div', { class: 'stampGrid' }, list.map(m => el('div', { class: 'stampCell' }, stampImg(m, 48), el('b', {}, '×' + fmt(m.n)), sceneTag(m.scene)))));
}

async function renderListener(account, user) {
  const no = ++viewNo, d = await api(`/api/listeners/detail?account=${encodeURIComponent(account)}&user=${encodeURIComponent(user)}`);
  if (no !== viewNo) return;
  const p = d.profile, t = d.totals;
  const note = el('textarea', { rows: 3, style: 'width:100%', placeholder: 'このリスナーについてのメモ（誕生日・好きなもの など）' }, p.note ?? '');
  main.replaceChildren(
    el('button', { class: 'btn back', onclick: () => { S.tab = 'listeners'; renderListeners(); document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('active', x.dataset.tab === 'listeners')); } }, '← リスナー名簿へ'),
    el('div', { class: 'row', style: 'margin-bottom:12px' }, avatar(p.avatar), el('h1', { style: 'margin:0' }, nm(p.nickname, p.handle)), el('span', { class: 'muted' }, p.handle ? '@' + p.handle : ''), el('span', { class: 'tag' }, `@${p.account} の配信`)),
    el('div', { class: 'card' }, el('div', { class: 'stats' },
      [['累計コイン', fmt(t.coins)], ['ギフト', fmt(t.gifts)], ['いいね', fmt(t.likes)], ['コメント', fmt(t.comments)], ['フォロー', fmt(t.follows)], ['シェア', fmt(t.shares)], ['来訪した配信', fmt(t.sessions)], ['初来訪', dateTime(p.first_seen)], ['最終来訪', dateTime(p.last_seen)]]
        .map(([k, v]) => el('div', { class: 'stat' }, el('div', { class: 'k' }, k), el('div', { class: 'v', style: 'font-size:16px' }, v))))),
    p.bio ? el('div', { class: 'card bio' }, el('div', { class: 'small muted' }, 'プロフィール（最後に届いたもの）'), el('div', { style: 'white-space:pre-wrap' }, p.bio)) : null,
    listenerInfoCard(account, user, p, d.levels ?? []),
    emoteCard(d.emotes ?? []),
    d.changes?.length ? el('div', { class: 'card' }, el('h2', {}, `✏️ ID・名前・アイコン・プロフィールの変更（${d.changes.length}件）`),
      el('table', {}, el('tr', {}, el('th', {}, '気づいた日時'), el('th', {}, '項目'), el('th', {}, '前'), el('th', {}, '後')),
        d.changes.map(c => el('tr', {}, el('td', { class: 'small' }, dateTime(c.at)), el('td', {}, CHANGE_NAME[c.field] ?? c.field),
          ...[c.old, c.new].map(v => el('td', { class: c.field === 'bio' ? 'small' : '' }, c.field === 'avatar' ? avatar(v) : c.field === 'handle' ? '@' + v : v)))))) : null,
    el('div', { class: 'card' }, el('h2', {}, 'メモ'), note, el('div', { class: 'row', style: 'margin-top:8px' },
      el('button', { class: 'btn', onclick: guard(async () => { await api('/api/listeners/note', { method: 'POST', body: { account, user, note: note.value } }); toast('メモを保存しました'); }) }, 'メモを保存'),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn danger', onclick: guard(async () => { if (!confirm(`${nm(p.nickname, p.handle)} さんの記録（ギフト・コメント等の明細を含む）をすべて削除しますか？元に戻せません。`)) return; await api('/api/listeners/delete', { method: 'POST', body: { account, user } }); toast('削除しました'); renderListeners(); }) }, 'このリスナーの記録を削除'))),
    el('div', { class: 'grid2' },
      el('div', { class: 'card' }, el('h2', {}, '配信ごとの記録'), el('table', {}, el('tr', {}, el('th', {}, '配信'), ...['コイン', 'ギフト', 'いいね', 'コメント'].map(h => el('th', { class: 'num' }, h))),
        d.perSession.map(r => el('tr', { class: 'click', onclick: () => renderSession(r.id) }, el('td', {}, dateTime(r.started), r.title ? el('div', { class: 'small muted' }, r.title) : null), [r.coins, r.gifts, r.likes, r.comments].map(v => el('td', { class: 'num' }, fmt(v)))))) ),
      el('div', { class: 'card' }, el('h2', {}, 'もらったギフト'), d.gifts.length ? el('table', {}, el('tr', {}, el('th', {}, 'ギフト'), el('th', { class: 'num' }, '個数'), el('th', { class: 'num' }, 'コイン')),
        d.gifts.map(g => el('tr', {}, el('td', {}, gname(g.giftId, g.giftName)), el('td', { class: 'num' }, fmt(g.count)), el('td', { class: 'num' }, fmt(g.coins))))) : el('div', { class: 'muted' }, 'ありません'))),
    el('div', { class: 'card' }, el('h2', {}, '最近の反応（ギフト・コメント・フォロー・シェア）'), el('div', { class: 'feed' }, d.recent.length ? d.recent.map(e => feedItem({ ...e, giftName: e.gift_name })) : el('div', { class: 'empty' }, 'ありません'))));
  main.scrollTop = 0;
}

// =====================================================================
// 設定
// =====================================================================
// OBSの接続状態だけを書き換える（設定の画面全体を作り直すと、入力中の値やギフト画像まで読み直しになるため）
function refreshObsCard() {
  const pill = $('#obsPill'); if (!pill) return;
  pill.className = 'pill ' + (S.obs.state === 'connected' ? 'live' : S.obs.state); pill.textContent = OBS_NAME[S.obs.state] ?? '';
  const err = $('#obsErr'); err.textContent = S.obs.error ?? ''; err.style.display = S.obs.error ? '' : 'none';
  $('#obsDisconnect').style.display = S.obs.state === 'connected' || S.obs.state === 'connecting' ? '' : 'none';
}

function renderSettings() {
  const o = S.settings.obs ?? {};
  const url = el('input', { type: 'text', value: o.url ?? 'ws://127.0.0.1:4455', style: 'width:240px' });
  const pass = el('input', { type: 'password', placeholder: o.hasPassword ? '（保存済み・変更するときだけ入力）' : 'OBSで設定したパスワード', style: 'width:280px' });
  const auto = el('input', { type: 'checkbox', checked: !!o.autoConnect });
  const key = el('input', { type: 'password', placeholder: S.settings.hasSignApiKey ? '（保存済み・変更するときだけ入力）' : '任意', style: 'width:320px' });
  const overlay = (label, path) => el('div', { class: 'row', style: 'margin:6px 0' }, el('span', { style: 'width:170px' }, label), el('span', { class: 'code' }, origin() + path), el('button', { class: 'btn small', onclick: () => copy(origin() + path) }, 'コピー'));
  const saveFlag = k => guard(async e => { S.settings = await api('/api/settings', { method: 'POST', body: { [k]: e.target.checked } }); toast('保存しました'); });
  main.replaceChildren(pageTitle('設定', 'settings'),
    el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, 'OBSとの接続'), el('span', { id: 'obsPill' })),
      el('div', { id: 'obsErr', class: 'small', style: 'color:var(--err)' }),
      el('div', { class: 'help' }, el('ol', {},
        el('li', {}, 'OBS Studio（28以降）のメニュー「ツール」→「WebSocketサーバー設定」を開く'),
        el('li', {}, '「WebSocketサーバーを有効にする」にチェック'),
        el('li', {}, '「接続情報を表示」でサーバーポートとパスワードを確認し、下に入力して「接続」'))),
      el('div', { class: 'row', style: 'margin:8px 0' }, field('アドレス', url), field('パスワード', pass)),
      el('div', { class: 'row' }, el('label', { class: 'check' }, auto, 'アプリ起動時に自動で接続する'), el('span', { class: 'grow' }),
        el('button', { id: 'obsDisconnect', class: 'btn', onclick: guard(() => api('/api/obs/disconnect', { method: 'POST' })) }, '切断'),
        el('button', { class: 'btn primary', onclick: guard(async () => { const r = await api('/api/obs/connect', { method: 'POST', body: { url: url.value, password: pass.value, autoConnect: auto.checked } }); S.settings = r.settings; toast('OBSに接続しています…'); }) }, '接続'))),
    el('div', { class: 'card' }, el('h2', {}, 'TikTok LIVEとの接続'),
      el('div', { class: 'row', style: 'margin:6px 0' }, el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!S.settings.autoReconnect, onchange: saveFlag('autoReconnect') }), '接続が切れたら自動で再接続する（同じ配信の記録を続けます）')),
      el('div', { class: 'row', style: 'margin:6px 0' }, el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!S.settings.saveComments, onchange: saveFlag('saveComments') }), 'コメントの本文を保存する（オフでも件数は記録します）')),
      hint('「利用回数制限」で接続できないときに入れます（入れなくても使えます）。', 'settings'),
      el('div', { class: 'row' }, field('Euler Stream APIキー（任意）', key),
        el('button', { class: 'btn', style: 'align-self:flex-end', onclick: guard(async () => { S.settings = await api('/api/settings', { method: 'POST', body: { signApiKey: key.value } }); toast(key.value ? 'APIキーを保存しました' : 'APIキーを削除しました'); renderSettings(); }) }, key.placeholder.startsWith('（保存済み') ? '保存（空欄で削除）' : '保存'))),
    el('div', { class: 'card' }, el('h2', {}, 'OBS用のURL（ブラウザソースに貼り付け）'),
      overlay('目標バー（すべて）', '/overlay/goal'),
      overlay('アラート（SE・動画・メッセージ）', '/overlay/alerts'),
      overlay('ギフト・コメントの流れ', '/overlay/feed'),
      overlay('ギフトランキング', '/overlay/ranking?by=coins&max=5'),
      overlay('いいねランキング', '/overlay/ranking?by=likes&max=5'),
      el('div', { class: 'small muted' }, 'このアプリを起動している間だけ表示されます。目標ごとのURLは「🎯 目標」にあります。')),
    giftNamesCard(),
    giftStatusCard(),
    excludeCard(),
    welcomeCard(),
    profileCard(),
    portableCard(),
    el('div', { class: 'card' }, el('h2', {}, 'データ'),
      el('div', { class: 'small muted' }, '記録はこのパソコンの中だけに保存されます：', S.dataDir ?? ''),
      el('div', { class: 'row', style: 'margin-top:8px' },
        window.livedeck ? el('button', { class: 'btn', onclick: () => window.livedeck.openDataFolder() }, 'データのフォルダを開く') : null,
        el('button', { class: 'btn', onclick: guard(async () => { const r = await api('/api/backup', { method: 'POST' }); toast('バックアップを作成しました'); window.livedeck?.showFile(r.file); }) }, 'バックアップを作成'))),
    el('div', { class: 'card small muted' }, el('h2', {}, 'このアプリについて'),
      el('div', { id: 'ver' }, 'TemaLive'),
      el('div', { id: 'updateInfo', style: 'margin:4px 0' }),
      el('div', {}, 'TikTok公式のアプリではありません。TikTok側の仕様変更で、予告なく接続できなくなる場合があります。'),
      el('div', {}, 'ライセンス：GNU AGPL v3（ソースコード同梱）。')));
  const ver = $('#ver'); if (ver && S.version) ver.textContent = 'TemaLive バージョン ' + S.version;
  renderUpdate();
  refreshObsCard();
}

function jarCard({ onUrl, onPreview } = {}) {
  const o = { shape: 'pot', overflow: true, max: 0, size: 1, label: 'none', only: '' };
  const url = el('span', { class: 'code' });
  const only = el('input', { type: 'text', placeholder: '空欄ですべてのギフト', style: 'width:220px', oninput: e => { o.only = e.target.value; update(); } });
  function update() {
    const p = new URLSearchParams({ shape: o.shape });
    if (!o.overflow && o.shape !== 'none') p.set('overflow', '0');
    if (o.max > 0) p.set('max', o.max);
    if (o.size !== 1) p.set('size', o.size);
    if (o.label !== 'none') p.set('label', o.label);
    if (o.only.trim()) p.set('only', o.only.split(/[,、]/).map(x => x.trim()).filter(Boolean).join(','));
    url.textContent = origin() + '/overlay/jar?' + p;
    onUrl?.(url.textContent);
  }
  update();
  return el('div', { class: 'card' }, el('h2', {}, '🫙 ギフトが積み重なる演出'),
    hint('ギフトが容器に落ちて積み重なり、あふれると画面いっぱいまで積もります（おすすめ 700×700）。', 'effects'),
    el('div', { class: 'row', style: 'margin:8px 0;flex-wrap:wrap' },
      field('容器', select({ pot: '壺', bowl: '金魚鉢', jar: '瓶', tank: '水槽', none: '容器なし（画面の下に積もる）' }, o.shape, e => { o.shape = e.target.value; update(); })),
      field('いっぱいになったら', select({ yes: '外にあふれてこぼれる', no: 'こぼさずに口の上へ積む' }, 'yes', e => { o.overflow = e.target.value === 'yes'; update(); })),
      field('表示する最大の個数', el('input', { type: 'number', min: 10, max: 2000, placeholder: '画面いっぱいまで', style: 'width:130px', oninput: e => { o.max = Number(e.target.value) || 0; update(); } }), '空欄なら画面いっぱいまで積もります。画面の上まで埋まったら（または数を超えたら）、こぼれたもの→古くて安いものの順に消えます'),
      field('大きさ', select({ '0.7': '小さめ', '1': 'ふつう', '1.4': '大きめ' }, '1', e => { o.size = Number(e.target.value); update(); })),
      field('合計の表示', select({ none: 'なし', count: 'ギフトの個数', coins: 'コイン数' }, o.label, e => { o.label = e.target.value; update(); })),
      field('入れるギフト', el('div', { class: 'row' }, only, giftPicker(only)))),
    el('div', { class: 'row' }, url, el('button', { class: 'btn small', onclick: () => copy(url.textContent) }, 'コピー'), onPreview ? el('button', { class: 'btn small', onclick: () => onPreview(url.textContent) }, '👁 プレビューで見る') : null, el('span', { class: 'grow' }),
      el('button', { class: 'btn', onclick: guard(async () => { if (!confirm('今の瓶の中身を空にしますか？（記録は消えません）')) return; await api('/api/jar/clear', { method: 'POST' }); toast('瓶を空にしました'); }) }, '中身を空にする')),
    el('div', { class: 'small muted', style: 'margin-top:6px' }, '画像はTikTokから届いたものを使います。右の「テストで送る」で試せます。'));
}

// 季節の演出の「飾りランキング」を出す・消すスイッチ（どこに置いても同じ状態を表す）
function decoRankButton() {
  const b = el('button', { class: 'btn decoRankBtn', onclick: guard(async () => { const r = await api('/api/deco/rank', { method: 'POST', body: { show: !S.decoRank } }); S.decoRank = r.show; refreshDecoRankButtons(); }) });
  paintDecoRank(b);
  return b;
}
function paintDecoRank(b) {
  b.textContent = S.decoRank ? '🏆 飾りランキングを消す' : '🏆 飾りランキングを画面に出す';
  b.classList.toggle('primary', !!S.decoRank);
}
function refreshDecoRankButtons() { for (const b of document.querySelectorAll('.decoRankBtn')) paintDecoRank(b); }
function decoCard({ onUrl, onPreview } = {}) {
  const defMax = d => d === 'tree' ? 25 : 60;   // デザインごとの「飾る最大の個数」の最初の値（オーバーレイと同じ）
  const o = { design: 'tree', color: 'green', spin: '1', goal: 100, max: 25, size: 1, pixel: true, fx: true, top: true, pile: true, label: 'none', only: '' };
  const url = el('span', { class: 'code' });
  const maxIn = el('input', { type: 'number', min: 10, max: 200, value: o.max, style: 'width:90px', oninput: e => { o.max = Number(e.target.value) || defMax(o.design); update(); } });
  const only = el('input', { type: 'text', placeholder: '空欄ですべてのギフト', style: 'width:220px', oninput: e => { o.only = e.target.value; update(); } });
  function update() {
    const p = new URLSearchParams({ design: o.design });
    if (o.design === 'tree' && o.color !== 'green') p.set('color', o.color);
    if (['tree', 'cake'].includes(o.design) && o.spin !== '1') p.set('spin', o.spin);
    if (o.design === 'cake' && o.goal !== 100) p.set('goal', o.goal);
    if (o.max !== defMax(o.design)) p.set('max', o.max);
    if (o.size !== 1) p.set('size', o.size);
    if (!o.pixel) p.set('pixel', '0');
    if (!o.fx) p.set('fx', '0');
    if (!o.top) p.set('top', '0');
    if (!o.pile) p.set('pile', '0');
    if (o.label !== 'none') p.set('label', o.label);
    if (o.only.trim()) p.set('only', o.only.split(/[,、]/).map(x => x.trim()).filter(Boolean).join(','));
    url.textContent = origin() + '/overlay/deco?' + p;
    onUrl?.(url.textContent);
  }
  update();
  const yesNo = (key, yes, no) => select({ yes, no }, o[key] ? 'yes' : 'no', e => { o[key] = e.target.value === 'yes'; update(); });
  return el('div', { class: 'card' }, el('h2', {}, '🎄 季節の演出（ギフトを飾る）'),
    hint('ギフトがドット絵の飾りになって季節のオブジェに飾られます（おすすめ 600×800）。', 'effects'),
    el('div', { class: 'row', style: 'margin:8px 0;flex-wrap:wrap' },
      field('デザイン', select({ tree: '🎄 クリスマスツリー', newyear: '🎍 お正月（熊手）', valentine: '🍫 バレンタイン（チョコの箱）', sakura: '🌸 桜', tanabata: '🎋 七夕（笹）', halloween: '🎃 ハロウィン（かぼちゃのバケツ）', cake: '🎂 誕生日ケーキ' }, o.design, e => {
        // 個数を変えていなければ、デザインの最初の値に合わせる
        if (o.max === defMax(o.design)) { o.max = defMax(e.target.value); maxIn.value = o.max; }
        o.design = e.target.value; update();
      })),
      field('ツリーの色', select({ green: 'みどり', dark: 'こい緑', snow: '雪化粧' }, o.color, e => { o.color = e.target.value; update(); })),
      field('回転（ツリー・ケーキ）', select({ 0: '止める', 1: 'ゆっくり', 2: 'ふつう' }, o.spin, e => { o.spin = e.target.value; update(); })),
      field('ロウソクが全部つくギフト数（ケーキ）', el('input', { type: 'number', min: 5, max: 100000, value: o.goal, style: 'width:90px', oninput: e => { o.goal = Number(e.target.value) || 100; update(); } })),
      field('飾る最大の個数', maxIn, '超えると、古くて安い飾りから入れ替わります（高いギフトほど長く残ります）。最初の値はツリー25・ほかは60'),
      field('入れ替わった飾り', yesNo('pile', '下に落ちて積もる（画面いっぱいまで）', 'その場で消える')),
      field('飾りの大きさ', select({ '0.7': '小さめ', '1': 'ふつう', '1.4': '大きめ' }, '1', e => { o.size = Number(e.target.value); update(); })),
      field('ギフトの絵', yesNo('pixel', 'ドット絵風にする', 'そのまま')),
      field('雪・花びらなど', yesNo('fx', '舞わせる', '舞わせない')),
      field('いちばん高いギフト', yesNo('top', 'てっぺんに飾る', '飾らない')),
      field('合計の表示', select({ none: 'なし', count: 'ギフトの個数', coins: 'コイン数' }, o.label, e => { o.label = e.target.value; update(); })),
      field('飾るギフト', el('div', { class: 'row' }, only, giftPicker(only)))),
    el('div', { class: 'row' }, url, el('button', { class: 'btn small', onclick: () => copy(url.textContent) }, 'コピー'), onPreview ? el('button', { class: 'btn small', onclick: () => onPreview(url.textContent) }, '👁 プレビューで見る') : null, el('span', { class: 'grow' }),
      el('button', { class: 'btn', onclick: guard(async () => { if (!confirm('飾りをすべて外しますか？（「ギフトが積み重なる演出」の中身も空になります。記録は消えません）')) return; await api('/api/jar/clear', { method: 'POST' }); toast('飾りを外しました'); }) }, '飾りを外す')),
    el('div', { class: 'row', style: 'margin-top:10px' }, decoRankButton(),
      el('span', { class: 'small muted grow' }, '飾られているギフトの、送った人ごとの順位です（1コイン＝1Pt）。')),
    el('div', { class: 'small muted', style: 'margin-top:6px' }, '右の「テストで送る」で試せます。'));
}

// =====================================================================
// ギフト演出（OBSに出す、ギフトに合わせた演出の設定とプレビュー）
// =====================================================================
function renderEffects() {
  const frame = el('iframe', { class: 'fxPreview', title: '演出のプレビュー' });
  const label = el('div', { class: 'small muted' });
  let timer = 0, shown = '';
  // 今さわっているカードの演出を、右に表示する（入力のたびに読み直さないよう少し待つ）
  const show = (url, now) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (url === shown) return;
      shown = url; frame.src = url.replace(origin(), '');
      frame.style.aspectRatio = url.includes('/overlay/jar') ? '1 / 1' : '3 / 4';
      label.textContent = url.includes('/overlay/jar') ? 'ギフトが積み重なる演出' : '季節の演出';
    }, now ? 0 : 400);
  };
  const deco = decoCard({ onUrl: u => show(u), onPreview: u => show(u, true) });
  const jar = jarCard({ onUrl: () => {}, onPreview: u => show(u, true) });
  show(deco.querySelector('.code').textContent, true);
  main.append(pageTitle('ギフト演出', 'effects'),
    hint('左で見た目を決めてURLをOBSに貼り、右で動きを確かめます。', 'effects'),
    el('div', { class: 'grid2' },
      el('div', {}, deco, jar),
      el('div', { class: 'fxSide' },
        el('div', { class: 'card' }, el('div', { class: 'row' }, el('h2', { class: 'grow' }, 'プレビュー'), label), frame, fxTestSend()))));
}
// プレビューで試すための、ギフトのテスト送信（これまでに届いたギフトから選ぶ）
function fxTestSend() {
  const pick = el('select', {}, el('option', { value: '' }, '読み込み中…'));
  const count = select({ 1: '1個', 5: '5個', 10: '10個', 30: '30個' }, '1', () => {});
  let gifts = [];
  api('/api/gifts').then(list => {
    gifts = list;
    pick.replaceChildren(...(list.length ? list.map((g, i) => el('option', { value: i }, `${g.label || g.name || '（名前なし）'}（${fmt(g.coins)}コイン）`)) : [el('option', { value: '' }, 'バラ（まだ届いたギフトがありません）')]));
  });
  const send = guard(async () => {
    const g = gifts[pick.value];
    await api('/api/test-event', { method: 'POST', body: { type: 'gift', giftName: g?.name || 'バラ', giftId: g?.id, coins: g?.coins || 1, count: count.value } });
  });
  return el('div', { style: 'margin-top:10px' },
    el('div', { class: 'row' }, pick, count, el('button', { class: 'btn', onclick: send }, '🎁 テストで送る')),
    el('div', { class: 'small muted', style: 'margin-top:6px' }, '配信中に送ると、OBSの演出にも出ます（URLに test=0 を付けると出ません）。'));
}

/** ギフト画像（小さな写しを使う。取れなければ元の画像） */
const giftImg = (url, px) => el('img', { src: `/gift-icon?s=${px * 2}&u=${encodeURIComponent(url)}`, width: px, height: px, loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', style: `width:${px}px;height:${px}px;object-fit:contain;vertical-align:middle` });

function giftNamesCard() {
  const box = el('div', { class: 'muted' }, '読み込み中…');
  const inputs = new Map();
  api('/api/gifts').then(list => {
    if (!list.length) { box.replaceChildren(el('div', { class: 'muted' }, 'まだギフトの記録がありません。配信でギフトが届くと、ここに並びます。')); return; }
    const names = S.settings.giftNamesJa ?? {}, auto = S.settings.giftNamesAuto ?? {};
    box.className = '';
    box.replaceChildren(el('table', {}, el('tr', {}, el('th', {}, ''), el('th', {}, '届いた名前'), el('th', { class: 'num' }, 'コイン'), el('th', {}, '日本語の表示名')),
      list.map(g => {
        const inp = el('input', { type: 'text', value: names[g.id] ?? '', placeholder: g.name || '', maxlength: 40, style: 'width:180px' });
        inputs.set(String(g.id), inp);
        return el('tr', {}, el('td', {}, g.icon ? giftImg(g.icon, 28) : ''),
          el('td', {}, g.name || '（名前なし）', el('span', { class: 'small muted' }, `　ID ${g.id}`)), el('td', { class: 'num' }, fmt(g.coins)),
          el('td', {}, inp, auto[g.id] && auto[g.id] === names[g.id] ? el('span', { class: 'tag', style: 'margin-left:6px', title: 'TikTok公式のライブ画面に表示された名前を、ギフトの画像で照合して入れました' }, '公式画面から') : null));
      })));
  }).catch(() => { box.textContent = '読み込めませんでした'; });
  const collect = el('input', { type: 'checkbox', checked: !!S.settings.collectGiftNames, disabled: !window.livedeck,
    onchange: guard(async e => { S.settings = await api('/api/settings', { method: 'POST', body: { collectGiftNames: e.target.checked } }); toast(e.target.checked ? '配信に接続している間、日本語名を集めます' : '日本語名の自動収集を止めました'); }) });
  return el('div', { class: 'card', id: 'giftNamesCard' }, el('h2', {}, '🈁 ギフトの日本語名'),
    hint('英語で届くギフト名に、日本語の名前を付けられます。', 'giftnames'),
    el('label', { class: 'row', style: 'margin:8px 0;gap:8px;align-items:flex-start' }, collect, el('div', {},
      el('div', { style: 'font-weight:700' }, 'TikTok公式のライブ画面から自動で集める'),
      el('div', { class: 'small muted' }, window.livedeck
        ? '配信中に投げられたギフトの日本語名を、空欄だけに自動で入れます（手で入れた名前は変えません）。'
        : 'この機能はアプリ版（インストールしたTemaLive）でだけ使えます。'))),
    box,
    el('div', { class: 'row', style: 'margin-top:8px' }, el('span', { class: 'grow' }),
      el('button', { class: 'btn primary', onclick: guard(async () => {
        const giftNamesJa = { ...(S.settings.giftNamesJa ?? {}) };
        for (const [id, inp] of inputs) { const v = inp.value.trim(); if (v) giftNamesJa[id] = v; else delete giftNamesJa[id]; }
        S.settings = await api('/api/settings', { method: 'POST', body: { giftNamesJa } });
        toast('日本語名を保存しました'); renderSettings();
      }) }, '保存')));
}

/** ギフトの受信状況：覚えているギフトの数、名前の分からないギフト、受け取れなかった通知 */
const MISS_REASON = { decode: '読み取れなかった', salvaged: '一部だけ読めた（数えています）', unknown: '知らない種類', unused: '数えていない種類', convert: '変換できなかった' };
function giftStatusCard() {
  const box = el('div', { class: 'muted' }, '読み込み中…');
  let data = null;
  api('/api/gifts/status').then(d => {
    data = d; box.className = '';
    const lost = d.missed.filter(m => m.method === 'WebcastGiftMessage' || (m.reason === 'unknown' && /Gift/.test(m.method)));
    box.replaceChildren(
      el('div', { style: 'margin:6px 0' }, d.catalog ? `覚えているギフト：${fmt(d.catalog + d.learned)}種類（一覧の最後の変化 ${dateTime(d.updated)}）` : 'ギフト一覧はまだありません。次に配信へ接続したときに自動で取ります。'),
      d.unknown.length
        ? el('div', {}, el('b', {}, '名前かコイン数がまだ分からないギフト'), el('table', {}, el('tr', {}, el('th', {}, 'ギフト'), el('th', { class: 'num' }, '個数'), el('th', {}, '最後に届いた日時')),
          d.unknown.map(g => el('tr', {}, el('td', {}, g.name), el('td', { class: 'num' }, fmt(g.count)), el('td', { class: 'small' }, dateTime(g.last))))))
        : el('div', { class: 'small muted' }, '名前かコイン数の分からないギフトはありません。'),
      el('div', { class: 'small', style: 'margin-top:6px' }, lost.length ? `最近30日に、読み取りに問題のあったギフトの通知：${fmt(lost.reduce((a, m) => a + m.count, 0))}件` : '最近30日に、読み取れなかったギフトの通知はありません。'),
      d.missed.length ? el('details', { style: 'margin-top:6px' }, el('summary', { class: 'small' }, `使わなかった通知の種類（${d.missed.length}）`),
        el('table', {}, el('tr', {}, el('th', {}, '種類'), el('th', {}, '理由'), el('th', { class: 'num' }, '件数'), el('th', {}, '最後の日時')),
          d.missed.map(m => el('tr', {}, el('td', { class: 'small' }, m.method), el('td', { class: 'small' }, MISS_REASON[m.reason] ?? m.reason), el('td', { class: 'num' }, fmt(m.count)), el('td', { class: 'small' }, dateTime(m.last)))))) : null);
  }).catch(() => { box.textContent = '読み込めませんでした'; });
  const report = () => [`TemaLive ${data.version} ギフトの受信状況（${dateTime(Date.now())}）`,
    `覚えているギフト: 一覧 ${data.catalog} / 届いて覚えた ${data.learned} / 最後の変化 ${data.updated ? dateTime(data.updated) : 'なし'}`,
    '不明なギフト:', ...(data.unknown.length ? data.unknown.map(g => `- ID ${g.id} ×${g.count} 最後 ${dateTime(g.last)}`) : ['- なし']),
    '使わなかった通知（30日）:', ...(data.missed.length ? data.missed.map(m => `- ${m.method} ${m.reason} ${m.count}件 最後 ${dateTime(m.last)}${m.shape ? ` [${m.shape}]` : ''}`) : ['- なし'])].join('\n');
  return el('div', { class: 'card', id: 'giftStatusCard' }, el('h2', {}, '🎁 ギフトの受信状況'),
    hint('新しいギフトは自動で覚えます。知らないギフトが届いても、個数は数えます。', 'newgifts'),
    box,
    el('div', { class: 'row', style: 'margin-top:8px' }, el('span', { class: 'grow small muted' }, 'ギフトが抜けるときは、この内容を配布元に送ってください（リスナーの名前などは入りません）。'),
      el('button', { class: 'btn', onclick: () => (data ? copy(report()) : toast('読み込み中です')) }, '報告用にコピー')));
}

function excludeCard() {
  const input = el('input', { type: 'text', value: S.settings.excludedGifts ?? '', placeholder: '例: Rose, 5655', style: 'width:320px' });
  return el('div', { class: 'card' }, el('h2', {}, '集計から外すギフト'),
    hint('ここに入れたギフトは記録には残りますが、コイン・個数・目標に数えません。', 'settings'),
    el('div', { class: 'row', style: 'margin:8px 0' },
      field('ギフト名またはID（カンマ区切り）', el('div', { class: 'row' }, input, giftPicker(input))),
      el('button', { class: 'btn primary', style: 'align-self:flex-end', onclick: guard(async () => {
        S.settings = await api('/api/settings', { method: 'POST', body: { excludedGifts: input.value } });
        toast(S.settings.excludedGifts ? '保存しました。集計を数え直しました' : '集計から外すギフトを解除しました'); renderSettings();
      }) }, '保存')));
}

function welcomeCard() {
  const w = S.settings.welcome ?? { regularVisits: 5, returningDays: 14 };
  const visits = el('input', { type: 'number', min: 2, max: 1000, value: w.regularVisits, style: 'width:80px' });
  const days = el('input', { type: 'number', min: 1, max: 3650, value: w.returningDays, style: 'width:80px' });
  return el('div', { class: 'card' }, el('h2', {}, '初見・常連の判定'),
    hint('その配信で最初に反応した人を、過去の記録から「初見」「久しぶり」「常連」に分けます。', 'listeners'),
    el('div', { class: 'row', style: 'margin:8px 0' },
      field('常連とみなす来訪回数', el('span', {}, '過去 ', visits, ' 回以上')),
      field('久しぶりとみなす日数', el('span', {}, days, ' 日以上来ていない')),
      el('button', { class: 'btn primary', style: 'align-self:flex-end', onclick: guard(async () => {
        S.settings = await api('/api/settings', { method: 'POST', body: { welcome: { regularVisits: visits.value, returningDays: days.value } } });
        toast('保存しました'); renderSettings();
      }) }, '保存')),
    el('div', { class: 'small muted' }, '「⚡ トリガー」の「初見・常連の来訪」で、歓迎のSEやメッセージを出せます。'));
}

// ---------- プロファイルのファイル（別のパソコンでも同じデータを使う） ----------
const profileSummary = (s, media) => (!s ? null : el('ul', {},
  el('li', {}, `配信の記録 ${fmt(s.sessions)}件`, s.lastSession ? `（最後の配信 ${dateTime(s.lastSession)}）` : ''),
  el('li', {}, `リスナー ${fmt(s.listeners)}人`),
  el('li', {}, `アカウント：${s.accounts.map(accountLabel).join('、') || 'なし'}`),
  media == null ? null : el('li', {}, `素材ファイル ${fmt(media)}件`)));
const savedBy = o => `${o?.savedAt ? dateTime(o.savedAt) + ' に保存' : ''}${o?.device ? `（${o.device}）` : ''}`;
const pf = (path, body = {}) => api('/api/profile-file/' + path, { method: 'POST', body });
async function reopenApp() {
  if (window.livedeck?.restart) { toast('データを入れ替えて、TemaLive を開き直しています…'); await window.livedeck.restart(); }
  else toast('用意ができました。TemaLive をいったん閉じて、開き直してください');
}
const PROFILE_STATE = { ok: '✅ 使えます', newer: '🆕 別のパソコンで更新されています', missing: '⚠ ファイルが見つかりません', error: '⚠ 読み書きできません', version: '⚠ TemaLive の更新が必要です', conflict: '⚠ どちらのデータを使うか選んでください' };

/** 左下の印・終了するときの進み具合・どちらを使うかの確認・設定の画面を、いまの状態に合わせる */
function renderProfileFile() {
  const p = S.profileFile ?? {}, nav = $('#navProfile');
  const warn = ['newer', 'missing', 'error', 'version', 'conflict'].includes(p.state);
  nav.replaceChildren(warn ? el('a', { class: 'updateLink', onclick: () => { if (p.state === 'conflict') { askLater = false; renderProfileFile(); } else document.querySelector('#nav button[data-tab=settings]').click(); } }, p.state === 'newer' ? '🆕 プロファイルが更新されています' : '⚠ プロファイルを確認')
    : p.saving && !p.closing ? el('span', {}, `💾 プロファイルに保存中… ${p.percent}%`) : '');
  let wait = $('#profileClosing');
  if (p.closing && p.saving) {
    if (!wait) {
      const skip = el('button', { class: 'btn', style: 'display:none', onclick: () => { if (confirm('保存せずに閉じますか？\nこのパソコンのデータは残り、次に開いて閉じるときに保存します。')) window.livedeck?.closeWithoutSaving(); } }, '保存せずに閉じる');
      wait = el('div', { id: 'profileClosing' }, el('div', { class: 'clipBox', style: 'width:min(420px,100%)' }, el('b', {}, 'プロファイルのファイルに保存しています…'), el('div', { class: 'pct' }), el('div', { class: 'small muted' }, '終わると自動で閉じます。USBメモリは、閉じてから抜いてください。'), skip));
      document.body.append(wait);
      setTimeout(() => { skip.style.display = ''; }, 15000);
    }
    wait.querySelector('.pct').textContent = p.percent + '%';
  } else wait?.remove();
  renderProfileAsk();
  const old = $('#profileState'); if (old) old.replaceWith(profileStateBox());
}

// 2台で別々に進んでいたとき：どちらを使うかを聞く
let askLater = false;
function renderProfileAsk() {
  const p = S.profileFile ?? {}, old = $('#profileAsk');
  const busy = ['connecting', 'live', 'reconnecting'].includes(S.status.state);
  if (p.state !== 'conflict' || p.done || p.closing || askLater || busy) { old?.remove(); return; }
  if (old) return;
  const act = (use, msg) => guard(async () => {
    if (!confirm(msg)) return;
    const buttons = [...wrap.querySelectorAll('button')]; buttons.forEach(b => { b.disabled = true; });
    try { const r = await pf('resolve', { use }); if (r.restart) await reopenApp(); else toast('このパソコンのデータを保存しました'); } finally { buttons.forEach(b => { b.disabled = false; }); }
  });
  const here = el('div', {});
  api('/api/profile-file').then(s => here.replaceChildren(profileSummary(s.current))).catch(() => {});
  const wrap = el('div', { id: 'profileAsk' }, el('div', { class: 'clipBox' },
    el('h2', { style: 'margin:0' }, 'どちらのデータを使いますか？'),
    el('div', { class: 'small muted' }, 'このパソコンとプロファイルのファイルで、データが別々に進んでいます。2つを1つに合わせることはできません。使わないほうも、このパソコンのバックアップに残します。'),
    el('div', { class: 'choice' }, el('b', {}, '📁 プロファイルのファイル'), el('div', { class: 'small muted' }, savedBy(p.other)), profileSummary(p.other?.summary) ?? el('div', { class: 'small muted' }, '（中身を読めません）'),
      el('div', {}, el('button', { class: 'btn primary', onclick: act('file', 'このパソコンのデータを、プロファイルのファイルの中身に置き換えて開き直します。よろしいですか？') }, 'ファイルのほうを使う'))),
    el('div', { class: 'choice' }, el('b', {}, '💻 このパソコンのデータ'), here,
      el('div', {}, el('button', { class: 'btn primary', onclick: act('here', 'プロファイルのファイルを、このパソコンのデータで上書きします。よろしいですか？') }, 'このパソコンのほうを使う'))),
    el('div', { class: 'row' }, el('span', { class: 'grow small muted' }, '選ぶまで、ファイルには保存しません。'), el('button', { class: 'btn', onclick: () => { askLater = true; renderProfileFile(); } }, 'あとで決める'))));
  document.body.append(wrap);
}

function profileStateBox() {
  const p = S.profileFile ?? {};
  if (!p.path) return el('div', { id: 'profileState' });
  const fix = { newer: ['開き直して読み込む', guard(reopenApp)], conflict: ['選ぶ', () => { askLater = false; renderProfileFile(); }],
    missing: ['この場所に作り直す', guard(async () => { if (confirm(p.path + '\nに、このパソコンのデータでファイルを作り直しますか？')) { await pf('resolve', { use: 'here' }); toast('保存しました'); } })] }[p.state];
  return el('div', { id: 'profileState' },
    el('div', { class: 'row', style: 'margin:8px 0' }, el('span', { class: 'code grow', style: 'word-break:break-all' }, p.path)),
    el('div', { class: 'row small' }, el('span', { class: p.state === 'ok' ? '' : 'profileWarn' }, p.saving ? `💾 保存中… ${p.percent}%` : PROFILE_STATE[p.state] ?? ''), el('span', { class: 'muted grow' }, p.savedAt ? `最後に読み書きした内容：${dateTime(p.savedAt)} の保存` : ''),
      fix ? el('button', { class: 'btn small primary', onclick: fix[1] }, fix[0]) : null),
    p.message ? el('div', { class: 'small profileWarn' }, p.message) : null);
}

function profileCard() {
  const panel = el('div'), undoRow = el('div'), linked = !!S.profileFile?.path;
  // 終わるまで押せないようにし、失敗したら案内を消す
  const step = (text, fn) => guard(async (...a) => {
    const buttons = [...card.querySelectorAll('button')]; buttons.forEach(b => { b.disabled = true; });
    try { panel.replaceChildren(el('div', { class: 'help' }, text)); await fn(...a); } catch (e) { panel.replaceChildren(); throw e; } finally { buttons.forEach(b => { b.disabled = false; }); }
  });
  const choose = mode => (window.livedeck?.chooseProfile ? window.livedeck.chooseProfile(mode) : Promise.resolve(prompt('ファイルの場所（最後が .temalive）')));
  const again = text => { toast(text); if (S.tab === 'settings') card.replaceWith(profileCard()); };
  const create = guard(async () => { const path = await choose('create'); if (path) await step('プロファイルのファイルを作っています…', async () => { S.profileFile = await pf('create', { path }); again('作りました。これからはこのファイルに保存します'); })(); });
  const open = guard(async () => { const path = await choose('open'); if (path) await step('ファイルを確かめています…', async () => {
    const r = await pf('open', { path }), empty = !r.current.sessions && !r.current.listeners;
    panel.replaceChildren(el('div', { class: 'help' },
      el('b', {}, 'このプロファイルを使います'), ` ${savedBy(r)}`, profileSummary(r.summary, r.media),
      empty ? null : el('div', {}, r.safe ? 'いまのデータは、いま使っているプロファイルのファイルに保存してあります。' : `このパソコンにあるデータ（配信の記録 ${fmt(r.current.sessions)}件・リスナー ${fmt(r.current.listeners)}人）は、この中身に置き換わります。置き換える前のデータは残し、あとで戻せます。`),
      r.onlyHere.count ? el('div', { class: 'profileWarn', style: 'margin:6px 0' }, `⚠ このパソコンにしか無い配信の記録が ${fmt(r.onlyHere.count)}件あります。2つのデータを1つに合わせることはできないので、置き換えると見えなくなります：`,
        el('ul', {}, r.onlyHere.sessions.map(s => el('li', {}, `${dateTime(s.started)}　${accountLabel(s.account)}`)), r.onlyHere.count > r.onlyHere.sessions.length ? el('li', {}, 'ほか') : null)) : null,
      r.needKey ? el('div', {}, '署名サービスのAPIキーは入っていないので、あとで「TikTok LIVEとの接続」に入れてください。') : null,
      el('div', { class: 'row', style: 'margin-top:8px' },
        el('button', { class: 'btn', onclick: guard(async () => { panel.replaceChildren(); await pf('cancel'); }) }, 'やめる'),
        el('button', { class: 'btn primary', onclick: step('入れ替えの用意をしています…', async () => { await pf('apply', { id: r.id }); await reopenApp(); }) }, 'これを使って開き直す'))));
  })(); });
  const card = el('div', { class: 'card', id: 'profileCard' }, el('h2', {}, 'プロファイル（別のパソコンでも同じデータを使う）'),
    hint('記録・名簿・目標・トリガー・素材を入れたファイルの場所を決めると、いつもそのファイルを使います。開いたときに読み込み、配信のあとと閉じるときに保存します。', 'profile'),
    profileStateBox(),
    el('div', { class: 'row', style: 'margin-top:8px' },
      linked ? el('button', { class: 'btn', onclick: guard(async () => { const r = await pf('save'); toast(r.saved ? '保存しました' : '変わったところはありません。保存済みです'); }) }, 'いま保存する') : null,
      el('button', { class: 'btn' + (linked ? '' : ' primary'), onclick: open }, linked ? '別のプロファイルを開く' : 'プロファイルを開く'),
      el('button', { class: 'btn', onclick: create }, '新しいファイルを作る'),
      linked ? el('button', { class: 'btn', onclick: guard(async () => { if (!confirm('このファイルを使うのをやめますか？\nファイルもこのパソコンのデータも、そのまま残ります。')) return; await pf('unlink'); S.profileFile = {}; again('このパソコンの中だけに保存します'); }) }, '使うのをやめる') : null),
    linked ? null : el('div', { class: 'small muted', style: 'margin-top:6px' }, '「新しいファイルを作る」は、いまのデータでファイルを作ります。いまはこのパソコンの中だけに保存しています。'),
    panel, undoRow);
  api('/api/profile-file').then(t => {
    if (t.undo) undoRow.replaceChildren(el('div', { class: 'row small muted', style: 'margin-top:8px' }, el('span', { class: 'grow' }, `${dateTime(t.undo.at)} に入れ替える前のデータが残っています。`),
      el('button', { class: 'btn small', onclick: () => { if (confirm(`${dateTime(t.undo.at)} に入れ替える前のデータと、そのときのプロファイルの指定に戻します。\nいまのデータも消さずに残します。戻して開き直しますか？`)) step('戻す用意をしています…', async () => { await pf('undo'); await reopenApp(); })(); } }, '入れ替える前に戻す')));
  }).catch(() => {});
  return card;
}

function portableCard() {
  const withMedia = el('input', { type: 'checkbox' });
  const file = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
  const preview = el('div');
  const download = guard(async () => {
    const res = await fetch('/api/export' + (withMedia.checked ? '?media=1' : ''));
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `エラー (${res.status})`);
    const blob = await res.blob();
    const a = el('a', { href: URL.createObjectURL(blob), download: `livedeck-settings-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast('書き出しました');
  });
  file.onchange = guard(async () => {
    const f = file.files[0]; file.value = '';
    if (!f) return;
    const text = await f.text();
    let b; try { b = JSON.parse(text); } catch { throw new Error('TemaLive の設定ファイルではありません'); }
    if (b?.format !== 'livedeck-settings') throw new Error('TemaLive の設定ファイルではありません');
    const media = Array.isArray(b.media) ? b.media.map(m => m?.name).filter(Boolean) : [];
    const mode = select({ merge: '今の設定に追加する（同じものは上書き）', replace: '今の目標・トリガーを消して置き換える' }, 'merge', () => {});
    const applySettings = el('input', { type: 'checkbox', checked: true });
    const overwrite = el('input', { type: 'checkbox' });
    preview.replaceChildren(el('div', { class: 'help', style: 'margin-top:10px' },
      el('div', {}, el('b', {}, f.name), `：目標 ${b.goals?.length ?? 0}件・トリガー ${b.triggers?.length ?? 0}件・素材 ${media.length}件`, b.exportedAt ? `（${dateTime(Date.parse(b.exportedAt))} に書き出し）` : ''),
      el('div', { class: 'row', style: 'margin:8px 0' }, mode),
      el('div', {}, el('label', { class: 'check' }, applySettings, 'コメント保存・自動再接続・初見の判定・OBSのアドレスも読み込む')),
      media.length ? el('div', {}, el('label', { class: 'check' }, overwrite, '同じ名前の素材ファイルがあれば上書きする')) : null,
      el('div', { class: 'row', style: 'margin-top:8px' },
        el('button', { class: 'btn', onclick: () => preview.replaceChildren() }, 'やめる'),
        el('button', { class: 'btn primary', onclick: guard(async () => {
          if (mode.value === 'replace' && !confirm('今の目標とトリガーは消えます。読み込みますか？')) return;
          const q = new URLSearchParams({ mode: mode.value, settings: applySettings.checked ? '1' : '0', overwriteMedia: overwrite.checked ? '1' : '0' });
          const r = await api('/api/import?' + q, { method: 'POST', body: true, raw: text });
          preview.replaceChildren();
          await load();
          const skipped = r.media.skipped.length ? `（同じ名前があったため ${r.media.skipped.length}件の素材は読み込んでいません）` : '';
          toast(`読み込みました：目標 ${r.goals}件・トリガー ${r.triggers}件・素材 ${r.media.written.length}件${skipped}`);
        }) }, '読み込む'))));
  });
  return el('div', { class: 'card' }, el('h2', {}, '目標・トリガーの書き出し・読み込み'),
    hint('今選んでいるアカウント（' + accountLabel(S.settings.account) + '）の目標・トリガーと素材だけを、1つのファイルにまとめます。記録は入らないので、ほかの配信者へのひな形にも使えます。', 'settings'),
    el('div', { class: 'row', style: 'margin-top:8px' },
      el('label', { class: 'check' }, withMedia, '素材ファイル（SE・動画）も含める'), el('span', { class: 'grow' }),
      el('button', { class: 'btn', onclick: download }, '書き出す'),
      el('button', { class: 'btn primary', onclick: () => file.click() }, 'ファイルから読み込む'), file),
    preview);
}

// ---------- 起動 ----------
load().then(connectEvents).catch(e => { main.replaceChildren(el('div', { class: 'empty' }, '読み込みに失敗しました：', e.message)); });

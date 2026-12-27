// TikTok LIVE の通知（tiktok-live-connector 2.x / proto v3）を、
// 保存・集計に必要な項目だけの形へ変換する。
// GlassPlay (AGPL-3.0) の events.mjs の考え方を流用：生データ・URLの認証値は保存しない。

export const text = (v, max = 100) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);

export function num(v, max = 1e12) {
  if (typeof v === 'bigint') v = Number(v);
  if (typeof v === 'string') { if (!/^\d+$/.test(v.trim())) return null; v = Number(v); }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.floor(v);
  return n >= 0 && n <= max ? n : null;
}

const id = v => { const s = text(v, 100); return s === '0' ? '' : s; };
const firstId = (...vs) => vs.map(id).find(Boolean) ?? '';

function avatarOf(u = {}) {
  const pick = m => (Array.isArray(m?.urlList) && m.urlList[0]) || (Array.isArray(m?.url) && m.url[0]) || null;
  const url = pick(u.avatarThumb) ?? pick(u.avatarMedium) ?? u.profilePictureUrl ?? null;
  return typeof url === 'string' && /^https:\/\//.test(url) ? url.slice(0, 1000) : null;
}

const SCENE_NAMES = { 8: 'USER_GRADE', 10: 'FANS' };

export const EVENT_TYPES = ['gift', 'like', 'follow', 'share', 'chat', 'member', 'roomUser', 'emote'];

// スタンプの種類（TikTokの emoteScene）。0=スーパーファン（サブスク）、1=ゲーム、2=ファンクラブ
const EMOTE_SCENES = { 0: 'super', SUBSCRIPTION: 'super', 1: 'game', GAME: 'game', 2: 'fanclub', FANS_CLUB: 'fanclub' };
function emotesOf(list) {
  return (Array.isArray(list) ? list : []).slice(0, 20).map(m => {
    const img = m?.image;
    const url = (Array.isArray(img?.urlList) && img.urlList[0]) || (Array.isArray(img?.url) && img.url[0]) || null;
    const emoteId = id(m?.emoteId);
    if (!emoteId) return null;
    // 知らない種類は番号を残す（あとで見分けるため）
    return { id: emoteId, scene: EMOTE_SCENES[m.emoteScene] ?? (Number.isInteger(m.emoteScene) ? 'other:' + m.emoteScene : 'other'), image: typeof url === 'string' && /^https:\/\//.test(url) ? url.slice(0, 1000) : null };
  }).filter(Boolean);
}

/** アイコン画像のURLから、画像そのものを表す部分（署名や大きさの指定を除いたファイル名）を取り出す。変わったかどうかの比較に使う */
export function avatarKey(url) {
  try {
    const last = new URL(url).pathname.split('/').pop() || '';
    return last.split('~')[0].replace(/\.(webp|jpe?g|png|gif|heic|avif|image)$/i, '').slice(0, 160) || null;
  } catch { return null; }
}

/** 表示しても何も見えない名前か（空白・ゼロ幅文字・特殊用途の文字・ハングルの空白文字だけ） */
export const isBlankName = s => !String(s ?? '').replace(/[\s\u00AD\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF]/g, '');

// 空でない値（中身のあるオブジェクト・配列・文字列・数値）が入っているか
function hasValue(v) {
  if (v == null || v === false || v === '' || v === 0) return false;
  if (Array.isArray(v)) return v.some(hasValue);
  if (typeof v === 'object') return Object.values(v).some(hasValue);
  return true;
}

/**
 * @returns {null | {type,at,msgId,userId,handle,nickname,avatar, ...}}
 */
export function normalize(type, p = {}, now = Date.now()) {
  if (!EVENT_TYPES.includes(type) || !p || typeof p !== 'object') return null;
  const u = p.user ?? {};
  const handle = text(u.displayId ?? u.uniqueId ?? p.uniqueId ?? '', 40);
  const rawNick = text(u.nickname ?? p.nickname ?? '', 40);
  // 見えない文字だけの名前（例：U+FFF4）は @ID で代用する
  const nickname = (isBlankName(rawNick) ? '' : rawNick) || handle || 'ゲスト';
  const userId = firstId(u.id, u.userId, p.userId) || (handle ? 'h:' + handle : '');
  const e = {
    type, at: now,
    msgId: firstId(p.common?.msgId, p.msgId, p.event?.msgId) || null,
    userId, handle, nickname, avatar: avatarOf(u),
    nickBlank: isBlankName(rawNick),
    bio: text(u.bioDescription ?? '', 300).trim(),   // プロフィールの文（届かないことも多い）
  };
  // 名前の横に出るバッジ：8=ギフターレベル、10=メンバー（ファンクラブ）レベル。フォローしているか（0=していない 1=フォロー 2=相互）
  const lv = scene => { const x = (Array.isArray(u.badgeList) ? u.badgeList : []).find(b => b && (b.sceneType === scene || b.sceneType === SCENE_NAMES[scene]));
    return num(x?.privilegeLogExtra?.level, 1000) || null; };
  e.gifterLevel = lv(8) ?? (num(u.payGrade?.level, 1000) || null);
  e.memberLevel = lv(10);
  e.followStatus = u.followInfo ? num(u.followInfo.followStatus, 10) : null;

  if (type === 'gift') {
    const g = p.gift ?? {}, x = p.extendedGiftInfo ?? {};
    e.giftId = firstId(p.giftId, g.id, x.id);
    e.giftName = text(g.name || x.name || p.giftName || '', 60).trim();   // 空のときは engine がギフト一覧から補う
    if (!e.giftId && e.giftName) e.giftId = 'name:' + e.giftName;
    if (!e.giftId) return null;
    e.coins = num(g.diamondCount || x.diamond_count || x.diamondCount || p.diamondCount, 1e7) || 0; // 1個あたり
    e.repeatCount = num(p.repeatCount ?? 1, 1e6) || 1;
    // type 1 = 連打（コンボ）できるギフト。途中経過が累計値で何度も届く。
    // 種類が分からないときも「連打できる」とみなす（増えた分だけ数えるので、1個ずつのギフトでも正しく数えられる）
    const gt = g.type ?? x.type ?? p.giftType;
    e.giftType = gt == null ? null : Number(gt);
    e.streakable = e.giftType == null || e.giftType === 1;
    e.groupId = id(p.groupId);
    e.repeatEnd = Number(p.repeatEnd) === 1 || p.repeatEnd === true;
    e.toUserId = firstId(p.toUser?.id, p.toUserId);
    const img = g.image ?? g.icon ?? x.image;
    const icon = (Array.isArray(img?.urlList) && img.urlList[0]) || (Array.isArray(img?.url_list) && img.url_list[0]) || null;
    e.giftIcon = typeof icon === 'string' && /^https:\/\//.test(icon) ? icon.slice(0, 1000) : null;
    // ランダムギフトの手がかり。受信データの定義にはあるが、実際に付いてくるかは未確認なので、
    // 普通のギフトと違う値が来たときはそのまま残して後から確かめられるようにする
    const inBox = [...(p.giftsInBox?.giftsInfoInBox ?? []), ...(g.giftBoxInfo?.giftInfosInBox ?? [])].map(x => id(x?.giftId)).filter(Boolean);
    const bubble = text(g.randomEffectInfo?.randomGiftBubble?.displayText || g.randomEffectInfo?.randomGiftPanelBanner?.displayText || '', 100);
    e.random = g.isRandomGift === true || g.isBoxGift === true || inBox.length > 0 || hasValue(g.randomEffectInfo);
    const flags = {};
    if (p.salvaged) flags.salvaged = true;   // 部品が読めなかった通知から拾ったもの
    if (g.isRandomGift) flags.isRandomGift = true;
    if (g.isBoxGift) flags.isBoxGift = true;
    if (Number(g.giftSubType)) flags.giftSubType = Number(g.giftSubType);
    if (Number(g.giftLabelType)) flags.giftLabelType = Number(g.giftLabelType);
    if (inBox.length) flags.giftsInBox = inBox.slice(0, 20);
    if (bubble) flags.randomText = bubble;
    if (hasValue(g.randomEffectInfo)) flags.randomEffect = true;
    e.giftFlags = Object.keys(flags).length ? flags : null;
    e.randomInBox = inBox; e.randomText = bubble;
  }
  if (type === 'like') {
    e.count = num(p.count ?? p.likeCount, 1e6) ?? 1;
    e.roomTotal = num(p.total ?? p.totalLikeCount, 1e12);
  }
  if (type === 'chat') { e.comment = text(p.content ?? p.comment, 300); e.emotes = emotesOf((p.emotes ?? []).map(x => x?.emote)); }
  if (type === 'emote') { e.emotes = emotesOf(p.emoteList ?? p.emotes); if (!e.emotes.length) return null; }
  if (type === 'roomUser') e.viewers = num(p.total ?? p.viewerCount, 1e9);
  if (type === 'roomUser') { e.userId = ''; e.nickname = ''; e.handle = ''; }
  if (type !== 'roomUser' && type !== 'gift' && !e.userId) return null;   // ギフトは、送った人が分からなくても数える
  return e;
}

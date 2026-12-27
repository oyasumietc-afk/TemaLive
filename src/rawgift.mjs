// 受信部品が読み取れなかったギフトの通知から、数えるのに要る項目だけを自分で拾う。
// TikTok が通知の形を変えると、部品は通知を丸ごと捨てて何も知らせない。ここでは壊れている部分を飛ばして読めるところだけ読む。
// 通知の形（protobuf）：項目番号と種類（0=数 1=8バイト 2=長さ付き 5=4バイト）が並んだもの。

/** @returns {{ fields: Map<number, Array<bigint|Uint8Array>>, shape: string, broken: boolean }} */
export function readFields(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
  const fields = new Map(), shape = new Set();
  let pos = 0, broken = false;
  const varint = () => {
    let v = 0n;
    for (let i = 0; i < 10; i++) {
      if (pos >= b.length) throw new Error('EOF');
      const x = b[pos++]; v |= BigInt(x & 0x7f) << BigInt(7 * i);
      if (!(x & 0x80)) return BigInt.asUintN(64, v);
    }
    throw new Error('VARINT');
  };
  try {
    while (pos < b.length) {
      const tag = Number(varint()), no = Math.floor(tag / 8), wt = tag % 8;
      if (!no) throw new Error('TAG');
      let v;
      if (wt === 0) v = varint();
      else if (wt === 1 || wt === 5) { const n = wt === 1 ? 8 : 4; if (pos + n > b.length) throw new Error('EOF'); v = b.subarray(pos, pos += n); }
      else if (wt === 2) { const n = Number(varint()); if (pos + n > b.length) throw new Error('EOF'); v = b.subarray(pos, pos += n); }
      else throw new Error('WIRE');
      if (!fields.has(no)) fields.set(no, []);
      fields.get(no).push(v);
      shape.add(`${no}:${wt}`);
    }
  } catch { broken = true; }
  return { fields, shape: [...shape].slice(0, 80).join(' '), broken };
}

const first = (m, no) => m.fields.get(no)?.[0];
const int = (m, no) => { const v = first(m, no); return typeof v === 'bigint' ? v.toString() : undefined; };
const str = (m, no) => { const v = first(m, no); return v instanceof Uint8Array ? new TextDecoder().decode(v) : undefined; };
const sub = (m, no) => { const v = first(m, no); return v instanceof Uint8Array ? readFields(v) : null; };
const image = m => {
  const urls = (m?.fields.get(1) ?? []).filter(v => v instanceof Uint8Array).map(v => new TextDecoder().decode(v)).filter(u => u.startsWith('https://'));
  return urls.length ? { urlList: urls } : undefined;
};

/** 読めるところだけで組み立てたギフトの通知（normalize に渡せる形）。ギフトの番号が読めなければ null */
export function salvageGift(payload) {
  const m = readFields(payload);
  const common = sub(m, 1), user = sub(m, 7), gift = sub(m, 15);
  const giftId = [int(m, 2), gift && int(gift, 5)].find(x => x && x !== '0');
  if (!giftId) return null;
  return {
    salvaged: true, giftId,
    common: { msgId: common ? int(common, 2) : undefined },
    repeatCount: int(m, 5) ?? 1, repeatEnd: Number(int(m, 9) ?? 0), groupId: int(m, 11),
    user: user ? { id: int(user, 1), nickname: str(user, 3), displayId: str(user, 38), avatarThumb: image(sub(user, 9)) } : undefined,
    gift: gift ? { id: giftId, name: str(gift, 16), diamondCount: int(gift, 12), type: int(gift, 11), image: image(sub(gift, 1)) } : undefined,
  };
}

/** 通知の形だけ（項目番号と種類）。中身・名前などの値は含まない */
export const shapeOf = payload => readFields(payload).shape.slice(0, 400);

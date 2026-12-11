// 新しい版のお知らせ：配布先（GitHub の Releases）に、今より新しい版が出ているかを確かめる。
// 新しい版のインストーラー（TemaLive-Setup-版.exe）が見つかれば、その場所と SHA-256 を覚えておき、
// アプリ版では起動時に「更新しますか」と聞いて、ダウンロード→確認→実行まで行う（downloadInstaller）。
// 確かめる先は package.json の "temalive": { "updateRepo": "持ち主/リポジトリ名" }。空なら何もしない。
import { createWriteStream, renameSync, rmSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** "v1.2.3" / "1.2.3" を比べる。a が新しければ正、同じなら 0 */
export function compareVersions(a, b) {
  const p = v => String(v ?? '').trim().replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export const validRepo = r => typeof r === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r);

export function createUpdateChecker({ version, repo, fetchImpl = globalThis.fetch, interval = 6 * 60 * 60 * 1000, onChange = () => {} }) {
  let status = validRepo(repo) ? { state: 'idle', version } : { state: 'unconfigured', version };
  let timer = null, running = null;
  const set = s => { status = { version, checkedAt: Date.now(), ...s }; onChange(status); return status; };

  async function check() {
    if (!validRepo(repo)) return status;
    if (running) return running;
    running = (async () => {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'TemaLive-update-check' },
          signal: AbortSignal.timeout(15000),
        });
        if (res.status === 404) return set({ state: 'current' });   // まだ1つも公開していない
        if (!res.ok) return set({ state: 'failed' });
        const r = await res.json();
        const latest = String(r.tag_name ?? '').replace(/^v/i, '');
        const page = typeof r.html_url === 'string' && r.html_url.startsWith(`https://github.com/${repo}/`) ? r.html_url : `https://github.com/${repo}/releases/latest`;
        if (!latest || compareVersions(latest, version) <= 0) return set({ state: 'current', latest });
        return set({ state: 'available', latest, url: page, notes: String(r.body ?? '').slice(0, 2000), publishedAt: r.published_at ?? null, installer: pickInstaller(r.assets, repo, latest) });
      } catch {
        return set({ state: 'failed' });
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    status: () => status,
    check,
    start(firstDelay = 10000) {
      if (!validRepo(repo) || timer) return;
      setTimeout(check, firstDelay).unref?.();
      timer = setInterval(check, interval); timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

/** リリースの添付ファイルから、その版のインストーラーを選ぶ。場所・名前・大きさ・SHA-256 がそろっていなければ null */
export function pickInstaller(assets, repo, latest) {
  const want = `TemaLive-Setup-${latest}.exe`;
  const a = (Array.isArray(assets) ? assets : []).find(x => x?.name === want);
  if (!a) return null;
  const url = String(a.browser_download_url ?? '');
  const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest ?? ''))?.[1]?.toLowerCase();
  const size = Number(a.size);
  if (!url.startsWith(`https://github.com/${repo}/releases/download/`) || !sha256 || !Number.isInteger(size) || size <= 0 || size > 1e9) return null;
  return { name: want, url, size, sha256 };
}

/** インストーラーをダウンロードし、大きさと SHA-256 が合ったものだけを残してその場所を返す */
export async function downloadInstaller(installer, dir, { fetchImpl = globalThis.fetch, onProgress = () => {}, timeout = 30 * 60 * 1000 } = {}) {
  if (!installer?.url || !installer?.sha256 || !/^TemaLive-Setup-[\d.]+\.exe$/.test(installer.name ?? '')) throw new Error('INSTALLER_INFO');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, installer.name), part = file + '.part';
  const res = await fetchImpl(installer.url, { headers: { 'user-agent': 'TemaLive-update' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
  if (!res.ok || !res.body) throw new Error('DOWNLOAD_HTTP_' + res.status);
  const hash = createHash('sha256'), out = createWriteStream(part);
  let got = 0, writeError = null;
  out.on('error', e => { writeError ??= e; });   // 書き込みの失敗は下でまとめて扱う（取り消したあとの失敗で落ちないように）
  try {
    for await (const chunk of res.body) {
      got += chunk.length;
      if (got > installer.size) throw new Error('DOWNLOAD_TOO_BIG');
      hash.update(chunk);
      if (writeError) throw writeError;
      if (!out.write(chunk)) await new Promise(r => { const go = () => { out.off('drain', go); out.off('error', go); r(); }; out.on('drain', go); out.on('error', go); });
      onProgress(got / installer.size);
    }
    await new Promise((ok, ng) => out.end(err => (err || writeError ? ng(err || writeError) : ok())));
    if (got !== installer.size) throw new Error('DOWNLOAD_SIZE');
    if (hash.digest('hex') !== installer.sha256) throw new Error('DOWNLOAD_HASH');
    rmSync(file, { force: true });
    renameSync(part, file);
    return file;
  } catch (e) {
    if (!out.closed) await new Promise(r => { out.once('close', r); out.destroy(); });
    rmSync(part, { force: true });
    throw e;
  }
}

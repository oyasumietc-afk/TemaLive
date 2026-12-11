// 新しい版のお知らせ：配布先（GitHub の Releases）に、今より新しい版が出ているかだけを確かめる。
// ダウンロードや入れ替えはしない（ページを開いて、利用者が自分でインストーラーを実行する）。
// 確かめる先は package.json の "livedeck": { "updateRepo": "持ち主/リポジトリ名" }。空なら何もしない。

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
        return set({ state: 'available', latest, url: page, notes: String(r.body ?? '').slice(0, 2000), publishedAt: r.published_at ?? null });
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

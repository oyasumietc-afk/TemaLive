// 公開用のフォルダ（publish/）に、TemaLive のファイルだけを写す。
// 写すのは git で管理しているファイルと、まだ管理していない新しいファイル（.gitignore で除外したものは除く）。
// 開発用の設定（.claude/）は写さない。publish/ の中の .git は残すので、そこで公開用の履歴を続けられる。
// 使い方：node scripts/export-public.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, copyFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'publish');
const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
const files = [...new Set([...git(['ls-files']), ...git(['ls-files', '--others', '--exclude-standard'])])]
  .filter(f => !f.startsWith('.claude/') && !f.startsWith('publish/'))
  .filter(f => { try { return statSync(join(ROOT, f)).isFile(); } catch { return false; } })   // 消したファイルは写さない
  .sort();

// 前に写したもののうち、今は無いファイルを消す（.git は残す）
const keep = new Set(files.map(f => f.split('/').join(sep)));
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(d => d.name === '.git' && dir === OUT ? [] : d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]);
mkdirSync(OUT, { recursive: true });
let removed = 0;
for (const f of walk(OUT)) if (!keep.has(relative(OUT, f))) { rmSync(f); removed++; }

for (const f of files) {
  const to = join(OUT, f);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(ROOT, f), to);
}
console.log(`publish/ に ${files.length} 個のファイルを写しました（消したもの ${removed} 個）`);

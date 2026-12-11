// インストーラーに同梱する、対応するソースコードのZIP（AGPL）を作る。
// npm run build:win の前に自動で実行される。公開用フォルダ（publish/）と同じ中身を固める。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
execFileSync(process.execPath, [join(ROOT, 'scripts', 'export-public.mjs')], { stdio: 'inherit' });
const src = join(ROOT, 'publish'), outDir = join(ROOT, 'dist-source'), out = join(outDir, 'TemaLive-source.zip');
mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) if (f.endsWith('-source.zip')) rmSync(join(outDir, f));   // 古い名前のZIPも消す
// Windows 標準の tar で固める（どのOSでも開けるよう、区切りは / になる）
const items = readdirSync(src).filter(n => n !== '.git');
const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
execFileSync(tar, ['-a', '-c', '-f', out, '-C', src, ...items], { stdio: 'inherit' });
if (!existsSync(out)) throw new Error('ソースZIPを作れませんでした');
console.log('ソースZIP：' + out);

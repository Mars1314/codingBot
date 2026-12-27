// 把要在窗口里用的第三方文件拷进 dist：pdf.js（把文档导出的 PDF 画成图片、取 PDF 里的文字，见 src/office.ts）。
// 只拷用得到的：压缩过的主文件和 worker、中日韩文字要的 CMap、标准字体、解码图片用的 wasm（约 5 MB；整个包有 36 MB）。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = [path.join(here, 'node_modules', 'pdfjs-dist'), path.join(here, '..', 'node_modules', 'pdfjs-dist')].find((d) => existsSync(path.join(d, 'package.json')));
if (!pkgDir) {
  console.error('[vendor] 没找到 pdfjs-dist，先在仓库根目录 npm install');
  process.exit(1);
}
const version = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version;
const out = path.join(here, 'dist', 'pdfjs');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ['build/pdf.min.mjs', 'build/pdf.worker.min.mjs']) cpSync(path.join(pkgDir, f), path.join(out, path.basename(f)));
for (const d of ['cmaps', 'standard_fonts', 'wasm']) cpSync(path.join(pkgDir, d), path.join(out, d), { recursive: true });
cpSync(path.join(pkgDir, 'LICENSE'), path.join(out, 'LICENSE'));
console.log(`[vendor] pdf.js ${version} → dist/pdfjs`);

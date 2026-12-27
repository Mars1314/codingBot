// 组装打包用的 app 目录：dist/ static/ server/ web/ + package.json + 生产依赖
// 用法：node stage.mjs [输出目录]   （先在仓库根目录 npm run build）
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'desktop', 'pack', 'stage'));
// Windows 版还要有「操控电脑」的帮手（desktop/native/build.mjs 编译）：编译机上缺 csc.exe 时它只警告、不报错，在这里拦下，免得发出去的版本用不了操控电脑
const required = ['server/dist/index.js', 'web/dist/index.html', 'desktop/dist/main.js', ...(process.platform === 'win32' ? ['desktop/dist/native/maban-uia.exe'] : [])];
for (const p of required) {
  if (!existsSync(path.join(root, p))) throw new Error(`缺少 ${p}，请先 npm run build`);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const dpkg = JSON.parse(readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
const spkg = JSON.parse(readFileSync(path.join(root, 'server/package.json'), 'utf8'));
// 服务端依赖装在 app 根目录：server/index.js 向上查找 node_modules 即可，electron-builder 也会把它们打进包。
// 桌面版主进程自己的运行时依赖（electron-updater）也装在这里。
writeFileSync(
  path.join(out, 'package.json'),
  JSON.stringify({ name: 'codingbot', productName: '码班', version: dpkg.version, description: dpkg.description, main: 'dist/main.js', author: '码班', dependencies: { ...spkg.dependencies, ...(dpkg.dependencies ?? {}) } }, null, 2),
);
cpSync(path.join(root, 'desktop/dist'), path.join(out, 'dist'), { recursive: true });
cpSync(path.join(root, 'desktop/static'), path.join(out, 'static'), { recursive: true });
cpSync(path.join(root, 'web/dist'), path.join(out, 'web'), { recursive: true });
cpSync(path.join(root, 'server/dist'), path.join(out, 'server'), { recursive: true });
writeFileSync(path.join(out, 'server/package.json'), JSON.stringify({ type: 'module' }));
execSync('npm install --omit=dev --no-audit --no-fund', { cwd: out, stdio: 'inherit' });

// 裁剪运行时不需要的 .d.ts / .map / @types，减小 app.asar 体积
function pruneNodeModules(dir) {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === '@types') {
        rmSync(p, { recursive: true, force: true });
      } else {
        pruneNodeModules(p);
      }
    } else if (ent.isFile() && /\.(d\.ts|d\.mts|d\.cts|map)$/i.test(ent.name)) {
      rmSync(p, { force: true });
    }
  }
}
pruneNodeModules(path.join(out, 'node_modules'));

// 文档脚本只在 Node 里 require 这几个库：给浏览器用的打包文件不用带（exceljs/dist 约 6 MB；docx 的 umd / iife / mjs 约 14 MB，
// Node 按 package.json 的 exports 走 dist/*.cjs）
rmSync(path.join(out, 'node_modules', 'exceljs', 'dist'), { recursive: true, force: true });
const docxDist = path.join(out, 'node_modules', 'docx', 'dist');
if (existsSync(docxDist)) {
  for (const f of readdirSync(docxDist)) if (/\.(umd\.cjs|iife\.js|mjs)$/.test(f)) rmSync(path.join(docxDist, f), { force: true });
}
console.log('staged ->', out);

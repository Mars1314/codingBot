// 组装打包用的 app 目录：dist/ static/ server/ web/ + package.json + 生产依赖
// 用法：node stage.mjs [输出目录]   （先在仓库根目录 npm run build）
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'desktop', 'pack', 'stage'));
for (const p of ['server/dist/index.js', 'web/dist/index.html', 'desktop/dist/main.js']) {
  if (!existsSync(path.join(root, p))) throw new Error(`缺少 ${p}，请先 npm run build`);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const dpkg = JSON.parse(readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
const spkg = JSON.parse(readFileSync(path.join(root, 'server/package.json'), 'utf8'));
// 服务端依赖装在 app 根目录：server/index.js 向上查找 node_modules 即可，electron-builder 也会把它们打进包
writeFileSync(
  path.join(out, 'package.json'),
  JSON.stringify({ name: 'codingbot', productName: 'codingBot', version: dpkg.version, description: dpkg.description, main: 'dist/main.js', author: 'codingBot', dependencies: spkg.dependencies }, null, 2),
);
cpSync(path.join(root, 'desktop/dist'), path.join(out, 'dist'), { recursive: true });
cpSync(path.join(root, 'desktop/static'), path.join(out, 'static'), { recursive: true });
cpSync(path.join(root, 'web/dist'), path.join(out, 'web'), { recursive: true });
cpSync(path.join(root, 'server/dist'), path.join(out, 'server'), { recursive: true });
writeFileSync(path.join(out, 'server/package.json'), JSON.stringify({ type: 'module' }));
execSync('npm install --omit=dev --no-audit --no-fund', { cwd: out, stdio: 'inherit' });
console.log('staged ->', out);

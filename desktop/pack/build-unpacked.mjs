// 自己组装 release/win-unpacked，不经过 electron-builder 的 packing 阶段。
// 原因：这台机器上 electron-builder 在 copy 完 electron 后立刻改 maban.exe，会报
// `UNKNOWN: unknown error, open ...maban.exe`（asar integrity 写入），复现 4 次；
// 同一个写入单独跑却能成功，说明是它自己留下的文件句柄。这里改成确定性流程：
//   拷贝 electron → 改 exe 名 → 打 app.asar → 写图标/版本 → 交给 electron-builder 只出 NSIS。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { appUpdateYml, readPublishConfig, updaterCacheDirName } from './release-tools.mjs';
const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const stage = path.join(here, 'stage');
const out = path.join(here, 'release', 'win-unpacked');
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
// electron 的 npm 包（45 起）安装时不下载程序本体，第一次用到才下；刚 npm ci 完的机器（例如 GitHub Actions）还没有 dist。
// 它自带的 install.js 在已经下好、版本对得上时直接退出，否则按 checksums.json 校验着下载、解压到 dist。
execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')], { stdio: 'inherit' });

for (const p of [stage, electronDist]) {
  if (!existsSync(p)) throw new Error(`缺少 ${p}`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(electronDist, out, { recursive: true });

const from = path.join(out, 'electron.exe');
const to = path.join(out, 'maban.exe');
if (!existsSync(from)) throw new Error(`electron.exe 不存在：${from}`);
renameSync(from, to);

// 只保留中英文界面语言包，省掉 ~45 MB 用不到的 Chromium 多语言资源
const localesDir = path.join(out, 'locales');
if (existsSync(localesDir)) {
  const keep = new Set(['zh-CN.pak', 'en-US.pak']);
  for (const name of readdirSync(localesDir)) {
    if (!keep.has(name)) rmSync(path.join(localesDir, name), { force: true });
  }
}
rmSync(path.join(out, 'resources', 'default_app.asar'), { force: true });

// app.asar：整个 stage（dist / static / web / server / node_modules / package.json）
// .exe 放在 app.asar.unpacked：asar 里面的程序启动不了（「操控电脑」的帮手 dist/native/maban-uia.exe 要从这里启动）
const asarPath = path.join(out, 'resources', 'app.asar');
rmSync(asarPath, { force: true });
await asar.createPackageWithOptions(stage, asarPath, { unpack: '**/*.{node,wasm,exe}' });
// 自动更新的配置：electron-updater 从 resources/app-update.yml 知道去哪个仓库查新版本。
// 平时由 electron-builder 的 packing 阶段写，我们跳过了那一步，所以自己按 electron-builder.yml 的 publish 写一份。
const publish = readPublishConfig(readFileSync(path.join(here, 'electron-builder.yml'), 'utf8'));
const stagedName = JSON.parse(readFileSync(path.join(stage, 'package.json'), 'utf8')).name;
writeFileSync(path.join(out, 'resources', 'app-update.yml'), appUpdateYml(publish, updaterCacheDirName(stagedName)), 'utf8');

console.log('win-unpacked 组装完成:', out);
console.log('exe:', to);
console.log('asar:', asarPath);

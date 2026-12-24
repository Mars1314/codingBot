// 在 macOS 上打 Apple 芯片（arm64）版的 dmg：release/Maban-<版本>-arm64.dmg。
// 用法：先在仓库根目录 npm run build，再在这里 node stage.mjs && node build-mac.mjs（npm run dist:mac 就是这两步）。
//
// Windows 上 electron-builder 改 exe 时会锁住文件，所以那边自己组装 win-unpacked（见 build-unpacked.mjs）；
// macOS 上没有这个问题，打包、签名、出 dmg 都交给 electron-builder。
// 签名：钥匙串里有 Developer ID Application 证书（或者设了 CSC_LINK）就用证书签；没有的话 electron-builder
// 对 arm64 自动改用 ad-hoc 签名，本机能直接运行，别的 Mac 下载后第一次打开要手动允许。
//
// .app 先打到系统临时目录里，签名、自检都在那里做，最后只把 dmg 拷回 release/：
// 仓库放在 iCloud 同步的文件夹（例如桌面、文稿）里时，iCloud 会给新建的 .app、.framework 目录加上 Finder 信息，
// codesign 碰到就报「resource fork, Finder information, or similar detritus not allowed」（2026-12-24 在本机复现）。
// 自检用临时的数据目录、userData 和钥匙串，不碰这台机器上已经装好的码班和它的数据。
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { macReleaseAssets } from './release-tools.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
if (process.platform !== 'darwin') throw new Error('Mac 版只能在 macOS 上打（要用 codesign 和 hdiutil）');
const stagePkg = path.join(here, 'stage', 'package.json');
if (!existsSync(stagePkg)) throw new Error('缺少 stage，先运行 node stage.mjs');
const { version } = JSON.parse(readFileSync(stagePkg, 'utf8'));
const require = createRequire(import.meta.url);
let builder;
try {
  builder = require('electron-builder');
} catch {
  throw new Error('缺少 electron-builder，先运行 npm --prefix desktop/pack ci');
}

// electron 的 npm 包（45 起）安装时不下载程序本体，第一次用到才下（见 build-unpacked.mjs）
execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')], { stdio: 'inherit' });

const work = mkdtempSync(path.join(os.tmpdir(), 'maban-mac-'));
const out = path.join(work, 'release');
console.log('打包目录:', out);
// 配置照常从 electron-builder.yml 读，这里只把输出目录换到临时目录
await builder.build({
  projectDir: here,
  targets: builder.Platform.MAC.createTarget(null, builder.Arch.arm64),
  config: { directories: { output: out } },
  publish: 'never',
});

const appDir = path.join(out, 'mac-arm64');
const apps = existsSync(appDir) ? readdirSync(appDir).filter((n) => n.endsWith('.app')) : [];
if (apps.length !== 1) throw new Error(`${appDir} 里应该正好有一个 .app，实际是：${apps.join('、') || '没有'}`);
const app = path.join(appDir, apps[0]);
const [dmg] = macReleaseAssets(version);
const builtDmg = path.join(out, path.basename(dmg));
if (!existsSync(builtDmg)) throw new Error(`打包结果里缺少 ${builtDmg}`);

// 签名要完整有效：Apple 芯片上签名坏了的程序根本打不开
execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
const sig = spawnSync('codesign', ['-dv', app], { encoding: 'utf8' }).stderr ?? '';
const signedBy = /Signature=adhoc/.test(sig) ? 'ad-hoc' : (/Authority=(.+)/.exec(sig)?.[1] ?? '未知');

// 自检：打出来的程序能起服务、界面渲染得出来（main.ts 的 --self-test）
const plist = path.join(app, 'Contents', 'Info.plist');
const exe = path.join(app, 'Contents', 'MacOS', execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim());
const resultFile = path.join(work, 'selftest', 'result.json');
mkdirSync(path.dirname(resultFile), { recursive: true });
const run = spawnSync(exe, [`--self-test=${resultFile}`, `--user-data-dir=${path.join(work, 'selftest', 'user-data')}`, '--use-mock-keychain'], {
  env: { ...process.env, CODINGBOT_HOME: path.join(work, 'selftest', 'home') },
  stdio: ['ignore', 'ignore', 'pipe'],
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  timeout: 120_000,
});
const report = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null;
if (report?.ok !== true) {
  console.error(`打出来的程序自检没通过（退出码 ${run.status ?? run.signal}${run.error ? `，${run.error.message}` : ''}），打包目录留着：${work}`);
  if (report) console.error(JSON.stringify(report, null, 2));
  else console.error(String(run.stderr ?? '').slice(-3000));
  process.exit(1);
}

mkdirSync(path.dirname(dmg), { recursive: true });
copyFileSync(builtDmg, dmg);
rmSync(work, { recursive: true, force: true });

console.log(`签名：${signedBy}`);
console.log(`自检通过：服务起来了（端口 ${report.port}），界面渲染出来了`);
console.log('dmg:', dmg, `${(statSync(dmg).size / 1024 / 1024).toFixed(1)} MB`);

// 编译「操控电脑」用的 Windows 帮手 maban-uia.exe（desktop/native/uia/MabanUia.cs）。
// 只用 Windows 自带的东西：.NET Framework 4 的 csc.exe，加上从系统 UIAutomationCore.dll 生成的 COM 接口。
// 不是 Windows（Mac 上打包）就跳过：Mac 版没有这个功能。源码没变就不重新编译。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', 'dist', 'native');
const exe = path.join(out, 'maban-uia.exe');
const stamp = path.join(out, 'maban-uia.hash');

if (process.platform !== 'win32') {
  console.log('[native] 不是 Windows，跳过 maban-uia.exe');
  process.exit(0);
}

const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
const csc = [path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')].find((p) => existsSync(p));
const typeLib = path.join(windir, 'System32', 'UIAutomationCore.dll');
if (!csc || !existsSync(typeLib)) {
  console.warn('[native] 这台机器上没有 .NET Framework 4 的 csc.exe 或 UIAutomationCore.dll，跳过 maban-uia.exe（操控电脑用不了）');
  process.exit(0);
}

const sources = ['uia/MabanUia.cs', 'uia/TlbImport.cs', 'uia/OfficeExport.cs'].map((f) => path.join(here, f));
const hash = createHash('sha256');
for (const f of [...sources, fileURLToPath(import.meta.url)]) hash.update(readFileSync(f));
const lib = statSync(typeLib);
hash.update(`${lib.size}:${lib.mtimeMs}`);
const digest = hash.digest('hex');
if (existsSync(exe) && existsSync(stamp) && readFileSync(stamp, 'utf8') === digest) {
  console.log('[native] maban-uia.exe 没变，不用重新编译');
  process.exit(0);
}

mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(path.join(os.tmpdir(), 'maban-uia-build-'));
const run = (file, args) => execFileSync(file, args, { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).toString();
try {
  const t0 = Date.now();
  run(csc, ['/nologo', '/target:exe', `/out:${path.join(tmp, 'TlbImport.exe')}`, sources[1]]);
  run(path.join(tmp, 'TlbImport.exe'), [typeLib, path.join(tmp, 'Interop.UIAutomationClient.dll')]);
  run(csc, [
    '/nologo',
    '/optimize+',
    '/target:exe',
    '/platform:anycpu',
    `/out:${exe}`,
    `/link:${path.join(tmp, 'Interop.UIAutomationClient.dll')}`,
    '/r:System.Web.Extensions.dll',
    '/r:System.Drawing.dll',
    // OfficeExport.cs 用 dynamic 调 Office / WPS 的自动化接口
    '/r:System.Core.dll',
    '/r:Microsoft.CSharp.dll',
    sources[0],
    sources[2],
  ]);
  writeFileSync(stamp, digest);
  console.log(`[native] maban-uia.exe 编译好了（${Date.now() - t0} ms）`);
} catch (e) {
  const err = /** @type {{ stdout?: Buffer; stderr?: Buffer; message: string }} */ (e);
  console.error(`[native] 编译 maban-uia.exe 失败：${err.message}\n${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? ''}`);
  process.exit(1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

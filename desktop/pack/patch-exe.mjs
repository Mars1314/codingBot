// 打包后给 exe 写入图标和版本信息。
// 为什么不用 electron-builder 自带的 rcedit：在这台机器上 signAndEditExecutable=true 时，
// 它改完 exe 后紧接着的 asar integrity 写入会报 `UNKNOWN: unknown error, open ...maban.exe`（连试三次都失败），
// 所以改成 signAndEditExecutable=false 打包 → 这里用 resedit 自己写 → 再用 --prepackaged 出安装包。
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const resedit = require('resedit');

const here = path.dirname(fileURLToPath(import.meta.url));
const exePath = path.join(here, 'release', 'win-unpacked', 'maban.exe');
const icoPath = path.join(here, 'build', 'icon.ico');
if (!existsSync(exePath)) throw new Error(`找不到 ${exePath}，先跑 electron-builder --dir`);
if (!existsSync(icoPath)) throw new Error(`找不到 ${icoPath}`);

const version = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

const exe = resedit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true });
const res = resedit.NtExecutableResource.from(exe);

// 1) 应用图标：替换 ICON_GROUP 与全部 RT_ICON
const iconFile = resedit.Data.IconFile.from(readFileSync(icoPath));
resedit.Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  1,
  1033,
  iconFile.icons.map((i) => i.data),
);

// 2) 版本信息 / 文件属性（资源管理器“属性-详细信息”里看到的名字）
const [vi] = resedit.Resource.VersionInfo.fromEntries(res.entries);
if (!vi) throw new Error('exe 里没有版本信息资源，拒绝继续');
const langs = vi.getAllLanguagesForStringValues();
const targets = langs.length > 0 ? langs : [{ lang: 1033, codepage: 1200 }];
for (const lang of targets) {
  vi.setStringValues(lang, {
    ProductName: '码班',
    FileDescription: '码班',
    CompanyName: '码班',
    InternalName: 'maban',
    OriginalFilename: 'maban.exe',
    LegalCopyright: '码班',
  });
}
const [major, minor, micro] = version.split('.').map((n) => Number(n) || 0);
vi.setFileVersion(major, minor, micro ?? 0);
vi.setProductVersion(major, minor, micro ?? 0);
vi.outputToResourceEntries(res.entries);

res.outputResource(exe);
writeFileSync(exePath, Buffer.from(exe.generate()));

// 3) 回读校验：真的是从文件里读出来的，不是凭写入时的内存状态
const check = resedit.NtExecutableResource.from(
  resedit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true }),
);
const groups = resedit.Resource.IconGroupEntry.fromEntries(check.entries);
const vi2 = resedit.Resource.VersionInfo.fromEntries(check.entries)[0];
const lang2 = vi2.getAllLanguagesForStringValues()[0];
const strings = lang2 ? vi2.getStringValues(lang2) : {};
console.log('回读校验: 图标组', groups.length, '个，组内图标数', groups.map((g) => g.icons.length).join('/'));
console.log('回读校验: ProductName =', strings.ProductName, '| FileVersion =', strings.FileVersion, '| CompanyName =', strings.CompanyName);
console.log('已写入:', exePath);

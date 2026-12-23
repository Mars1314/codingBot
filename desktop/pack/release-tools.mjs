// 发布用的小工具（本机打包和 GitHub Actions 都用它）：
//   node release-tools.mjs check v0.7.0   检查标签和各 package.json 的版本一致、CHANGELOG 里有这一节
//   node release-tools.mjs notes v0.7.0   从 CHANGELOG 取这一版的说明（GitHub Release 正文）
//   node release-tools.mjs assets         列出要上传到 Release 的文件（安装包、blockmap、latest.yml）
// 函数单独导出，desktop/test/release.test.ts 直接测。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..', '..');
/** 版本号要一致的包（安装包和自动更新用的是 desktop 的版本） */
export const VERSIONED = ['package.json', 'desktop/package.json', 'server/package.json', 'web/package.json'];

export const versionOfTag = (tag) => String(tag ?? '').trim().replace(/^refs\/tags\//, '').replace(/^v/, '');

/** 标签和版本号不一致就别发：否则安装包和 latest.yml 里的版本对不上，自动更新会乱 */
export function checkVersions(tag, readJson = (p) => JSON.parse(readFileSync(path.join(ROOT, p), 'utf8'))) {
  const want = versionOfTag(tag);
  const problems = [];
  if (!/^\d+\.\d+\.\d+$/.test(want)) problems.push(`标签「${tag}」不是 v主.次.修订 的格式`);
  for (const p of VERSIONED) {
    const v = readJson(p).version;
    if (v !== want) problems.push(`${p} 的版本是 ${v}，标签是 ${want}`);
  }
  return problems;
}

/** CHANGELOG 里「## v0.7.0 — 日期」到下一个「## 」之间的内容 */
export function releaseNotes(changelog, tag) {
  const version = versionOfTag(tag);
  const lines = String(changelog).split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^##\\s+v?${version.replace(/\./g, '\\.')}(\\s|$)`).test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body || null;
}

/** electron-builder.yml 里的 publish（只认 github，取 owner / repo） */
export function readPublishConfig(yml) {
  const block = String(yml).match(/^publish:\s*\n((?:[ \t]+.*\n?)+)/m)?.[1] ?? '';
  const get = (k) => block.match(new RegExp(`^\\s+${k}:\\s*['"]?([^'"\\s#]+)`, 'm'))?.[1] ?? null;
  const provider = get('provider');
  const owner = get('owner');
  const repo = get('repo');
  if (provider !== 'github' || !owner || !repo) throw new Error('electron-builder.yml 里没有 publish: { provider: github, owner, repo }');
  return { provider, owner, repo };
}

/**
 * 装进程序里的 resources/app-update.yml：electron-updater 从这里知道去哪个仓库查新版本、下载缓存放哪。
 * 我们自己组装 win-unpacked（见 build-unpacked.mjs），electron-builder 不会替我们写，所以在这里生成。
 * updaterCacheDirName 必须和 electron-builder 的一致（程序包名小写 + -updater）：NSIS 安装时把安装包复制到
 * %LOCALAPPDATA%\<这个目录>\installer.exe，自动更新拿它做差分下载的底；对不上就每次都整包下载。
 * 没有 publisherName：安装包还没签名，electron-updater 就不校验签名（以后签了名再加）。
 */
export const updaterCacheDirName = (packageName) => `${String(packageName).toLowerCase()}-updater`;

export function appUpdateYml(publish, cacheDirName) {
  return `owner: ${publish.owner}\nrepo: ${publish.repo}\nprovider: ${publish.provider}\nupdaterCacheDirName: ${cacheDirName}\n`;
}

/** 要上传到 Release 的文件（electron-builder 输出到 release/） */
export function releaseAssets(version, dir = path.join(here, 'release')) {
  const exe = `Maban-Setup-${version}.exe`;
  return [exe, `${exe}.blockmap`, 'latest.yml'].map((f) => path.join(dir, f));
}

const [, , cmd, arg] = process.argv;
if (cmd && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (cmd === 'check') {
    const problems = checkVersions(arg);
    const notes = releaseNotes(readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), arg);
    if (!notes) problems.push(`CHANGELOG.md 里没有「## v${versionOfTag(arg)}」这一节`);
    if (problems.length) {
      console.error(`不能发布 ${arg}：\n- ${problems.join('\n- ')}`);
      process.exit(1);
    }
    console.log(`${arg} 可以发布`);
  } else if (cmd === 'notes') {
    const notes = releaseNotes(readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), arg);
    if (!notes) {
      console.error(`CHANGELOG.md 里没有「## v${versionOfTag(arg)}」这一节`);
      process.exit(1);
    }
    process.stdout.write(`${notes}\n`);
  } else if (cmd === 'assets') {
    const version = JSON.parse(readFileSync(path.join(ROOT, 'desktop/package.json'), 'utf8')).version;
    const files = releaseAssets(version);
    const missing = files.filter((f) => !existsSync(f));
    if (missing.length) {
      console.error(`打包结果里缺少：\n- ${missing.join('\n- ')}`);
      process.exit(1);
    }
    process.stdout.write(files.join('\n') + '\n');
  } else {
    console.error('用法：node release-tools.mjs check|notes <标签>，或 node release-tools.mjs assets');
    process.exit(2);
  }
}

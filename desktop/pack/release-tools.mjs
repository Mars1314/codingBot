// 发布用的小工具（本机打包和 GitHub Actions 都用它）：
//   node release-tools.mjs check v0.7.0   检查标签和各 package.json 的版本一致、CHANGELOG 里有这一节
//   node release-tools.mjs notes v0.7.0   从 CHANGELOG 取这一版的说明（GitHub Release 正文）
//   node release-tools.mjs assets         列出要上传到 Release 的文件（安装包、blockmap、latest.yml）
//   node release-tools.mjs assets mac     列出 Mac 版要上传的文件（Apple 芯片的 dmg）
//   node release-tools.mjs fix-lock       把 lockfile 里私有源的下载地址换成 npm 官方源（GitHub Actions 只能用官方源）
// 函数单独导出，desktop/test/release.test.ts 直接测。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  // Windows 上 git 检出的文件可能是 CRLF（GitHub Actions 的 Windows 机器就是），先统一换行：正则里的 . 不匹配 \r
  const text = String(yml).replace(/\r\n?/g, '\n');
  const block = text.match(/^publish:\s*\n((?:[ \t]+.*\n?)+)/m)?.[1] ?? '';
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

/** npm 官方源：lockfile 里的下载地址都要在这里。GitHub Actions 没有私有源的账号，用了私有源的地址 npm ci 会报 E401 */
export const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
/** GitHub Actions 里 npm ci 用到的 lockfile */
export const LOCKFILES = ['package-lock.json', 'desktop/pack/package-lock.json'];

/** lockfile 里不在 npm 官方源的下载地址：[包, 地址] */
export function privateResolved(lock) {
  return Object.entries(lock?.packages ?? {})
    .filter(([, e]) => typeof e?.resolved === 'string' && /^https?:\/\//.test(e.resolved) && !e.resolved.startsWith(PUBLIC_REGISTRY))
    .map(([k, e]) => [k, e.resolved]);
}

/**
 * 把私有源（例如 packages.aliyun.com、npmmirror）的下载地址换成官方源上的同一个包：
 * …/<包名>/-/<文件>.tgz → https://registry.npmjs.org/<包名>/-/<文件>.tgz。integrity 不动，npm ci 照样核对下载的包。
 * 认不出格式的地址原样留着，放进 unknown。不改传进来的对象。
 */
export function toPublicRegistry(lock) {
  const out = structuredClone(lock);
  let changed = 0;
  const unknown = [];
  for (const [key, e] of privateResolved(out)) {
    const m = e.match(/\/((?:@[^/]+\/)?[^/@][^/]*)\/-\/([^/?#]+\.tgz)$/);
    if (!m) {
      unknown.push(`${key}: ${e}`);
      continue;
    }
    out.packages[key].resolved = `${PUBLIC_REGISTRY}${m[1]}/-/${m[2]}`;
    changed++;
  }
  return { lock: out, changed, unknown };
}

/** 要上传到 Release 的文件（electron-builder 输出到 release/） */
export function releaseAssets(version, dir = path.join(here, 'release')) {
  const exe = `Maban-Setup-${version}.exe`;
  return [exe, `${exe}.blockmap`, 'latest.yml'].map((f) => path.join(dir, f));
}
/** Mac 版要上传的文件：只有 Apple 芯片的 dmg（名字和 electron-builder.yml 里 mac.artifactName 一致；Mac 版没有自动更新，不传 yml） */
export function macReleaseAssets(version, dir = path.join(here, 'release')) {
  return [path.join(dir, `Maban-${version}-arm64.dmg`)];
}

const [, , cmd, arg] = process.argv;
if (cmd && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (cmd === 'check') {
    const problems = checkVersions(arg);
    const notes = releaseNotes(readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), arg);
    if (!notes) problems.push(`CHANGELOG.md 里没有「## v${versionOfTag(arg)}」这一节`);
    for (const f of LOCKFILES) {
      const bad = privateResolved(JSON.parse(readFileSync(path.join(ROOT, f), 'utf8')));
      if (bad.length) problems.push(`${f} 里有 ${bad.length} 个包不是从 npm 官方源下载的（例如 ${bad[0][1]}），GitHub Actions 装不了；先运行 node desktop/pack/release-tools.mjs fix-lock`);
    }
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
    const files = arg === 'mac' ? macReleaseAssets(version) : releaseAssets(version);
    const missing = files.filter((f) => !existsSync(f));
    if (missing.length) {
      console.error(`打包结果里缺少：\n- ${missing.join('\n- ')}`);
      process.exit(1);
    }
    process.stdout.write(files.join('\n') + '\n');
  } else if (cmd === 'fix-lock') {
    let unknown = 0;
    for (const f of LOCKFILES) {
      const file = path.join(ROOT, f);
      const raw = readFileSync(file, 'utf8');
      const r = toPublicRegistry(JSON.parse(raw));
      unknown += r.unknown.length;
      for (const u of r.unknown) console.error(`${f}：认不出的下载地址，没改：${u}`);
      if (r.changed) {
        const text = JSON.stringify(r.lock, null, 2) + '\n';
        writeFileSync(file, raw.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text, 'utf8');
      }
      console.log(`${f}：换了 ${r.changed} 个下载地址`);
    }
    if (unknown) process.exit(1);
  } else {
    console.error('用法：node release-tools.mjs check|notes <标签>，node release-tools.mjs assets [mac]，或 node release-tools.mjs fix-lock');
    process.exit(2);
  }
}

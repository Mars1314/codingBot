import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { UPDATE_REPO } from '../src/updater.js';
// @ts-expect-error 打包脚本是纯 JS（.mjs），没有类型声明
import { LOCKFILES, appUpdateYml, checkVersions, macReleaseAssets, privateResolved, readPublishConfig, releaseAssets, releaseNotes, toPublicRegistry, updaterCacheDirName, versionOfTag } from '../pack/release-tools.mjs';

/**
 * 发布流程的几道检查：标签和版本号对得上、Release 正文从 CHANGELOG 取、
 * 程序里的 app-update.yml 和 electron-builder.yml 的 publish 一致（不一致的话装好的程序去错的地方找更新）、
 * lockfile 只用 npm 官方源（GitHub Actions 没有私有源的账号）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, '..', '..', p), 'utf8');

describe('发布工具', () => {
  it('标签去掉 v 就是版本号', () => {
    expect(versionOfTag('v0.7.0')).toBe('0.7.0');
    expect(versionOfTag('refs/tags/v1.2.3')).toBe('1.2.3');
  });

  it('标签和四个 package.json 的版本不一致就不发布，逐个说明', () => {
    const pkgs: Record<string, { version: string }> = {
      'package.json': { version: '0.7.0' },
      'desktop/package.json': { version: '0.7.0' },
      'server/package.json': { version: '0.6.0' },
      'web/package.json': { version: '0.7.0' },
    };
    expect(checkVersions('v0.7.0', (p: string) => pkgs[p])).toEqual(['server/package.json 的版本是 0.6.0，标签是 0.7.0']);
    pkgs['server/package.json'].version = '0.7.0';
    expect(checkVersions('v0.7.0', (p: string) => pkgs[p])).toEqual([]);
    expect(checkVersions('nightly', (p: string) => pkgs[p])[0]).toContain('不是 v主.次.修订');
  });

  it('仓库里现在的版本号和最新的标签对得上（发布前改漏了，这里先报）', () => {
    const version = JSON.parse(read('desktop/package.json')).version;
    expect(checkVersions(`v${version}`)).toEqual([]);
  });

  it('Release 正文是 CHANGELOG 里这一版那一节，到下一个二级标题为止', () => {
    const md = '# 版本日志\n\n## 未发布\n\n- 还没发\n\n## v0.7.0 — 2027-01-02\n\n### 新增\n- 自动更新\n\n## v0.6.0 — 2026-12-23\n\n- 旧的\n';
    expect(releaseNotes(md, 'v0.7.0')).toBe('### 新增\n- 自动更新');
    expect(releaseNotes(md, 'v0.6.0')).toBe('- 旧的');
    expect(releaseNotes(md, 'v0.8.0')).toBeNull();
    // 0.7.0 不能误配到 0.7.01、0.7.0-beta 这种
    expect(releaseNotes('## v0.7.01 — x\n- a\n', 'v0.7.0')).toBeNull();
    // 真实的 CHANGELOG 里有 0.6.0 这一节
    expect(releaseNotes(read('CHANGELOG.md'), 'v0.6.0')).toContain('浏览器和对话左右并排');
  });

  it('程序里的 app-update.yml：仓库和 electron-builder.yml 的 publish 一致，缓存目录和 electron-builder 的算法一致', () => {
    const publish = readPublishConfig(read('desktop/pack/electron-builder.yml'));
    expect(publish).toEqual({ provider: 'github', owner: UPDATE_REPO.owner, repo: UPDATE_REPO.repo });
    // GitHub Actions 的 Windows 机器检出的文件是 CRLF，打包脚本也要读得出来（2026-12-24 第一次在那里跑测试时就挂在这）
    const crlf = read('desktop/pack/electron-builder.yml').replace(/\r?\n/g, '\r\n');
    expect(crlf).toContain('\r\n');
    expect(readPublishConfig(crlf)).toEqual(publish);
    // 打进安装包的 package.json 名字是 codingbot（见 stage.mjs）；electron-builder 的缓存目录是小写名字 + -updater
    expect(read('desktop/pack/stage.mjs')).toContain("name: 'codingbot'");
    expect(updaterCacheDirName('codingbot')).toBe('codingbot-updater');
    const yml = appUpdateYml(publish, updaterCacheDirName('codingbot'));
    expect(yml).toBe('owner: Mars1314\nrepo: codingBot\nprovider: github\nupdaterCacheDirName: codingbot-updater\n');
    // 还没签名：不能写 publisherName，否则 electron-updater 会校验签名、更新全部失败
    expect(yml).not.toContain('publisherName');
    expect(() => readPublishConfig('appId: x\n')).toThrow('publish');
  });

  it('打包时不自动上传；上传的是安装包、blockmap 和 latest.yml', () => {
    expect(read('desktop/pack/package.json')).toContain('--publish never');
    const files = releaseAssets('0.7.0', '/r').map((f: string) => f.replace(/\\/g, '/'));
    expect(files).toEqual(['/r/Maban-Setup-0.7.0.exe', '/r/Maban-Setup-0.7.0.exe.blockmap', '/r/latest.yml']);
    // 安装包的文件名要和 electron-builder.yml 的 artifactName 一致
    expect(read('desktop/pack/electron-builder.yml')).toContain('artifactName: Maban-Setup-${version}.exe');
  });

  it('Mac 版：只传 Apple 芯片的 dmg，名字和 electron-builder.yml 一致；加 Mac 配置不改 Windows 那几项约定', () => {
    const yml = read('desktop/pack/electron-builder.yml');
    const files = macReleaseAssets('0.7.0', '/r').map((f: string) => f.replace(/\\/g, '/'));
    expect(files).toEqual(['/r/Maban-0.7.0-arm64.dmg']);
    expect(yml).toContain('artifactName: Maban-${version}-${arch}.${ext}');
    expect(yml).toMatch(/mac:\s*\n\s+target:\s*\n\s+- target: dmg\s*\n\s+arch: arm64/);
    // 顶层的 appId、executableName 是 Windows 安装程序认已装版本用的（见 docs/RELEASING.md 第二节）
    expect(yml).toMatch(/^appId: com\.codingbot\.desktop$/m);
    expect(yml).toMatch(/^executableName: maban$/m);
    // 打包时不自动上传，dmg 由 GitHub Actions 传
    expect(JSON.parse(read('desktop/pack/package.json')).scripts['dist:mac']).toBe('node stage.mjs && node build-mac.mjs');
    expect(read('desktop/pack/build-mac.mjs')).toContain("publish: 'never'");
  });

  it('GitHub Actions：Mac 版在 macOS 上打包、测试，等 Windows 建好 Release 再把 dmg 传上去', () => {
    const wf = read('.github/workflows/release.yml');
    expect(wf).toContain('runs-on: macos-latest');
    expect(wf).toContain('npm --prefix desktop/pack run dist:mac');
    expect(wf).toContain('release-tools.mjs assets mac');
    expect(wf).toContain('needs: [windows, mac]');
    expect(wf).toMatch(/gh release upload "\$\{GITHUB_REF_NAME\}" mac\/\*\.dmg --clobber/);
  });

  it('桌面版主进程的运行时依赖（electron-updater）会打进安装包', () => {
    expect(read('desktop/pack/stage.mjs')).toContain('...(dpkg.dependencies ?? {})');
    expect(JSON.parse(read('desktop/package.json')).dependencies['electron-updater']).toBeTruthy();
  });

  it('lockfile 里的包都从 npm 官方源下载：本机配了私有源时 npm install 会写进私有地址，GitHub Actions 的 npm ci 会报 E401', () => {
    for (const f of LOCKFILES) {
      const bad = privateResolved(JSON.parse(read(f)));
      expect(bad, `${f} 里有私有源的地址，运行 node desktop/pack/release-tools.mjs fix-lock`).toEqual([]);
    }
  });

  it('fix-lock：私有源地址换成官方源上的同一个包，校验和不动，认不出的原样留着', () => {
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'x' },
        'node_modules/a': { version: '1.0.0', resolved: 'https://packages.aliyun.com/abc/npm/npm-registry/a/-/a-1.0.0.tgz', integrity: 'sha512-x' },
        'node_modules/@s/b': { version: '2.0.0', resolved: 'https://registry.npmmirror.com/@s/b/-/b-2.0.0.tgz' },
        'node_modules/c': { version: '3.0.0', resolved: 'https://registry.npmjs.org/c/-/c-3.0.0.tgz' },
        'node_modules/d': { version: '4.0.0', resolved: 'https://example.com/d.zip' },
        'node_modules/w': { resolved: 'desktop', link: true },
      },
    };
    const r = toPublicRegistry(lock);
    expect(r.changed).toBe(2);
    expect(r.lock.packages['node_modules/a']).toEqual({ version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-x' });
    expect(r.lock.packages['node_modules/@s/b'].resolved).toBe('https://registry.npmjs.org/@s/b/-/b-2.0.0.tgz');
    expect(r.lock.packages['node_modules/w'].resolved).toBe('desktop');
    expect(r.unknown).toEqual(['node_modules/d: https://example.com/d.zip']);
    expect(privateResolved(r.lock)).toEqual([['node_modules/d', 'https://example.com/d.zip']]);
    // 传进来的对象不动
    expect(lock.packages['node_modules/a'].resolved).toContain('packages.aliyun.com');
  });

  it('GitHub Actions：推 v 开头的标签才发布，发布前先检查版本、跑测试', () => {
    const wf = read('.github/workflows/release.yml');
    expect(wf).toContain("tags: ['v*.*.*']");
    expect(wf).toContain('release-tools.mjs check');
    expect(wf).toContain('npm test');
    expect(wf).toContain('release-tools.mjs assets');
    expect(wf).toContain('contents: write');
  });
});

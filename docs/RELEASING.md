# 发布新版本

写给发版的人和 AI：怎么发一个新版本，自动更新靠哪些约定，哪些东西不能随手改。`.kiro/steering/release.md` 是这份文档的规则摘要，Kiro 每次会话都会加载。

标记沿用 [docs/README.md](README.md) 的约定：【已验证】本机跑过；【文档】只读了官方文档或源码；【未验证】没试过。

## 一、发版步骤（以 0.7.0 为例）

1. main 是干净的，和 origin/main 一致；`npm run typecheck`、`npm test`、`npm run build` 都通过。
2. 改版本号：根目录、`server/`、`web/`、`desktop/` 四个 package.json 的 `version` 都改成 `0.7.0`。版本号怎么升，看 CHANGELOG.md 开头的规则。package-lock.json 不用为此重新生成，里面这几个包自己的版本号对不上不影响 `npm ci`【已验证】。
3. 改 CHANGELOG.md：把「## 未发布」改成「## v0.7.0 — 2026-12-30」（写发版当天的日期），上面再留一个空的「## 未发布」。这一节会原样成为 GitHub Release 的正文，是写给用户看的。
4. README.md 和 README_EN.md 开头下载链接里的版本号（「下载 Windows 安装包 (`v0.5.0`)」那一行）改成 `v0.7.0`。
5. 运行 `node desktop/pack/release-tools.mjs check v0.7.0`，应该输出「v0.7.0 可以发布」【已验证】。
6. 提交，提交信息写 `v0.7.0：版本号升级与 CHANGELOG 定版`。
7. 先 push main，再打标签、push 标签：
   ```
   git push origin main
   git tag v0.7.0
   git push origin v0.7.0
   ```
8. 标签推上去后，GitHub Actions 的 Release 工作流（`.github/workflows/release.yml`）开始跑：检查版本号和 CHANGELOG → `npm ci` → 构建 → 测试 → 打包 → 建 Release「码班 v0.7.0」，上传 `Maban-Setup-0.7.0.exe`、`Maban-Setup-0.7.0.exe.blockmap`、`latest.yml`。整个过程约 4 分钟。2026-12-24 用它发了 v0.7.0【已验证】。
9. 跑完到 Releases 页面核对：三个文件都在，`latest.yml` 里是 `version: 0.7.0`，正文是 CHANGELOG 里那一节。
10. 在装着上一版的电脑上验证：设置 → 关于 → 检查更新，应该开始下载，下完侧栏出现「重启并更新到 0.7.0」。

### 发 0.7.0 时特别注意

- 0.7.0 是第一个带自动更新的版本。0.6.0 及更早的版本没有更新功能，用户要手动下载安装一次 0.7.0。
- 0.7.0 起界面默认英文，老用户升级后看到的也是英文。
- 这两点写在 CHANGELOG「## 未发布」的「升级须知」里，改成「## v0.7.0」时保留，它们会进 Release 正文。

### 先试一次打包（不发布）

在 GitHub 上打开 Actions → Release → Run workflow（选 main）。手动运行只打包，不检查版本号，也不建 Release。跑完在这次运行的 Artifacts 里下载 `maban-windows`（安装包、blockmap、latest.yml，保留 7 天）。改了打包脚本或工作流之后，发版前先这样跑一次。

### 出了问题

- 检查、构建、测试这几步失败：这时 Release 还没建出来。修好、提交、push main，然后把标签挪到新提交上重推（先问用户）：
  ```
  git tag -d v0.7.0
  git push origin :refs/tags/v0.7.0
  git tag v0.7.0
  git push origin v0.7.0
  ```
- 「安装依赖」报 `npm error code E401`：lockfile 里有私有源的地址，见第四节的 lockfile 规则。
- 最后上传那一步失败（例如网络问题）：在 Actions 里 Re-run。Release 已经存在时，会覆盖上传三个文件并更新正文。
- Release 已经发出去了，内容有错：不要改这个版本，也不要挪它的标签（可能已经有人下载或自动更新过了），修好后发下一个版本。

## 二、自动更新靠的约定

已经装在用户电脑上的码班按下面这些约定找新版本、找下载缓存。改其中任何一项都可能让已经装好的版本收不到更新，改之前先问用户。

| 约定 | 在哪里 | 为什么不能随手改 |
|---|---|---|
| 仓库 `Mars1314/codingBot` | `desktop/pack/electron-builder.yml` 的 `publish`；`desktop/src/updater.ts` 的 `UPDATE_REPO` 要和它一致（`desktop/test/release.test.ts` 会核对） | 打包时写进安装目录的 `resources/app-update.yml`，已经装好的版本只认这个仓库 |
| 标签 `v主.次.修订`，Release 是正式版（不是草稿、不是预发布） | `release.yml` 的触发条件，`gh release create` 默认就是正式版 | 更新器取的是仓库的 latest release【文档】 |
| 安装包名 `Maban-Setup-${version}.exe` | `electron-builder.yml` 的 `nsis.artifactName` | 差分下载时，更新器把新安装包地址里的版本号换成自己的版本号，去找上一版的 blockmap【文档】。所以老 Release 里的 `.blockmap` 也不要删，删了只能整包下载 |
| `appId: com.codingbot.desktop`、`executableName: maban` | `electron-builder.yml` | 安装程序靠它们找到、关掉、覆盖已经装好的版本，改了会装成另一份 |
| 下载缓存目录 `%LOCALAPPDATA%\codingbot-updater` | `build-unpacked.mjs` 写 app-update.yml 时，按 stage 里 package.json 的包名 `codingbot` 算（小写加 `-updater`） | 安装程序把自己复制成这个目录里的 `installer.exe`，下次更新拿它做差分的底。electron-builder 给安装程序用的是同一个算法，所以这个值不要手写【已验证】 |
| latest.yml 和安装包出自同一次打包 | `release.yml` 一起上传 | latest.yml 里记着安装包的 sha512 和大小，对不上就下载失败。不要把本机打包出来的 latest.yml 和别处的安装包混着传 |
| app-update.yml 里没有 `publisherName` | `release-tools.mjs` 的 `appUpdateYml` | 安装包还没签名，所以更新时不校验发布者签名。以后签名了再加；加了之后，证书上的发布者名字不能再变，否则更新会被拒【文档】 |
| electron-updater 锁在 6.8.11 | `desktop/package.json` | 升级它之后，按第三节重测一遍 |

## 三、在本机验证自动更新（不安装）

打包后的程序有个自检开关 `--update-test=<目录>`：查一次更新，下载到「可以安装」为止，把状态写进 `<目录>\result.json` 后退出，绝不安装。它用 `<目录>\user-data` 当 userData，所以不会撞上正在运行的码班。

1. 打包：先 `npm run build`，再 `npm --prefix desktop/pack run dist`。它会覆盖 `desktop/pack/release` 里同版本的安装包，已经发布过的版本先备份。
2. 准备一个目录当更新源：
   - 把这次打包出来的 `Maban-Setup-<版本>.exe` 和 `.blockmap` 复制进去，文件名里的版本号改高一点（例如 0.7.1）；
   - 放这次打包生成的 `latest.yml`，把里面的版本号也改成 0.7.1，sha512 和 size 不动；
   - 要测差分下载，再放一份上一版的 blockmap（文件名保留上一版的版本号），并把上一版的安装包复制成 `$tmp\localappdata\codingbot-updater\installer.exe`。
3. 在 127.0.0.1 上用一个支持 Range 请求的静态服务器提供这个目录。单段 Range 就够，GitHub 也只用单段。
4. 用临时目录运行，不碰这台机器真实的数据和更新缓存：
   ```powershell
   $env:CODINGBOT_HOME = "$tmp\home"
   $env:LOCALAPPDATA = "$tmp\localappdata"
   $env:CODINGBOT_TEST_UPDATE_URL = "http://127.0.0.1:<端口>/"
   desktop\pack\release\win-unpacked\maban.exe --update-test=$tmp\out
   ```
   `CODINGBOT_TEST_UPDATE_URL` 只在 `--update-test` 下生效。不设它，查的就是真实的 GitHub Release。
5. 看结果：`$tmp\out\result.json` 里应该是 `ok: true`、`final.status` 为 `ready`。`$tmp\home\logs\server.log` 里 `[update]` 开头的行是更新器日志，写着差分下载了多少。

2026-12-23 的实测：以 0.6.0 安装包为底，差分下载了 13.6 MB（整包 121 MB），校验通过【已验证】。对着真实的 GitHub 跑，报「v0.6.0 里没有 latest.yml」，这是对的，因为 0.6.0 的 Release 没有这个文件【已验证】。

2026-12-24 发布 v0.7.0 之后，用本机打的 0.6.0 测试包（带更新功能）对着真实的 GitHub 跑：找到 v0.7.0，整包下载 121 MB 用了 38 秒，校验通过，到「可以安装」为止【已验证】。没走差分，因为 v0.6.0 的 Release 里没有 blockmap。

同一天发布 v0.8.0 之后，把这个测试包的版本号改成 0.7.0，再把 GitHub 上的 0.7.0 安装包放进它的更新缓存当差分的底，对着真实的 GitHub 跑：从 v0.7.0 的 Release 取到旧 blockmap，638 个块有变化，只下载了 13 MB（整包 121 MB 的 11%），40 秒到「可以安装」，校验通过【已验证】。装着 0.7.0 的用户升级就是这条路。

安装和重启这一步不要在开发机上测：运行新安装包会覆盖这台机器上已经装好的码班。等真实发版后，在装着上一版的电脑或虚拟机上验证【未验证】。

## 四、提交和 push

- 提交前 `npm run typecheck`、`npm test`、`npm run build` 都要通过。`web/test/ui.test.tsx` 里「跨任务切换时草稿隔离」那条在机器很忙时偶尔超时，重跑能过；别的失败要查清楚再提交。
- 用户能感觉到的改动写进 CHANGELOG.md 的「## 未发布」，分「新增 / 改进 / 修复」，写清行为和数字。
- 提交信息用中文：功能写 `feat: …`，修复写 `fix: …`，文档写 `docs: …`，发版写 `vX.Y.Z：版本号升级与 CHANGELOG 定版`。正文写改了什么、怎么验证的。
- 不提交构建产物（`dist`、`desktop/pack/release`、`desktop/pack/stage`）、截图和临时文件。
- 两个 lockfile（`package-lock.json`、`desktop/pack/package-lock.json`）里的下载地址只能是 npm 官方源 `https://registry.npmjs.org/`。在配了私有源（例如阿里云、npmmirror）的机器上装依赖，私有地址会写进 lockfile；GitHub Actions 没有那个源的账号，`npm ci` 会报 E401（2026-12-24 第一次跑工作流就是这样失败的）。`npm test` 和 `release-tools.mjs check` 都会查，查出来就运行 `node desktop/pack/release-tools.mjs fix-lock`：只把地址换成官方源上的同一个包，integrity 不变【已验证】。
- 主分支是 `main`，没有 `master`。不 force push main。
- push 前先 `git fetch`：别的机器或别的人可能刚推过（2026-12-24 发版途中就有人推了一个改 README 的提交）。远端有新提交时，把自己还没推的提交 rebase 上去再推；已经推上去的提交不改写。
- 改了 `.github/workflows/` 下的文件时，push 用的令牌要有 Workflows 读写权限（fine-grained 令牌）或 `workflow` 权限（classic 令牌），否则 GitHub 会拒收整个 push。
- 令牌只在单条命令里临时用：不打印，不写进 remote URL、git config 或任何文件。
- 已发布的标签不挪、不删。真要挪，先问用户，用 `--force-with-lease` 推，Release 会跟着标签走；挪完告诉用户，其他机器要 `git fetch --tags --force`。v0.6.0 在 2026-12-23 挪过一次（从 c4d4897 挪到合并提交 1c338d7）。

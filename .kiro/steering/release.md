---
inclusion: always
---

# 提交、push、发版规则（码班仓库）

改代码、提交、push、打标签、发版时遵守这些规则。完整步骤和原因在 `docs/RELEASING.md`：发版之前，或者改打包脚本（`desktop/pack/`）、自动更新（`desktop/src/updater.ts`）、发布工作流（`.github/workflows/`）之前，先读它。

## 用户没说就不做
- 用户说「提交」就只提交，不 push；说了 push 才 push。
- 改版本号、打标签、发版、挪或删标签和 Release，都要用户明确要求。
- 主分支是 `main`，没有 `master`。不 force push main。

## 提交前
- `npm run typecheck`、`npm test`、`npm run build` 都通过才提交。偶发失败要重跑确认，不能跳过。
- 用户能感觉到的改动写进 `CHANGELOG.md` 的「## 未发布」（新增 / 改进 / 修复），用中文写清行为和数字。
- 不提交构建产物（`dist`、`desktop/pack/release`、`desktop/pack/stage`）、截图和临时文件。
- lockfile（`package-lock.json`、`desktop/pack/package-lock.json`）里的包只能从 npm 官方源（registry.npmjs.org）下载。本机 npm 配了私有源，装过依赖后私有地址会写进 lockfile，GitHub Actions 的 `npm ci` 会报 E401。`npm test` 会查出来，按提示运行 `node desktop/pack/release-tools.mjs fix-lock`。
- 提交信息用中文：`feat: …`、`fix: …`、`docs: …`；发版写 `vX.Y.Z：版本号升级与 CHANGELOG 定版`。先写进 UTF-8（无 BOM）临时文件，再 `git commit -F`。

## 发版（步骤见 docs/RELEASING.md 第一节）
- 四个 package.json（根目录、server、web、desktop）的版本号一起改，和标签 `vX.Y.Z` 一致。
- CHANGELOG 的「## 未发布」改成「## vX.Y.Z — 日期」，上面留一个空的「## 未发布」。README.md、README_EN.md 下载链接里的版本号一起改。
- 打标签前运行 `node desktop/pack/release-tools.mjs check vX.Y.Z`。
- push 前先 `git fetch`，远端有别人的新提交就把自己没推的提交 rebase 上去再推，不改写已经推上去的提交。
- 先 push main，再 push 标签。标签打在 GitHub Actions 手动试跑通过的那个提交上。安装包由 GitHub Actions 打包上传，不要手动上传，也不要上传本机打包出来的 latest.yml。
- 跑完核对 Release 里有 `Maban-Setup-X.Y.Z.exe`、`.blockmap`、`latest.yml` 三个文件，以及 Mac 版的 `Maban-X.Y.Z-arm64.dmg`（Mac 任务失败不挡 Windows 发布，见 `docs/RELEASING.md` 第五节）。
- 已经发出去的版本有错：不改、不挪标签，发下一个版本。

## 这些不能随手改（会让已经装好的版本收不到更新）
`electron-builder.yml` 的 `publish`（Mars1314/codingBot）、`appId`、`executableName`、`artifactName`；`stage.mjs` 里的包名 `codingbot`；标签格式 `vX.Y.Z`；老 Release 里的 blockmap。没签名之前不加 `publisherName`。Mac 的 `mac.executableName`（码班）也别改，它是 .app 的名字，改了用户的「应用程序」里会多出一份。要改先读 `docs/RELEASING.md` 第二节，并问用户。

## 令牌和本机测试
- GitHub 令牌只在单条命令里临时用，不打印，不写进 remote URL、git config 或任何文件。这台机器上的具体用法见 `.kiro/steering/local-machine.md`（只在本机，不进仓库）。
- 改了 `.github/workflows/` 下的文件时，令牌要有 Workflows 写权限，否则 GitHub 拒收整个 push。
- 测打包和自动更新时不运行安装包，不碰本机已经装好的码班和它的数据（`%LOCALAPPDATA%\codingbot-updater`、`%APPDATA%\码班`）；用 `--update-test` 加临时目录，见 `docs/RELEASING.md` 第三节。
- Mac 上同样不把新打的 .app 拖进「应用程序」，不碰 `/Applications/码班.app`、`~/Library/Application Support/码班`、`~/.codingbot`；自检用临时的 `CODINGBOT_HOME` 加 `--user-data-dir`、`--use-mock-keychain`（`build-mac.mjs` 打完会自己跑一遍），见 `docs/RELEASING.md` 第五节。

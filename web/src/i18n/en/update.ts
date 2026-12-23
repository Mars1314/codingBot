// 自动更新：设置里的「关于」页、侧栏的重启提示
import type { Entry } from '../index';

export const update: Record<string, Entry> = {
  '关于': 'About',
  '网页版没有自动更新：桌面版会自动检查 GitHub 上的新版本。': 'The web version has no automatic updates; the desktop app checks GitHub for new versions automatically.',
  '这个版本的桌面端还不能自动更新，请到 GitHub 下载新版安装包。': "This desktop version can't update itself yet; download the new installer from GitHub.",
  '码班 {version}': 'Maban {version}',
  '重启并更新': 'Restart and update',
  '正在检查…': 'Checking…',
  '检查更新': 'Check for updates',
  '查看发布说明': 'Release notes',
  '启动后和之后每隔几小时检查一次 GitHub 上的新版本，在后台下载。下载好后可以马上重启更新，也可以等下次退出时自动安装；有任务在跑时会先问你。':
    'Maban checks GitHub for new versions after it starts and every few hours, and downloads them in the background. Once downloaded, restart to update right away, or it installs automatically the next time you quit. If tasks are running, you are asked first.',
  '新版本 {version} 已下载好：现在重启就能用上，不重启的话下次退出时自动安装':
    'Version {version} is downloaded: restart now to use it, or it installs automatically the next time you quit',
  '重启并更新到 {version}': 'Restart and update to {version}',
  '自动更新目前只支持 Windows 安装版': 'Automatic updates currently work only in the Windows installer version',
  '开发版不检查更新': "Development builds don't check for updates",
  '启动后会自动检查新版本': 'New versions are checked automatically after startup',
  '正在检查更新…': 'Checking for updates…',
  '已经是最新版本（{time} 检查）': 'You have the latest version (checked {time})',
  '已经是最新版本': 'You have the latest version',
  '正在下载新版本 {version}（{percent}%）': 'Downloading version {version} ({percent}%)',
  'GitHub 上还没有带更新信息的版本': 'No release on GitHub has update information yet',
  '检查更新失败：连不上 GitHub，检查网络或代理': "Update check failed: can't reach GitHub. Check the network or proxy",
  '检查更新失败：GitHub 暂时限制了访问，过一会儿会自动再试': 'Update check failed: GitHub is limiting access for now; it will try again later',
  '下载的安装包校验没通过，下次检查时会重新下载': 'The downloaded installer failed its check; it will be downloaded again next time',
  '检查更新失败：{error}': 'Update check failed: {error}',
  '有 {busy} 个任务正在进行。重启更新会中止它们（对话记录会保留，重启后可以继续）。现在重启？': (p) =>
    `${p.busy} ${Number(p.busy) === 1 ? 'task is' : 'tasks are'} running. Restarting to update stops ${Number(p.busy) === 1 ? 'it' : 'them'} (the history is kept, and you can continue after the restart). Restart now?`,
  '没能开始更新': "Couldn't start the update",
};

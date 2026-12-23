// 自动更新：从 GitHub Release 读 latest.yml，后台下载新版安装包，下载好后提示「重启并更新」，
// 或者等用户下次退出时静默安装。只在 Windows 安装版里启用（开发版、截图自检这些模式不检查）。
//
// 这里只管状态：什么时候查、查到什么、下载到哪一步。真正的下载、校验、安装由 electron-updater 做；
// 用一个最小接口把它包起来，测试时换成假的。安装前停服务、收尾由 main.ts 负责（和退出走同一条路）。
// 状态里只放代码和原始信息，给人看的文字由界面按当前语言拼（换语言后马上跟着变）。

export type UpdateStatus = 'disabled' | 'idle' | 'checking' | 'none' | 'downloading' | 'ready' | 'error';
/** 出错的大类：界面按它给出一句人话；other 时显示原始信息 */
export type UpdateErrorKind = 'no-release' | 'network' | 'rate-limit' | 'checksum' | 'other';

export interface UpdateState {
  status: UpdateStatus;
  /** 正在运行的版本 */
  current: string;
  /** 发现的新版本 */
  latest?: string;
  /** 下载进度（0~100） */
  percent?: number;
  /** 为什么不检查：dev=开发版，platform=不是 Windows 安装版 */
  disabled?: 'dev' | 'platform';
  errorKind?: UpdateErrorKind;
  /** 原始报错的第一行（other 时给人看） */
  error?: string;
  /** 上一次检查完成的时间 */
  checkedAt?: number;
  /** 新版本的发布说明页 */
  releaseUrl?: string;
}

/** 用到的 electron-updater 那部分 */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface UpdateManagerOptions {
  /** null 表示不启用（开发版、非 Windows），这时 disabled 说明原因 */
  updater: UpdaterLike | null;
  current: string;
  disabled?: 'dev' | 'platform';
  releaseUrl: (version: string) => string;
  onState: (state: UpdateState) => void;
  log: (line: string) => void;
  /** 启动后多久第一次检查：等服务和界面起来，不和启动抢资源 */
  firstCheckMs?: number;
  /** 之后每隔多久检查一次 */
  intervalMs?: number;
  now?: () => number;
}

export const FIRST_CHECK_MS = 30_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 新版本从这个仓库的 GitHub Release 取（和 pack/electron-builder.yml 里的 publish 一致，测试会核对） */
export const UPDATE_REPO = { owner: 'Mars1314', repo: 'codingBot' } as const;

/** 某个版本的发布说明页 */
export const releaseUrlOf = (version: string): string =>
  `https://github.com/${UPDATE_REPO.owner}/${UPDATE_REPO.repo}/releases/tag/v${version.replace(/^v/, '')}`;

/** 把更新器的报错分成几类：还没有带更新信息的版本、网络不通、GitHub 限流、校验失败，其余原样 */
export function classifyUpdateError(err: unknown): { kind: UpdateErrorKind; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const message = (raw.split('\n').find((l) => l.trim()) ?? raw).trim().slice(0, 300);
  const m = raw.toLowerCase();
  if (/latest\.yml|cannot find .*\.yml|no published versions|unable to find latest version/.test(m)) return { kind: 'no-release', message };
  if (/rate limit|\b403\b|\b429\b/.test(m)) return { kind: 'rate-limit', message };
  if (/sha512 checksum mismatch|checksum/.test(m)) return { kind: 'checksum', message };
  if (/err_internet_disconnected|err_name_not_resolved|enotfound|eai_again|err_network_changed|err_connection|econnrefused|econnreset|etimedout|err_timed_out|socket hang up|net::/.test(m))
    return { kind: 'network', message };
  return { kind: 'other', message };
}

export class UpdateManager {
  private state: UpdateState;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private readonly now: () => number;

  constructor(private readonly opts: UpdateManagerOptions) {
    this.now = opts.now ?? Date.now;
    this.state = opts.updater
      ? { status: 'idle', current: opts.current }
      : { status: 'disabled', current: opts.current, disabled: opts.disabled ?? 'dev' };
    const u = opts.updater;
    if (!u) return;
    // 后台自动下载；下载好之后，用户正常退出时也会静默装上
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;
    u.on('checking-for-update', () => {
      if (this.state.status === 'ready' || this.state.status === 'downloading') return;
      this.set({ status: 'checking', current: opts.current });
    });
    u.on('update-available', (info: { version?: string }) => {
      const latest = String(info?.version ?? '');
      opts.log(`[update] 发现新版本 ${latest}，开始下载\n`);
      if (this.state.status === 'ready' && this.state.latest === latest) return;
      this.set({ status: 'downloading', current: opts.current, latest, percent: 0, releaseUrl: opts.releaseUrl(latest) });
    });
    u.on('update-not-available', () => {
      this.inFlight = false;
      if (this.state.status === 'ready') return;
      this.set({ status: 'none', current: opts.current, checkedAt: this.now() });
    });
    u.on('download-progress', (p: { percent?: number }) => {
      if (this.state.status !== 'downloading') return;
      const percent = Math.max(0, Math.min(100, Math.round(Number(p?.percent ?? 0))));
      if (percent === this.state.percent) return;
      this.set({ ...this.state, percent });
    });
    u.on('update-downloaded', (info: { version?: string }) => {
      this.inFlight = false;
      const latest = String(info?.version ?? this.state.latest ?? '');
      opts.log(`[update] ${latest} 已下载，等用户重启或退出时安装\n`);
      this.set({ status: 'ready', current: opts.current, latest, percent: 100, checkedAt: this.now(), releaseUrl: opts.releaseUrl(latest) });
    });
    u.on('error', (err: unknown) => {
      this.inFlight = false;
      const { kind, message } = classifyUpdateError(err);
      opts.log(`[update] 出错：${message}\n`);
      // 已经下载好的更新不被之后一次检查失败盖掉
      if (this.state.status === 'ready') return;
      this.set({ status: 'error', current: opts.current, errorKind: kind, error: message, checkedAt: this.now() });
    });
  }

  getState(): UpdateState {
    return this.state;
  }

  private set(next: UpdateState): void {
    this.state = next;
    this.opts.onState(next);
  }

  /** 开始定时检查：启动后一会儿查一次，之后每隔几小时查一次 */
  start(): void {
    if (!this.opts.updater || this.firstTimer || this.interval) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      void this.check();
    }, this.opts.firstCheckMs ?? FIRST_CHECK_MS);
    this.interval = setInterval(() => void this.check(), this.opts.intervalMs ?? CHECK_INTERVAL_MS);
    this.firstTimer.unref?.();
    this.interval.unref?.();
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.interval) clearInterval(this.interval);
    this.firstTimer = null;
    this.interval = null;
  }

  /** 检查一次（手动或定时）。正在查、正在下载、已经下载好时不重复发起 */
  async check(): Promise<UpdateState> {
    const u = this.opts.updater;
    if (!u || this.inFlight || this.state.status === 'downloading' || this.state.status === 'ready') return this.state;
    this.inFlight = true;
    try {
      await u.checkForUpdates();
    } catch (e) {
      // electron-updater 一般会同时发 error 事件；这里兜底，免得状态卡在「检查中」
      this.inFlight = false;
      if (this.state.status !== 'error') {
        const { kind, message } = classifyUpdateError(e);
        this.set({ status: 'error', current: this.opts.current, errorKind: kind, error: message, checkedAt: this.now() });
      }
    }
    return this.state;
  }

  canInstall(): boolean {
    return this.state.status === 'ready';
  }

  /** 退出并静默安装，装完自动重新打开。调用前要先停服务、收尾（见 main.ts） */
  install(): boolean {
    if (!this.opts.updater || !this.canInstall()) return false;
    this.stop();
    this.opts.log(`[update] 重启安装 ${this.state.latest}\n`);
    this.opts.updater.quitAndInstall(true, true);
    return true;
  }
}

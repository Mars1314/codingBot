// 桌面版的自动更新状态：主进程推送（见 desktop/src/updater.ts），这里订阅并拼成给人看的文字。
// 网页版没有自动更新，desktop() 为 null 时什么也不做。
import { useEffect, useState } from 'react';
import { locale, tr } from './i18n';
import { desktop } from './platform';

export type UpdateStatus = 'disabled' | 'idle' | 'checking' | 'none' | 'downloading' | 'ready' | 'error';

export interface UpdateState {
  status: UpdateStatus;
  current: string;
  latest?: string;
  percent?: number;
  disabled?: 'dev' | 'platform';
  errorKind?: 'no-release' | 'network' | 'rate-limit' | 'checksum' | 'other';
  error?: string;
  checkedAt?: number;
  releaseUrl?: string;
}

const STATUSES = new Set<UpdateStatus>(['disabled', 'idle', 'checking', 'none', 'downloading', 'ready', 'error']);

/** 主进程发来的状态先校验一遍（老版本主进程没有这些接口） */
export function readUpdateState(raw: unknown): UpdateState | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.status !== 'string' || !STATUSES.has(o.status as UpdateStatus) || typeof o.current !== 'string') return null;
  const s: UpdateState = { status: o.status as UpdateStatus, current: o.current };
  if (typeof o.latest === 'string' && o.latest) s.latest = o.latest;
  if (typeof o.percent === 'number' && Number.isFinite(o.percent)) s.percent = Math.max(0, Math.min(100, Math.round(o.percent)));
  if (o.disabled === 'dev' || o.disabled === 'platform') s.disabled = o.disabled;
  if (o.errorKind === 'no-release' || o.errorKind === 'network' || o.errorKind === 'rate-limit' || o.errorKind === 'checksum' || o.errorKind === 'other') s.errorKind = o.errorKind;
  if (typeof o.error === 'string' && o.error) s.error = o.error;
  if (typeof o.checkedAt === 'number' && Number.isFinite(o.checkedAt)) s.checkedAt = o.checkedAt;
  if (typeof o.releaseUrl === 'string' && /^https:\/\/github\.com\//.test(o.releaseUrl)) s.releaseUrl = o.releaseUrl;
  return s;
}

/** 当前的更新状态；网页版、老版本桌面端返回 null */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    const d = desktop();
    if (!d?.updateState || !d.onUpdateState) return;
    let alive = true;
    const off = d.onUpdateState((raw) => {
      const s = readUpdateState(raw);
      if (alive && s) setState(s);
    });
    void d
      .updateState()
      .then((raw) => {
        const s = readUpdateState(raw);
        if (alive && s) setState(s);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return state;
}

/** 状态的一句话说明（设置窗口里显示） */
export function updateStatusText(s: UpdateState): string {
  switch (s.status) {
    case 'disabled':
      return s.disabled === 'platform' ? tr('自动更新目前只支持 Windows 安装版') : tr('开发版不检查更新');
    case 'idle':
      return tr('启动后会自动检查新版本');
    case 'checking':
      return tr('正在检查更新…');
    case 'none':
      return s.checkedAt
        ? tr('已经是最新版本（{time} 检查）', { time: new Date(s.checkedAt).toLocaleString(locale(), { hour12: false }) })
        : tr('已经是最新版本');
    case 'downloading':
      return tr('正在下载新版本 {version}（{percent}%）', { version: s.latest ?? '', percent: s.percent ?? 0 });
    case 'ready':
      return tr('新版本 {version} 已下载好：现在重启就能用上，不重启的话下次退出时自动安装', { version: s.latest ?? '' });
    case 'error':
      switch (s.errorKind) {
        case 'no-release':
          return tr('GitHub 上还没有带更新信息的版本');
        case 'network':
          return tr('检查更新失败：连不上 GitHub，检查网络或代理');
        case 'rate-limit':
          return tr('检查更新失败：GitHub 暂时限制了访问，过一会儿会自动再试');
        case 'checksum':
          return tr('下载的安装包校验没通过，下次检查时会重新下载');
        default:
          return tr('检查更新失败：{error}', { error: s.error ?? tr('未知错误') });
      }
  }
}

/**
 * 重启并安装。有任务在跑时主进程先返回 busy，这里问过用户再带 confirmed 重试。
 * 返回 false 表示没开始安装（用户取消，或者出错，出错时 onError 收到原因）。
 */
export async function restartToUpdate(onError: (message: string) => void): Promise<boolean> {
  const d = desktop();
  if (!d?.installUpdate) return false;
  try {
    let r = await d.installUpdate(false);
    if (!r.ok && r.busy) {
      const yes = confirm(tr('有 {busy} 个任务正在进行。重启更新会中止它们（对话记录会保留，重启后可以继续）。现在重启？', { busy: r.busy }));
      if (!yes) return false;
      r = await d.installUpdate(true);
    }
    if (!r.ok) onError(r.error ?? tr('没能开始更新'));
    return r.ok;
  } catch (e) {
    onError(e instanceof Error ? e.message : String(e));
    return false;
  }
}

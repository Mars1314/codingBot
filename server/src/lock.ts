import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { tr } from './i18n.js';
export class DataDirInUseError extends Error {
  constructor(
    readonly holderPid: number,
    dir: string,
  ) {
    super(tr('数据目录 {dir} 正被另一个 codingBot 服务使用（进程 {holderPid}）。请先关闭它（例如开发模式下的 npm run dev），再启动。', { dir, holderPid }));
    this.name = 'DataDirInUseError';
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHolder(file: string): number {
  try {
    return Number(JSON.parse(readFileSync(file, 'utf8')).pid) || 0;
  } catch {
    return 0;
  }
}

function readStartedAt(file: string): number {
  try {
    return Number(JSON.parse(readFileSync(file, 'utf8')).startedAt) || 0;
  } catch {
    return 0;
  }
}

/**
 * 取某个进程的创建时间（毫秒）。取不到就返回 null。
 * Windows 用 PowerShell 读 StartTime；其它平台用 ps 的 lstart。
 */
function processCreateTimeMs(pid: number): number | null {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 3000 },
      ).trim();
      const fileTime = Number(out);
      if (!Number.isFinite(fileTime) || fileTime <= 0) return null;
      return fileTime / 10_000 - 11_644_473_600_000; // FILETIME(1601 起的 100ns) → Unix 毫秒
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const t = Date.parse(out);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/**
 * 记录里的 pid 是否确实还是当初持锁的那个进程。
 *
 * 只看 pid 是否存活不够：进程退出后 pid 会被系统回收，可能分配给毫不相干的新
 * 进程（开发机上就被 Windows 的 WUDFHost.exe 复用了旧 pid，导致锁永远被判成
 * 「还有人在用」、服务再也起不来）。这里按进程创建时间交叉核对：
 *   - 记录里没有 startedAt（老锁文件）→ 无法核对，沿用旧逻辑只看 pid；
 *   - 取不到创建时间 → 同上（宁可多等，也不误杀真正的持有者）；
 *   - 创建时间早于本次开机 → 是上个开机周期的旧记录，老进程肯定没了；
 *   - 创建时间明显晚于记录时间 → 是后来复用了同一 pid 的新进程，不是原持有者。
 */
function isSameLiveProcess(pid: number, startedAt: number, cache?: Map<string, number | null>): boolean {
  if (!isAlive(pid)) return false;
  if (!startedAt) return true;
  // 先比记录里的 startedAt 与本次开机时间：如果锁是在上次开机周期写下的，老进程不可能还活着
  const boot = Date.now() - os.uptime() * 1000;
  if (startedAt < boot - 5_000) return false;
  const key = `${pid}:${startedAt}`;
  let created: number | null;
  if (cache && cache.has(key)) {
    created = cache.get(key) ?? null;
  } else {
    created = processCreateTimeMs(pid);
    cache?.set(key, created);
  }
  if (created === null) return true;
  return created <= startedAt + 60_000;
}

/**
 * 同一个数据目录同时只允许一个后端，否则两个进程会互相覆盖任务文件。
 * 锁文件里记录进程号；持有者已经退出（崩溃、被强杀）时自动接管。
 * 持有者还活着时最多等 waitMs（开发模式热重启时旧进程可能还没退出）。
 */
export async function acquireDataDirLock(dir: string, waitMs = 5000): Promise<() => void> {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'server.lock');
  const deadline = Date.now() + waitMs;
  const createCache = new Map<string, number | null>();
  for (;;) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      closeSync(fd);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (readHolder(file) === process.pid) {
          try {
            unlinkSync(file);
          } catch {
            /* 已被删除 */
          }
        }
      };
      process.once('exit', release);
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const pid = readHolder(file);
    const startedAt = readStartedAt(file);
    if (pid && pid !== process.pid && isSameLiveProcess(pid, startedAt, createCache)) {
      if (Date.now() >= deadline) throw new DataDirInUseError(pid, dir);
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    try {
      unlinkSync(file); // 持有者已不在，接管
    } catch {
      /* 另一个进程刚好也在接管，下一轮再试 */
    }
  }
}

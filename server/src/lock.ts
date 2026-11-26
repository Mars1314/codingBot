import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

export class DataDirInUseError extends Error {
  constructor(
    readonly holderPid: number,
    dir: string,
  ) {
    super(`数据目录 ${dir} 正被另一个 codingBot 服务使用（进程 ${holderPid}）。请先关闭它（例如开发模式下的 npm run dev），再启动。`);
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

/**
 * 同一个数据目录同时只允许一个后端，否则两个进程会互相覆盖任务文件。
 * 锁文件里记录进程号；持有者已经退出（崩溃、被强杀）时自动接管。
 * 持有者还活着时最多等 waitMs（开发模式热重启时旧进程可能还没退出）。
 */
export async function acquireDataDirLock(dir: string, waitMs = 5000): Promise<() => void> {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'server.lock');
  const deadline = Date.now() + waitMs;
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
    if (pid && pid !== process.pid && isAlive(pid)) {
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

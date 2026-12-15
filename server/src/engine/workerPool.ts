import { realpathSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKER_LIMITS } from '../storage/settingsStore.js';
import type { Settings } from '../types.js';
import { resolveToolPath } from './fileCoord.js';

type Limits = Pick<Settings, 'maxParallelWorkers' | 'maxTotalWorkers'>;
type WaitReason = 'files' | 'capacity';

export interface WorkerSlots {
  readonly max: number;
  acquire(signal?: AbortSignal, onQueued?: (reason: WaitReason) => void, files?: string[], runId?: string): Promise<boolean>;
  release(runId?: string): void;
}

/**
 * 新文件本身不能 realpath，沿父目录上溯到已有目录，再补回尾部。
 * 缓存只在本次计算中使用，避免后面的工单沿用已经改变的软链。
 */
function physicalPath(abs: string, cache: Map<string, string>): string {
  const tail: string[] = [];
  let current = abs;
  while (!cache.has(current)) {
    try {
      cache.set(current, realpathSync.native(current));
    } catch {
      const parent = path.dirname(current);
      // 盘符、网络共享根目录也不可访问时仍然按原路径协调。
      if (parent === current) return abs;
      tail.push(current);
      current = parent;
    }
  }
  let resolved = cache.get(current)!;
  for (const part of tail.reverse()) {
    resolved = path.join(resolved, path.basename(part));
    cache.set(part, resolved);
  }
  return resolved;
}

// Windows 长路径前缀 \\?\ 中的问号不是通配符。
function slashPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
}

/** 只检查工单声明的路径。含 * 或 ? 的通配符按所在目录保守排队。 */
export function workerPaths(workDir: string, files: string[]): string[] {
  const cache = new Map<string, string>();
  const paths = new Set<string>();
  for (const file of files) {
    const raw = slashPath(file.trim());
    const glob = raw.search(/[*?]/);
    const fixed = glob < 0 ? raw : raw.slice(0, raw.lastIndexOf('/', glob) + 1);
    const abs = resolveToolPath(fixed || '.', workDir);
    // 原路径也保留，避免改动软链本身时与其父目录并行。
    paths.add(slashPath(abs).toLowerCase());
    paths.add(slashPath(physicalPath(abs, cache)).toLowerCase());
  }
  return [...paths];
}

/** 按目录边界比较，src 与 src-old 不重叠。 */
const directoryKey = (p: string) => p.endsWith('/') ? p : p + '/';

export function pathsOverlap(a: string, b: string): boolean {
  const left = directoryKey(a);
  const right = directoryKey(b);
  return left.startsWith(right) || right.startsWith(left);
}

interface Work {
  taskId: string;
  runId?: string;
  paths: string[];
  ancestors: string[];
}

/** 预先展开各级目录。一次派发只需查找路径和父目录，不必两两比较所有工单的文件。 */
function scope(workDir: string, files: string[]) {
  const paths = workerPaths(workDir, files).map(directoryKey);
  const parents = new Set<string>();
  for (const key of paths) {
    for (let i = key.indexOf('/'); i < key.length - 1; i = key.indexOf('/', i + 1)) {
      parents.add(key.slice(0, i + 1));
    }
  }
  return { paths, ancestors: [...parents] };
}

class PathIndex {
  private readonly paths = new Set<string>();
  private readonly ancestors = new Set<string>();

  add(work: Work): void {
    for (const p of work.paths) this.paths.add(p);
    for (const p of work.ancestors) this.ancestors.add(p);
  }

  overlaps(work: Work): boolean {
    return work.paths.some((p) => this.paths.has(p) || this.ancestors.has(p))
      || work.ancestors.some((p) => this.paths.has(p));
  }
}

interface Waiter {
  work: Work;
  signal?: AbortSignal;
  grant: () => void;
  onQueued?: (reason: WaitReason) => void;
  reason?: WaitReason;
}

/**
 * 所有派工共用一张队列。名额和文件范围一次拿齐，等待期间两者都不占。
 * 每次优先派给最久没拿到名额的任务，同一任务的独立工单按入队顺序开始。
 */
export class WorkerPool {
  private readonly active = new Set<Work>();
  private readonly queue = new Set<Waiter>();
  private readonly lastTurn = new Map<string, number>();
  private turn = 0;

  constructor(private readonly settings: () => Limits) {}

  private limits() {
    const s = this.settings();
    return {
      perTask: s.maxParallelWorkers ?? DEFAULT_WORKER_LIMITS.maxParallelWorkers,
      total: s.maxTotalWorkers ?? DEFAULT_WORKER_LIMITS.maxTotalWorkers,
    };
  }

  forTask(taskId: string, workDir: string): WorkerSlots {
    const pool = this;
    return {
      get max() {
        const limits = pool.limits();
        return Math.min(limits.perTask, limits.total);
      },
      acquire: (signal, onQueued, files = [], runId) => {
        if (signal?.aborted) return Promise.resolve(false);
        const work = { taskId, runId, ...scope(workDir, files) };
        return new Promise<boolean>((resolve) => {
          const cancel = () => {
            if (!this.queue.delete(waiter)) return;
            resolve(false);
            this.forgetIdle(taskId);
            this.refresh();
          };
          const waiter: Waiter = {
            work,
            signal,
            onQueued,
            grant: () => {
              signal?.removeEventListener('abort', cancel);
              resolve(true);
            },
          };
          // 新任务优先于刚拿到名额的任务，但不能让持续新来的任务抢在老任务前面。
          if (!this.lastTurn.has(taskId)) this.lastTurn.set(taskId, this.turn - 1);
          this.queue.add(waiter);
          signal?.addEventListener('abort', cancel, { once: true });
          this.refresh();
        });
      },
      release: (runId) => {
        // 只释放本工单的文件与名额，重复释放不能误伤并行中的其他工单。
        for (const held of this.active) {
          if (held.taskId !== taskId || held.runId !== runId) continue;
          this.active.delete(held);
          this.forgetIdle(taskId);
          this.refresh();
          break;
        }
      },
    };
  }

  private forgetIdle(taskId: string): void {
    for (const work of this.active) if (work.taskId === taskId) return;
    for (const w of this.queue) if (w.work.taskId === taskId) return;
    this.lastTurn.delete(taskId);
  }

  /** 保存设置时也调用。缩容不打断在跑的工单，扩容立即派发。 */
  refresh(): void {
    if (!this.queue.size) return;
    const { perTask, total } = this.limits();
    const running = new Map<string, number>();
    for (const { taskId } of this.active) {
      running.set(taskId, (running.get(taskId) ?? 0) + 1);
    }
    while (this.queue.size) {
      const reserved = new PathIndex();
      if (this.active.size < total) for (const work of this.active) reserved.add(work);
      const blocked = new Set<Waiter>();
      let next: Waiter | undefined;
      let oldest = Infinity;
      for (const w of this.queue) {
        // 多张工单共用同一个 signal。第一张取消时，其他工单的监听器可能还没执行。
        if (w.signal?.aborted) continue;
        const { taskId } = w.work;
        if (this.active.size < total && (running.get(taskId) ?? 0) < perTask) {
          // 先到且等文件的工单优先，避免多文件工单被后续的小工单反复插队。
          if (reserved.overlaps(w.work)) {
            blocked.add(w);
          } else {
            const last = this.lastTurn.get(taskId) ?? 0;
            if (last < oldest) {
              next = w;
              oldest = last;
            }
          }
          reserved.add(w.work);
        }
      }
      if (!next) {
        for (const w of this.queue) {
          if (w.signal?.aborted) continue;
          const reason = blocked.has(w) ? 'files' : 'capacity';
          if (w.reason === reason) continue;
          w.reason = reason;
          w.onQueued?.(reason);
        }
        return;
      }
      const { work } = next;
      this.queue.delete(next);
      this.active.add(work);
      this.lastTurn.set(work.taskId, ++this.turn);
      running.set(work.taskId, (running.get(work.taskId) ?? 0) + 1);
      next.grant();
    }
  }
}

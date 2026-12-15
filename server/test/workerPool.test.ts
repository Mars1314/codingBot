import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkerPool, pathsOverlap, workerPaths } from '../src/engine/workerPool.js';
import { useTempHome } from './helpers.js';

describe('工人并发调度', () => {
  it('16 个任务同时派发 256 张工单，允许 64 张并行并完整排空队列', async () => {
    const pool = new WorkerPool(() => ({ maxParallelWorkers: 16, maxTotalWorkers: 64 }));
    let busy = 0;
    let peak = 0;
    let finished = 0;
    const batches = Array.from({ length: 16 }, (_, task) => {
      const slots = pool.forTask(String(task), process.cwd());
      return Array.from({ length: 16 }, async (_, order) => {
        const files = Array.from({ length: 5 }, (_, i) => `src/file-${task}-${order}-${i}.ts`);
        const ok = await slots.acquire(undefined, undefined, files, String(order));
        if (!ok) return;
        peak = Math.max(peak, ++busy);
        await Promise.resolve();
        busy--;
        finished++;
        slots.release(String(order));
      });
    });
    await Promise.all(batches.flat());
    expect({ peak, busy, finished }).toEqual({ peak: 64, busy: 0, finished: 256 });
  });

  it('单任务和全局上限共同生效，跨任务轮流放行，同一任务按顺序', async () => {
    const pool = new WorkerPool(() => ({ maxParallelWorkers: 2, maxTotalWorkers: 2 }));
    const a = pool.forTask('a', '/demo');
    const b = pool.forTask('b', '/demo');
    await a.acquire(undefined, undefined, [], '1');
    await a.acquire(undefined, undefined, [], '2');
    const started: string[] = [];
    const a3 = a.acquire(undefined, undefined, [], '3').then(() => started.push('a3'));
    const a4 = a.acquire(undefined, undefined, [], '4').then(() => started.push('a4'));
    const b1 = b.acquire(undefined, undefined, [], '1').then(() => started.push('b1'));
    const b2 = b.acquire(undefined, undefined, [], '2').then(() => started.push('b2'));
    a.release('1');
    a.release('1');
    await b1;
    expect(started).toEqual(['b1']);
    b.release('1');
    await a3;
    a.release('2');
    await b2;
    a.release('3');
    await a4;
    expect(started).toEqual(['b1', 'a3', 'b2', 'a4']);
    a.release('4');
    b.release('2');
  });

  it('单任务满载不挡别的任务，扩容立即放行，缩容不抢占', async () => {
    const limits = { maxParallelWorkers: 1, maxTotalWorkers: 3 };
    const pool = new WorkerPool(() => limits);
    const a = pool.forTask('a', '/demo');
    const b = pool.forTask('b', '/demo');
    const queued = vi.fn();
    expect(a.max).toBe(1);
    await a.acquire();
    const a2 = a.acquire(undefined, queued);
    await b.acquire();
    expect(queued).toHaveBeenCalledWith('capacity');
    limits.maxParallelWorkers = 4;
    pool.refresh();
    expect(a.max).toBe(3);
    await expect(a2).resolves.toBe(true);

    limits.maxTotalWorkers = 1;
    pool.refresh();
    const began = vi.fn();
    const a3 = a.acquire().then(began);
    a.release();
    b.release();
    await Promise.resolve();
    expect(began).not.toHaveBeenCalled();
    a.release();
    await a3;
    expect(began).toHaveBeenCalledWith(true);
    a.release();
  });

  it('不同工作区独立执行，同一目录的写入范围冲突会排队，其他工单可先执行', async () => {
    const pool = new WorkerPool(() => ({}));
    const a = pool.forTask('a', '/demo');
    const b = pool.forTask('b', '/demo/src');
    const c = pool.forTask('c', '/other');
    await a.acquire(undefined, undefined, ['src/'], 'dir');
    const queued = vi.fn();
    const waiting = b.acquire(undefined, queued, ['a.ts'], 'same');
    await c.acquire(undefined, undefined, ['src/a.ts'], 'other');
    await a.acquire(undefined, undefined, ['src-old/a.ts'], 'free');
    expect(queued.mock.calls).toEqual([['files']]);
    a.release('dir');
    await expect(waiting).resolves.toBe(true);
    b.release('same');
    a.release('free');
    c.release('other');
  });

  it('排队原因变化会通知，共用信号中止时不误放行，也不泄漏名额', async () => {
    const pool = new WorkerPool(() => ({ maxParallelWorkers: 3, maxTotalWorkers: 2 }));
    const slots = pool.forTask('a', '/demo');
    const ctrl = new AbortController();
    const queued = vi.fn();
    await slots.acquire(undefined, undefined, ['a'], 'a');
    await slots.acquire(undefined, undefined, ['b'], 'b');
    const both = slots.acquire(ctrl.signal, queued, ['a', 'c'], 'both');
    const c = slots.acquire(ctrl.signal, undefined, ['c'], 'c');
    const next = slots.acquire(undefined, undefined, ['c'], 'next');
    slots.release('b');
    expect(queued.mock.calls).toEqual([['capacity'], ['files']]);
    ctrl.abort();
    expect(await Promise.all([both, c, next])).toEqual([false, false, true]);
    expect(await slots.acquire(ctrl.signal)).toBe(false);
    slots.release('a');
    slots.release('next');
    await expect(Promise.all([slots.acquire(), slots.acquire()])).resolves.toEqual([true, true]);
    slots.release();
    slots.release();
  });

  it('按目录边界检查相对路径、Windows 写法和通配符', () => {
    const [root, src, child, other] = workerPaths('/demo', ['.', 'src/', '@.\\SRC\\tests\\..\\index.ts', 'src2/file']);
    expect(pathsOverlap(src, child)).toBe(true);
    expect(pathsOverlap(child, src)).toBe(true);
    expect(pathsOverlap(src, other)).toBe(false);
    expect(pathsOverlap(root, other)).toBe(true);
    expect(workerPaths('/demo', ['src/**/*.ts', './src/*.js'])).toEqual([src]);
    expect(workerPaths('/demo', ['*.json'])).toEqual([root]);
  });

  it('目录软链、真实路径和未创建的多层子路径共用写入范围', async () => {
    const home = useTempHome();
    try {
      const target = path.join(home.dir, 'actual');
      const alias = path.join(home.dir, 'linked');
      mkdirSync(target);
      symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const pool = new WorkerPool(() => ({}));
      const a = pool.forTask('a', home.dir);
      const b = pool.forTask('b', target);
      await a.acquire(undefined, undefined, ['linked/new/dir/file.ts'], 'file');
      const queued = vi.fn();
      const parent = b.acquire(undefined, queued, ['new/dir'], 'parent');
      expect(queued).toHaveBeenCalledWith('files');
      await b.acquire(undefined, undefined, ['new/sibling.ts'], 'other');
      a.release('file');
      await expect(parent).resolves.toBe(true);
      b.release('parent');
      b.release('other');
    } finally {
      home.cleanup();
    }
  });
});

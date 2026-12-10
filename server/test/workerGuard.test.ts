import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, WorkerGuard, guardPolicyFor } from '../src/engine/workerGuard.js';
import { guardAdvice, workerBudgetHint } from '../src/engine/promptsWorker.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('工人看门狗', () => {
  it('一直没动静就判卡死', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, stallMs: 1000 }, c.now);
    g.setOpenTools(1);
    c.advance(999);
    expect(g.check()).toBeNull();
    c.advance(2);
    const v = g.check();
    expect(v?.kind).toBe('stall');
    expect(v?.text).toContain('没有返回');
  });

  it('没有工具在跑时，超过 stallMs 也不算卡死', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, stallMs: 1000 }, c.now);
    g.setOpenTools(0);
    c.advance(1500);
    expect(g.check()).toBeNull();
  });

  it('有工具在跑且超过 stallMs 没返回 → 卡死', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, stallMs: 1000 }, c.now);
    g.setOpenTools(1);
    c.advance(1500);
    const v = g.check();
    expect(v?.kind).toBe('stall');
    expect(v?.text).toContain('工人有工具已经');
    expect(v?.text).toContain('没有返回');
  });

  it('有动静就把计时器刷新，不误杀', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, stallMs: 1000 }, c.now);
    c.advance(900);
    g.call('read', { path: 'a.txt' });
    c.advance(900);
    expect(g.check()).toBeNull();
  });

  it('同一工具同样参数反复做 → 死循环', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, repeatCalls: 3 }, c.now);
    g.call('read', { path: 'a.txt' });
    g.call('read', { path: 'a.txt' });
    expect(g.check()).toBeNull();
    g.call('read', { path: 'a.txt' });
    const v = g.check();
    expect(v?.kind).toBe('loop');
    expect(v?.text).toContain('read');
  });

  it('同样操作但参数不同 → 不算死循环', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, repeatCalls: 3 }, c.now);
    g.call('read', { path: 'a.txt' });
    g.call('read', { path: 'b.txt' });
    g.call('read', { path: 'c.txt' });
    expect(g.check()).toBeNull();
  });

  it('反复撞同一个错也算死循环', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, repeatErrors: 2 }, c.now);
    g.error('Error: ENOENT no such file');
    expect(g.check()).toBeNull();
    g.error('Error: ENOENT   no such file');
    expect(g.check()?.kind).toBe('loop');
  });

  it('上下文被压缩到阈值 → 工单太大', () => {
    const c = clock();
    const g = new WorkerGuard({ ...DEFAULT_GUARD, compactions: 2 }, c.now, 32_000);
    g.compact();
    expect(g.check()).toBeNull();
    g.compact();
    const v = g.check();
    expect(v?.kind).toBe('too-big');
    expect(v?.text).toContain('压缩了 2 次');
    expect(v?.text).toContain('32k');
  });
});

describe('上下文窗口决定策略', () => {
  it('窗口越小越不容忍压缩', () => {
    expect(guardPolicyFor(32_000).compactions).toBe(1);
    expect(guardPolicyFor(128_000).compactions).toBe(2);
    expect(guardPolicyFor(1_000_000).compactions).toBe(3);
    expect(guardPolicyFor(null)).toEqual(DEFAULT_GUARD);
  });

  it('给主模型的预算提示会写清窗口和单张工单上限', () => {
    const hint = workerBudgetHint(32_000);
    expect(hint).toContain('32k');
    expect(hint).toContain('拆');
    expect(hint).toContain('中断');
    expect(workerBudgetHint(null)).toContain('上下文窗口');
  });

  it('三种中断都给得出可执行的下一步', () => {
    for (const kind of ['stall', 'loop', 'too-big'] as const) {
      const advice = guardAdvice(kind);
      expect(advice.length).toBeGreaterThan(10);
    }
  });
});

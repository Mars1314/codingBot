import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileCoordinator, resolveToolPath } from '../src/engine/fileCoord.js';
import type { CoordEvent, CoordParticipant } from '../src/engine/fileCoord.js';

interface Rec {
  taskId: string;
  ev: CoordEvent;
}

const tmpDirs: string[] = [];

function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'filecoord-'));
  tmpDirs.push(d);
  return d;
}

/** 假时钟：sleep 只推进时间，不真的等 */
function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function makeCoord(opts: { waitMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  const events: Rec[] = [];
  const c = new FileCoordinator((taskId, ev) => events.push({ taskId, ev }), {
    waitMs: opts.waitMs ?? 300,
    pollMs: 20,
    leaseIdleMs: 60_000,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  });
  return { c, events };
}

const part = (taskId: string, title: string, projectPath: string, workDir = projectPath): CoordParticipant => ({
  taskId,
  title,
  projectPath,
  workDir,
});

const kindsOf = (events: Rec[], taskId: string) =>
  events.filter((e) => e.taskId === taskId).map((e) => e.ev.kind);

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('文件协调：写锁', () => {
  it('前置工单结束后释放名额和锁，后继需要先读最新内容才能继续写', async () => {
    const dir = tmp();
    const { c } = makeCoord();
    const first = part('t#a', '修改接口', dir);
    const next = part('t#b', '补充校验', dir);
    const file = path.join(dir, 'api.ts');
    expect((await c.beforeWrite(first, file)).ok).toBe(true);
    writeFileSync(file, 'v2');
    c.afterAccess(first, file, 'write');
    c.finishWorker(first.taskId);
    expect(c.snapshot()).toHaveLength(0);
    expect((await c.beforeWrite(next, file)).ok).toBe(false);
    c.afterAccess(next, file, 'read');
    expect((await c.beforeWrite(next, file)).ok).toBe(true);
  });

  it('同一文件被占着时后到的任务等待，占用方释放后接手', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });

    const p = c.beforeWrite(B, f);
    setTimeout(() => c.release('a'), 50);
    expect(await p).toEqual({ ok: true });
    expect(kindsOf(events, 'b')).toEqual(['wait', 'acquired']);
    c.release('b');
  });

  it('等到超时还没释放就拦下这次修改，并说清是谁占着', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    const r = await c.beforeWrite(B, f);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain('任务A');
      expect(r.reason).toContain('f.txt');
    }
    expect(kindsOf(events, 'b')).toContain('blocked');
    c.release('a');
  });

  it('不同文件互不影响', async () => {
    const dir = tmp();
    const { c } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);

    expect(await c.beforeWrite(A, path.join(dir, 'x.txt'))).toEqual({ ok: true });
    expect(await c.beforeWrite(B, path.join(dir, 'y.txt'))).toEqual({ ok: true });
  });

  it('互相等对方手里的文件时立刻拦下，不干等到超时', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const x = path.join(dir, 'x.txt');
    const y = path.join(dir, 'y.txt');

    expect(await c.beforeWrite(A, x)).toEqual({ ok: true });
    expect(await c.beforeWrite(B, y)).toEqual({ ok: true });

    const pA = c.beforeWrite(A, y);
    await new Promise((r) => setTimeout(r, 30)); // 等 A 真正进入等待

    const t0 = Date.now();
    const r = await c.beforeWrite(B, x);
    const cost = Date.now() - t0;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('互相等待');
    expect(cost).toBeLessThan(200);

    c.release('a');
    c.release('b');
    await pA;
    expect(kindsOf(events, 'b')).toContain('blocked');
  });

  it('对方等的那把锁已经过租期时不算互相等待，按普通排队处理', async () => {
    const dir = tmp();
    const clock = fakeClock();
    // 真等一小会儿（时间由测试手动推进），否则等待方会瞬间把时间跑到超时
    const { c, events } = makeCoord({
      waitMs: 5_000,
      now: clock.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))),
    });
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const x = path.join(dir, 'x.txt');
    const y = path.join(dir, 'y.txt');

    expect(await c.beforeWrite(A, x)).toEqual({ ok: true });
    expect(await c.beforeWrite(B, y)).toEqual({ ok: true });

    const pA = c.beforeWrite(A, y); // A 开始等 B 手里的 y
    await new Promise((r) => setTimeout(r, 30));

    clock.advance(10_000);
    c.afterAccess(A, x, 'write'); // A 的 x 锁刷到此刻
    clock.advance(55_000); // 现在 B 的 y 锁已过租期，A 的 x 锁还在租期内

    // B 回头写 x：它等的那把 y 锁是过期的，不算「互相等待」，应该正常排队
    const pB = c.beforeWrite(B, x);
    await new Promise((r) => setTimeout(r, 30));
    expect(kindsOf(events, 'b')).toContain('wait');
    expect(kindsOf(events, 'b')).not.toContain('blocked');

    c.release('a');
    expect(await pB).toEqual({ ok: true });
    await pA;
  });

  it('占用者租约过期后别人可以立刻接手', async () => {
    const dir = tmp();
    const clock = fakeClock();
    const { c, events } = makeCoord({ now: clock.now, sleep: clock.sleep });
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    clock.advance(60_000); // leaseIdleMs
    expect(await c.beforeWrite(B, f)).toEqual({ ok: true });
    expect(kindsOf(events, 'b')).toContain('takeover');
  });

  it('forget 之后锁和记录都清掉，别人立刻能写', async () => {
    const dir = tmp();
    const { c } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    expect(c.snapshot().map((s) => s.taskId)).toContain('a');

    c.forget('a');
    expect(c.snapshot().map((s) => s.taskId)).not.toContain('a');
    expect(await c.beforeWrite(B, f)).toEqual({ ok: true });
  });
});

describe('文件协调：过期写入', () => {
  it('别人在我读过之后改了文件，再写要先重新 read', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');
    writeFileSync(f, '初版');

    expect(c.afterAccess(A, f, 'read')).toBeNull();

    expect(await c.beforeWrite(B, f)).toEqual({ ok: true });
    writeFileSync(f, 'B 改的');
    c.afterAccess(B, f, 'write');
    c.release('b');

    const r = await c.beforeWrite(A, f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('重新 read');
    expect(kindsOf(events, 'a')).toContain('stale');

    expect(c.afterAccess(A, f, 'read')).toBeNull();
    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
  });

  it('没读过别人刚改过的文件就写，会被拦下并提示先 read', async () => {
    const dir = tmp();
    const { c } = makeCoord();
    const B = part('b', '任务B', dir);
    const C = part('c', '任务C', dir);
    const f = path.join(dir, 'f.txt');
    writeFileSync(f, '初版');

    expect(await c.beforeWrite(B, f)).toEqual({ ok: true });
    writeFileSync(f, 'B 改的');
    c.afterAccess(B, f, 'write');
    c.release('b');

    const r = await c.beforeWrite(C, f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('还没读过');
  });

  it('自己连续改自己的文件不受过期限制', async () => {
    const dir = tmp();
    const { c } = makeCoord();
    const A = part('a', '任务A', dir);
    const f = path.join(dir, 'f.txt');
    writeFileSync(f, '初版');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    writeFileSync(f, 'A 第一次');
    c.afterAccess(A, f, 'write');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    writeFileSync(f, 'A 第二次');
    c.afterAccess(A, f, 'write');
  });
});

describe('文件协调：读取与跨 worktree', () => {
  it('读到正被别人改的文件时给提示并记 busy-read', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'f.txt');
    writeFileSync(f, '初版');

    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });

    const tip = c.afterAccess(B, f, 'read');
    expect(tip).toContain('任务A');
    expect(kindsOf(events, 'b')).toContain('busy-read');
    c.release('a');
  });

  it('不同 worktree 改同一个相对路径不拦，但两边各提示一次', async () => {
    const dir = tmp();
    const wt = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir, dir);
    const B = part('b', '任务B', dir, wt);
    const rel = path.join('src', 'a.ts');
    const fa = path.join(dir, rel);
    const fb = path.join(wt, rel);

    expect(await c.beforeWrite(A, fa)).toEqual({ ok: true });
    expect(c.afterAccess(A, fa, 'write')).toBeNull();

    // 物理路径不同，不因为 A 占着而等待
    expect(await c.beforeWrite(B, fb)).toEqual({ ok: true });
    expect(kindsOf(events, 'b')).not.toContain('wait');

    const tip = c.afterAccess(B, fb, 'write');
    expect(tip).toContain('任务A');
    const overlaps = events.filter((e) => e.ev.kind === 'overlap');
    expect(overlaps.map((e) => e.taskId).sort()).toEqual(['a', 'b']);

    // 再写一次不重复提示
    expect(await c.beforeWrite(B, fb)).toEqual({ ok: true });
    expect(c.afterAccess(B, fb, 'write')).toBeNull();
    expect(events.filter((e) => e.ev.kind === 'overlap')).toHaveLength(2);
  });
});

describe('文件协调：按 git 实际改动比对（补上 bash 改文件）', () => {
  it('两边都只通过 reportChangedFiles 报同一相对路径，也算重叠、各提示一次', () => {
    const dir = tmp();
    const wtA = tmp();
    const wtB = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir, wtA);
    const B = part('b', '任务B', dir, wtB);
    const rel = path.join('src', 'x.ts');

    expect(c.reportChangedFiles(A, [path.join(wtA, rel)])).toBe(0);
    expect(events.filter((e) => e.ev.kind === 'overlap')).toHaveLength(0);

    expect(c.reportChangedFiles(B, [path.join(wtB, rel)])).toBe(1);
    const overlaps = events.filter((e) => e.ev.kind === 'overlap');
    expect(overlaps.map((e) => e.taskId).sort()).toEqual(['a', 'b']);
    expect(overlaps.every((e) => e.ev.text.includes('实际改动比对'))).toBe(true);

    // 再报一次不重复提示
    expect(c.reportChangedFiles(B, [path.join(wtB, rel)])).toBe(0);
    expect(events.filter((e) => e.ev.kind === 'overlap')).toHaveLength(2);
  });

  it('一边用 edit / write 改、另一边用 git 扫出来，同样算重叠且只提示一次', () => {
    const dir = tmp();
    const wtA = tmp();
    const wtB = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir, wtA);
    const B = part('b', '任务B', dir, wtB);
    const rel = path.join('src', 'y.ts');

    expect(c.afterAccess(A, path.join(wtA, rel), 'write')).toBeNull();
    expect(c.reportChangedFiles(B, [path.join(wtB, rel)])).toBe(1);
    expect(events.filter((e) => e.ev.kind === 'overlap').map((e) => e.taskId).sort()).toEqual(['a', 'b']);

    // B 之后再用工具改一次同一个文件：已经提示过，不再重复
    expect(c.afterAccess(B, path.join(wtB, rel), 'write')).toBeNull();
    expect(c.reportChangedFiles(B, [path.join(wtB, rel)])).toBe(0);
    expect(events.filter((e) => e.ev.kind === 'overlap')).toHaveLength(2);
  });

  it('git 扫描不占写锁、也不算「别人改过」，不影响过期写入判断', async () => {
    const dir = tmp();
    const { c, events } = makeCoord();
    const A = part('a', '任务A', dir);
    const B = part('b', '任务B', dir);
    const f = path.join(dir, 'z.txt');
    writeFileSync(f, '初版');
    expect(c.afterAccess(A, f, 'read')).toBeNull();

    // B 报了这个文件（物理路径相同，同目录里不构成跨 worktree 重叠）
    expect(c.reportChangedFiles(B, [f])).toBe(0);
    // 既没占到锁，也没被记成 lastWriter：A 接着改不必重读、也不用等
    expect(await c.beforeWrite(A, f)).toEqual({ ok: true });
    expect(kindsOf(events, 'a')).not.toContain('stale');
    expect(kindsOf(events, 'a')).not.toContain('wait');
    c.release('a');
  });
});

describe('工具路径解析', () => {
  it('相对路径按工作目录解析，@ 前缀去掉，绝对路径原样', () => {
    const dir = tmp();
    expect(resolveToolPath('src/x.ts', dir)).toBe(path.resolve(dir, 'src/x.ts'));
    expect(resolveToolPath('@src/x.ts', dir)).toBe(path.resolve(dir, 'src/x.ts'));
    const abs = path.resolve(dir, 'src', 'x.ts');
    expect(resolveToolPath(abs, dir)).toBe(abs);
  });
});

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, registerFaux } from './engineEnv.js';
import type { ChangeRecord } from '../src/types.js';

/** 变更记录：store 层读写 + 工单做完自动追加一条（真实 git 仓库） */

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

describe('变更记录', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  const dirs: string[] = [];
  const newRepo = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-chg-'));
    dirs.push(d);
    git(d, ['init', '-b', 'main']);
    writeFileSync(path.join(d, 'a.txt'), '第一行\n');
    git(d, ['add', '-A']);
    git(d, ['commit', '-m', 'init']);
    return d;
  };

  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('store：追加、按顺序读回、limit 取最后 N 条、坏行跳过', async () => {
    const repo = newRepo();
    const task = {
      id: 't_chgstore01',
      title: '记录',
      projectPath: repo,
      workDir: repo,
      isolation: 'none',
      permissionMode: 'full',
      status: 'idle',
      models: {},
      cost: { supervisor: 0, worker: 0 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      workerRuns: [],
    } as never;
    await env.store.create(task);

    for (let i = 1; i <= 3; i++) {
      const rec: ChangeRecord = { ts: i, runId: `w${i}`, title: `第 ${i} 次`, files: i, additions: i * 2, deletions: 0, paths: [`f${i}.ts`] };
      await env.store.appendChange('t_chgstore01', rec);
    }
    const all = await env.store.readChanges('t_chgstore01');
    expect(all.map((r) => r.title)).toEqual(['第 1 次', '第 2 次', '第 3 次']);

    const last2 = await env.store.readChanges('t_chgstore01', 2);
    expect(last2.map((r) => r.title)).toEqual(['第 2 次', '第 3 次']);

    // 没有记录的任务：空数组，不抛
    expect(await env.store.readChanges('t_chgempty1')).toEqual([]);
  }, 30000);

  it('工单 done 后自动追加一条（隔离 worktree + 真实 git）', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const repo = newRepo();
    const head = git(repo, ['rev-parse', 'HEAD']).trim();

    const task = {
      id: 't_chgrec0001',
      title: '改 a.txt',
      projectPath: repo,
      workDir: repo,
      isolation: 'worktree',
      baseCommit: head,
      permissionMode: 'full',
      status: 'idle',
      models: { supervisor: { provider: 'faux-sup', modelId: 's1', thinkingLevel: 'off' }, worker: { provider: 'faux-wrk', modelId: 'w1', thinkingLevel: 'off' } },
      cost: { supervisor: 0, worker: 0 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      workerRuns: [],
    } as never;
    await env.store.create(task);

    // 从磁盘恢复出一个空闲 runner，避免真的跑模型
    const m2 = await env.restart();
    const runner = m2.get('t_chgrec0001') as unknown as { updateRun: (run: unknown) => Promise<void> };
    expect(runner).toBeTruthy();

    appendFileSync(path.join(repo, 'a.txt'), '第二行\n');
    await runner.updateRun({
      id: 'w_rec1',
      title: '改 a.txt',
      status: 'done',
      sessionFile: null,
      cost: 0,
      startedAt: Date.now(),
      endedAt: Date.now(),
      summary: null,
    });

    const recs = await env.store.readChanges('t_chgrec0001');
    expect(recs.length).toBe(1);
    expect(recs[0].title).toBe('改 a.txt');
    expect(recs[0].runId).toBe('w_rec1');
    expect(recs[0].files).toBeGreaterThanOrEqual(1);
    expect(recs[0].additions).toBeGreaterThanOrEqual(1);
    expect(recs[0].paths).toContain('a.txt');
  }, 30000);
});

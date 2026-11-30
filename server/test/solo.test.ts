import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

/**
 * 单干模式：一个模型一口气做完，不派工。
 *
 * 用户的要求：可以给班头手脚，但大活仍要走带队。这里证明单干链路是真的通的——
 * 班头能自己改文件、自己验收收工，而且不产生任何工单。
 */

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
const reviewCall = () =>
  fauxToolCall('review_delivery', {
    demand: '在项目根目录创建 solo.txt 并写入 hello',
    items: [{ name: 'solo.txt', where: '项目根目录下，文件名和路径与要求一致，内容正是 hello', ok: true }],
    placement: '文件落在项目根目录，没有写到子目录，也没有多建文件',
    rationale: '需求就是新建这个文件，做法符合项目已有布局，检查也跑过了，没有多余改动',
    verdict: 'pass',
  });

describe('单干模式（solo）', () => {
  let env: Env;
  let dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-solo-'));
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  it('班头自己写文件、自己审查收工；全程没有派工', async () => {
    const project = newProject();
    const sup = await registerFaux(env, 'faux-sup', 's1');
    sup.setResponses([
      // 1) 自己动手写文件（不需要 dispatch_worker）
      fauxAssistantMessage([fauxToolCall('write', { path: 'solo.txt', content: 'hello\n' })], { stopReason: 'toolUse' }),
      // 2) 自己跑检查
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      // 3) 交付审查
      fauxAssistantMessage([reviewCall()], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已经写好 solo.txt'),
    ]);
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');

    const r = await env.manager.create({
      prompt: '在项目根目录建一个 solo.txt',
      projectPath: project,
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
      permissionMode: 'full',
      mode: 'solo',
    });
    await r.whenIdle();

    // 文件确实是「班头自己」写进 worktree 的
    const target = path.join(r.task.workDir, 'solo.txt');
    await waitFor(() => existsSync(target), 10_000, 'solo.txt 没被写出来');
    expect(readFileSync(target, 'utf8').trim()).toBe('hello');

    // 全程没派过工：worker 一次都没被调用
    expect(r.task.workerRuns).toHaveLength(0);

    // 但交付审查照样做了（改过文件就必须留审查，单干也不例外）
    const stored = await env.store.readEvents(r.task.id);
    const reviews = stored
      .map((e) => e.event)
      .filter((e) => e.t === 'review')
      .map((e) => (e as { verdict?: string }).verdict);
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews).not.toContain('skipped');
    expect(r.task.mode).toBe('solo');
    void wrk;
  }, 60_000);
});

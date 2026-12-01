import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isGraphicsWork, isUiWork, isVisualPath, isVisualRound } from '../src/engine/visual.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { sleep } from './helpers.js';

/**
 * 总工审查时发现的几处行为问题（docs/REVIEW-and-todo.md 第 3 节之外，修的时候读代码又找到的）：
 * - 单干模式拿着 edit/write，系统提示却还是带队那份（「你不直接修改文件」），单干提示词和带人守则都没接上；
 * - 中途切干活模式要等重启才生效；
 * - 点「继续」没有登记成正在运行：点不了中止、可以并行再跑一轮、HTTP 请求挂到整轮跑完；
 * - 关应用时对所有任务调中止，空闲任务也被写上「用户中止了这一轮」并刷新修改时间，任务列表顺序被打乱。
 */

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
/**
 * faux 模型这一次实际生效的系统提示。pi 把系统提示分段放在 system 消息里，
 * 后面的 system 消息按段名覆盖前面的（null 表示删掉），所以要按顺序合并，不能把历史上所有 system 消息拼在一起看。
 */
const systemOf = (ctx: { messages: unknown[] }) => {
  const merged: Record<string, string> = {};
  for (const m of ctx.messages as Array<{ role?: string; sections?: Record<string, string | null> }>) {
    if (m.role !== 'system') continue;
    for (const [k, v] of Object.entries(m.sections ?? {})) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
  }
  return Object.values(merged).join('\n');
};

describe('干活模式和系统提示', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-fix-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('单干用单干提示词，带队用带人守则；任务中途切模式，下一轮就换', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const seen: string[] = [];
    const capture = (ctx: { messages: unknown[] }) => {
      seen.push(systemOf(ctx));
      return fauxAssistantMessage('好的');
    };
    sup.setResponses([capture]);
    const r = await env.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), mode: 'solo' });
    await r.whenIdle();
    expect(seen[0]).toContain('单干模式');
    expect(seen[0]).not.toContain('你不直接修改文件');
    expect(seen[0]).not.toContain('带人守则');

    await r.update({ mode: 'crew' });
    sup.setResponses([capture]);
    await r.send('再来一次');
    await r.whenIdle();
    expect(seen[1]).toContain('带人守则');
    expect(seen[1]).toContain('你不直接修改文件');
    expect(seen[1]).not.toContain('单干模式');
  });

  it('点「继续」：登记为正在运行，能中止，不能并行再开一轮', async () => {
    const sup = await registerFaux(env, 'faux-slow', 's1', { tokensPerSecond: 3 });
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage('好')]);
    const r = await env.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-slow', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    sup.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30))]);
    await r.resume(); // 立即返回，不等整轮跑完
    expect(r.isBusy()).toBe(true);
    await expect(r.resume()).rejects.toThrow(/还在跑/);
    // 等它真的开始往外吐字，再按中止（证明中止停得住一个进行中的「继续」）
    await waitFor(async () => (await env.store.readEvents(r.task.id)).some((e) => e.event.t === 'assistant_delta'), 15_000, '继续这一轮没开始输出');
    const t0 = Date.now();
    await r.abort();
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.task.status).toBe('aborted');
    expect(r.isBusy()).toBe(false);
  }, 30_000);

  it('对空闲任务调中止（关应用时会这样）：不写「被中止」，不改修改时间', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage('好')]);
    const r = await env.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const before = { updatedAt: r.task.updatedAt, progress: JSON.stringify(r.task.progress ?? null) };
    await sleep(20);
    await r.abort();
    const disk = (await env.store.get(r.task.id))!;
    expect(disk.updatedAt).toBe(before.updatedAt);
    expect(JSON.stringify(disk.progress ?? null)).toBe(before.progress);
    expect(disk.status).toBe('idle');
  });
});

describe('界面 / 图形类判断（纯函数）', () => {
  it('按扩展名判断界面类文件', () => {
    for (const p of ['index.html', 'a/b.css', 'x.SCSS', 'logo.svg', 'App.vue', 'C.tsx', 'p.jsx', 'web/src/']) {
      expect(isVisualPath(p), p).toBe(p !== 'web/src/');
    }
    for (const p of ['server/a.ts', 'calc.js', 'README.md', 'package.json', 'main.py']) expect(isVisualPath(p), p).toBe(false);
  });

  it('这一轮改过界面文件，或用过浏览器 / inspect_page，才算界面类', () => {
    expect(isVisualRound(['calc.js'], false)).toBe(false);
    expect(isVisualRound(['calc.js', 'index.html'], false)).toBe(true);
    expect(isVisualRound([], true)).toBe(true);
  });

  it('工单：看文件和说明', () => {
    expect(isUiWork({ title: '修接口', instructions: '改 offset 校验', files: ['server/api.ts'] })).toBe(false);
    expect(isUiWork({ title: '改样式', instructions: '按钮对齐', files: ['web/x.ts'] })).toBe(true);
    expect(isGraphicsWork({ title: '画图', instructions: '用 svg 画一只猫', files: ['cat.html'] })).toBe(true);
    expect(isGraphicsWork({ title: '改表单', instructions: '输入框加校验', files: ['Form.tsx'] })).toBe(false);
  });
});

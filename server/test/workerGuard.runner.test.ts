import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef, WorkerRun } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';
import type { Env } from './engineEnv.js';

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

/**
 * 用户提的问题：工人陷入死循环/卡死时，主模型要能及时收拾。
 * 这里跑真链路：工人反复做同一个操作 → 看门狗判死循环 → 中断工单 → 主模型收到可执行的提示。
 */
describe('工人卡死/死循环时自动中断', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-guard-'));
    writeFileSync(path.join(d, 'a.txt'), 'hello\n');
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    // 测试里把看门狗巡检压到毫秒级
    process.env.CODINGBOT_GUARD_TICK_MS = '100';
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });

  afterEach(async () => {
    delete process.env.CODINGBOT_GUARD_TICK_MS;
    delete process.env.CODINGBOT_TEST_KEEP_RECENT_TOKENS;
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('同一个 read 反复做 → 中断工单，并告诉主模型该怎么办', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    let sawGuardMessage = '';

    // 工人：连续 6 次 read 同一个文件（模拟死循环），它自己永远停不下来
    wrk.setResponses(
      Array.from({ length: 6 }, () =>
        fauxAssistantMessage([fauxToolCall('read', { path: 'a.txt' })], { stopReason: 'toolUse' }),
      ),
    );
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '读文件',
            instructions: '读一遍项目根目录下的 a.txt，把里面的内容原样汇报给我。',
            files: ['a.txt'],
            acceptance: '汇报里出现 hello（用 cat a.txt 能对得上）',
            plan: ['打开项目根目录的 a.txt', '读完把内容原样写进汇报'],
            evidence: '项目根目录有 a.txt（已用 ls 确认），里面有一行 hello，工人只需读出来。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        // 主模型第二轮：把看到的工单结果记下来，确认自己拿到了中断原因
        const text = JSON.stringify(ctx.messages);
        const hit = text.match(/系统已经中断这个工单/);
        if (hit) sawGuardMessage = hit[0];
        return fauxAssistantMessage('收到中断原因，换小一点的工单重派。');
      },
    ]);

    const r = await env.manager.create({
      prompt: '读一下 a.txt',
      projectPath: newProject(),
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
    });
    await r.whenIdle();

    const run = r.task.workerRuns[0] as WorkerRun;
    expect(run.status).toBe('aborted');
    expect(run.summary ?? '').toMatch(/死循环|重复/);
    expect(sawGuardMessage).toContain('系统已经中断这个工单');
  }, 120000);
});

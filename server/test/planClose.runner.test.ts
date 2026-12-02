import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef, PlanItem } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';
import type { Env } from './engineEnv.js';

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

describe('任务结束时清单要合上（用户报：做完了还显示 1/4 且有一项转盘）', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-planclose-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('主模型忘了再调 update_plan，结束时不留「进行中」；但没做的待办项如实保留、不假装完成', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([fauxAssistantMessage('## 汇报\n- 状态：完成，已创建 file.txt')]);
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '查看现有文件，避免重名', status: 'in_progress' },
              { text: '派工创建新 HTML', status: 'pending' },
              { text: 'run_check 与 inspect_page 审查', status: 'pending' },
              { text: '总结', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '创建 file.txt',
            instructions: '创建 file.txt',
            files: ['file.txt'],
            acceptance: '文件存在',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      // 关键：不再调 update_plan，直接给最终答复
      fauxAssistantMessage('做完了，汇报如上。'),
    ]);

    const runner = await env.manager.create({
      prompt: '创建 file.txt',
      projectPath: newProject(),
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
    });
    await runner.whenIdle();

    const evs = await env.store.readEvents(runner.task.id);
    const plans = evs.filter((e) => e.event.t === 'plan').map((e) => (e.event as { items: PlanItem[] }).items);
    const last = plans[plans.length - 1];
    // 不留「进行中」转圈
    expect(last.some((i) => i.status === 'in_progress')).toBe(false);
    // 第一项（原进行中）归位为完成；其余没做的待办项如实保留，绝不全部打勾
    expect(last[0].status).toBe('done');
    expect(last.slice(1).every((i) => i.status === 'pending')).toBe(true);
    expect(last.every((i) => i.status === 'done')).toBe(false);
  });
});

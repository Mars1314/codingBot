import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeResumeBrief } from '../src/engine/taskRunner.js';
import type { ModelRef, TaskProgress, UiEvent } from '../src/types.js';
import { readProjectNotes, notesPath } from '../src/storage/projectNotes.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

/**
 * 真续跑。
 *
 * 用户的原话：「如果中断了，点继续的话，主模型就不知道上次是到哪一步了……
 * 他们执行的数据和进度应该需要实时存档才对，后面继续的话，还可以真正的继续，
 * 而不是主模型又重来一次。」
 *
 * 这里验证三件事：
 * 1) 中断时，进度快照真的落了盘（哪张工单、最后一步工具、中断原因）；
 * 2) 点「继续」发出去的是接力简报，时间线上只显示一行短提示；
 * 3) 收工自动写项目笔记，下一个会话能看到。
 */

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
const dispatchCall = () =>
  fauxToolCall('dispatch_worker', {
    title: '改 a.txt',
    instructions: '把项目根目录 a.txt 的第一行改成 hello，其它行保持不动，改完汇报。',
    files: ['a.txt'],
    acceptance: 'a.txt 第一行是 hello（head -1 a.txt 核对）',
    plan: ['打开 a.txt 看清现在几行', '把第一行改成 hello 并保存'],
    evidence: '项目根目录有 a.txt（已用 ls 确认），第一行现在是 old，需要改成 hello。',
  });

const baseProgress: TaskProgress = {
  orderTitle: null,
  runId: null,
  lastTool: null,
  lastToolSummary: null,
  lastToolAt: null,
  interruptedAt: null,
  interruptedReason: null,
  openSteps: [],
  updatedAt: 0,
};

describe('接力简报：把「上次做到哪」讲清楚', () => {
  it('工单、最后一步工具和它的返回、中断原因、没做完的步骤，一个都不少', () => {
    const brief = composeResumeBrief({
      title: '给设置页加保存按钮',
      progress: {
        ...baseProgress,
        orderTitle: '改 SettingsDialog',
        lastTool: 'edit web/src/components/SettingsDialog.tsx',
        lastToolSummary: '已改 12 行，注意底部按钮的 className 没动',
        interruptedReason: '用户中止了这一轮',
      },
      openSteps: ['补窄屏样式', '跑一遍 typecheck'],
    });
    expect(brief).toContain('接力');
    expect(brief).toContain('工单「改 SettingsDialog」');
    expect(brief).toContain('edit web/src/components/SettingsDialog.tsx');
    expect(brief).toContain('已改 12 行');
    expect(brief).toContain('用户中止了这一轮');
    expect(brief).toContain('补窄屏样式');
    expect(brief).toContain('不许重做');
  });

  it('还没开工单时不会瞎编，字段空着就不写', () => {
    const brief = composeResumeBrief({ title: '一个小活', progress: baseProgress, openSteps: [] });
    expect(brief).toContain('还没开工单');
    expect(brief).not.toContain('最后一步动作');
    expect(brief).not.toContain('中断原因');
  });
});

describe('中断后点继续：进度真的落在盘上，模型接着干', () => {
  let env: Env;
  let project: string;

  beforeEach(async () => {
    env = await makeEnv();
    project = mkdtempSync(path.join(os.tmpdir(), 'cb-resume-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(project, { recursive: true, force: true });
  });

  it('中断时写进度快照；继续时发接力简报；收工写项目笔记', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    // 工人一上来就要写文件：配合「每次询问」的权限模式，任务会停在等批准——
    // 这是一个稳定、可复现的「中断点」（不用靠慢速流碰运气）。
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'a.txt', content: 'hello\nold\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('改好了'),
    ]);
    sup.setResponses([fauxAssistantMessage([dispatchCall()], { stopReason: 'toolUse' })]);

    const r = await env.manager.create({
      prompt: '把 a.txt 第一行改成 hello',
      projectPath: project,
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
      permissionMode: 'ask',
    });

    // 等工单跑起来、卡在等批准，然后按停
    await waitFor(() => r.task.workerRuns.length === 1, 15_000, '工单没起来');
    await waitFor(() => r.task.status === 'waiting', 20_000, '没停在等批准');
    await r.abort();
    await r.whenIdle();

    // 1) 进度快照落盘了：哪张工单、最后一步、为什么断的
    const p = r.task.progress;
    expect(p, '中断后应该留下进度快照').toBeTruthy();
    expect(p!.interruptedAt).toBeTruthy();
    expect(p!.interruptedReason).toContain('中止');
    expect(p!.orderTitle).toBe('改 a.txt');

    // 2) 点继续：时间线上是一行短提示，不是把整段简报糊给用户
    sup.setResponses([fauxAssistantMessage('收到，我先核对现状再接着改')]);
    await r.resume();
    await r.whenIdle();
    const stored = await env.store.readEvents(r.task.id);
    const users = stored.map((e) => e.event).filter((e): e is Extract<UiEvent, { t: 'user' }> => e.t === 'user');
    const last = users[users.length - 1];
    expect(last.text).toContain('继续（接着做：改 a.txt）');

    // 3) 收工自动写项目笔记：下一个会话打开项目就知道干过什么
    const notes = await readProjectNotes(project);
    expect(notes).toContain('## 会话纪要');
    expect(notes).toContain('把 a.txt 第一行改成 hello');
    expect(readFileSync(notesPath(project), 'utf8').length).toBeGreaterThan(100);
  }, 90_000);
});

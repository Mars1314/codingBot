import { describe, expect, it } from 'vitest';
import { REPORT_NUDGE, ServiceBreaker, breakerText, hasStructuredReport, makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import type { PiSession } from '../src/engine/pi.js';
import type { UiEvent, WorkerRun } from '../src/types.js';

/**
 * 来自本机真实任务记录的两个问题：
 * 1. 工人模型的中转站 25 分钟里连撞 16 次「503 No available channel」，班头一张张原样重派；
 * 2. 23% 的工单交差时没按「## 汇报」格式写，班头验收缺依据。
 */

const order = {
  title: '写 hello',
  instructions: '在项目根目录创建 hello.txt，写入一行 hello（纯文本，不要多余内容）。',
  files: ['hello.txt'],
  acceptance: 'cat hello.txt 输出 hello，且文件里没有别的行',
  plan: ['在项目根目录创建 hello.txt', '写入一行 hello 并保存'],
  evidence: '已用 ls 确认项目根目录当前没有 hello.txt；用户要求新增一个只含 hello 的文本文件。',
};

const STRUCTURED = '## 汇报\n- 状态：完成\n- 改动文件：hello.txt\n- 质量自检：cat 通过\n- 可审查地址：无\n- 做过的验证：cat hello.txt → hello\n- 做出的假设：无\n- 未解决的问题：无';

type Listener = (e: unknown) => void;

/** 假的工人会话：每次 prompt 按脚本发事件、给出最后一句话 */
function fakeWorker(script: Array<{ tools?: number; text: string; fail?: string }>) {
  let listener: Listener | null = null;
  const prompts: string[] = [];
  let last = '';
  let lastError: string | null = null;
  const session = {
    sessionFile: 'fake.jsonl',
    isStreaming: false,
    get messages() {
      return [{ role: 'assistant', stopReason: lastError ? 'error' : 'stop', ...(lastError ? { errorMessage: lastError } : {}) }];
    },
    subscribe: (fn: Listener) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
    prompt: async (text: string) => {
      prompts.push(text);
      const step = script[Math.min(prompts.length - 1, script.length - 1)];
      for (let i = 0; i < (step.tools ?? 0); i++) {
        listener?.({ type: 'tool_execution_start', toolCallId: `c${i}`, toolName: 'write', args: { path: 'hello.txt' } });
        listener?.({ type: 'tool_execution_end', toolCallId: `c${i}`, toolName: 'write', result: { content: [] }, isError: false });
      }
      lastError = step.fail ?? null;
      last = step.text;
    },
    getLastAssistantText: () => last,
    abort: async () => undefined,
    dispose: () => undefined,
  } as unknown as PiSession;
  return { session, prompts };
}

const exec = (tool: ReturnType<typeof makeDispatchWorker>) => tool.execute('id', order as never, undefined, undefined, undefined as never);
const textOf = (r: Awaited<ReturnType<typeof exec>>) => (r.content[0] as { text: string }).text;

describe('工人没按格式交汇报：补问一次', () => {
  it('动过手但汇报没格式：在同一个会话里补问一次，用补出来的结构化汇报', async () => {
    const w = fakeWorker([{ tools: 2, text: '写好了' }, { text: STRUCTURED }]);
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({ createWorkerSession: async () => w.session, onRunUpdate: (r) => runs.push(r), onEvent: () => undefined, addWorkerCost: () => undefined });
    const r = await exec(tool);
    expect(r.isError).toBeFalsy();
    expect(w.prompts).toHaveLength(2);
    expect(w.prompts[1]).toBe(REPORT_NUDGE);
    expect(runs.at(-1)?.summary).toContain('## 汇报');
    expect(textOf(r)).toContain('- 状态：完成');
  });

  it('一个工具都没调过（纯文字回答）：不补问', async () => {
    const w = fakeWorker([{ text: '完成' }]);
    const tool = makeDispatchWorker({ createWorkerSession: async () => w.session, onRunUpdate: () => undefined, onEvent: () => undefined, addWorkerCost: () => undefined });
    await exec(tool);
    expect(w.prompts).toHaveLength(1);
  });

  it('已经按格式写了：不补问', async () => {
    const w = fakeWorker([{ tools: 1, text: STRUCTURED }]);
    const tool = makeDispatchWorker({ createWorkerSession: async () => w.session, onRunUpdate: () => undefined, onEvent: () => undefined, addWorkerCost: () => undefined });
    await exec(tool);
    expect(w.prompts).toHaveLength(1);
  });

  it('补问没补出格式：保留原来那份汇报，工单照常完成', async () => {
    const w = fakeWorker([{ tools: 1, text: '改完了，hello.txt 已写好' }, { text: '嗯' }]);
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({ createWorkerSession: async () => w.session, onRunUpdate: (r) => runs.push(r), onEvent: () => undefined, addWorkerCost: () => undefined });
    const r = await exec(tool);
    expect(r.isError).toBeFalsy();
    expect(runs.at(-1)?.summary).toBe('改完了，hello.txt 已写好');
  });

  it('认得结构化汇报（加粗、全角冒号都算）', () => {
    expect(hasStructuredReport(STRUCTURED)).toBe(true);
    expect(hasStructuredReport('## 汇报\n- **状态**：完成')).toBe(true);
    expect(hasStructuredReport('写好了')).toBe(false);
    expect(hasStructuredReport('## 汇报\n改好了')).toBe(false);
  });
});

describe('工人模型连续出错：停止派工', () => {
  it('连续 3 张工单都因为模型服务出错：第 4 张不再开工人，告诉班头停手，并提示用户一次', async () => {
    const breaker = new ServiceBreaker(3);
    let sessions = 0;
    const events: UiEvent[] = [];
    const tool = makeDispatchWorker({
      createWorkerSession: async () => {
        sessions += 1;
        throw new Error('503 {"error":{"message":"No available channel for model deepseek-v4.1-flash-di under group default"}}');
      },
      onRunUpdate: () => undefined,
      onEvent: (e) => events.push(e),
      addWorkerCost: () => undefined,
      breaker,
    });
    for (let i = 0; i < 3; i++) expect((await exec(tool)).isError).toBe(true);
    expect(sessions).toBe(3);
    const fourth = await exec(tool);
    expect(fourth.isError).toBe(true);
    expect(sessions).toBe(3);
    expect(textOf(fourth)).toContain('不要再派工');
    expect(textOf(fourth)).toContain('No available channel');
    await exec(tool);
    // 用户只看到一次提示，不刷屏
    expect(events.filter((e) => e.t === 'diagnosis')).toHaveLength(1);
    // 新的一轮重置后重新开工
    breaker.reset();
    await exec(tool);
    expect(sessions).toBe(4);
  });

  it('中间有一张跑成功就清零；工单写得不好、用户中止不算模型服务出错', async () => {
    const b = new ServiceBreaker(3);
    b.fail('503');
    b.fail('503');
    b.ok();
    b.fail('503');
    b.fail('503');
    expect(b.tripped()).toBeNull();
    b.fail('503 again');
    expect(b.tripped()).toBe('503 again');
    expect(breakerText('503 again', 3)).toContain('连续 3 张工单');
  });

  it('工单不合格被打回不计入熔断', async () => {
    const breaker = new ServiceBreaker(1);
    const tool = makeDispatchWorker({ createWorkerSession: async () => fakeWorker([{ text: STRUCTURED }]).session, onRunUpdate: () => undefined, onEvent: () => undefined, addWorkerCost: () => undefined, breaker });
    const bad = await tool.execute('id', { title: 'x', instructions: '改', files: [], acceptance: '没问题', plan: [], evidence: '' } as never, undefined, undefined, undefined as never);
    expect(bad.isError).toBe(true);
    expect(breaker.tripped()).toBeNull();
  });
});

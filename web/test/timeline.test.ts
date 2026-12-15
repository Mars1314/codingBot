import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../src/timeline';
import type { StoredEvent, UiEvent, WorkerRun } from '../src/types';

let seq = 0;
const ev = (event: UiEvent): StoredEvent => ({ taskId: 't_x', seq: ++seq, ts: 0, event });
const run = (over: Partial<WorkerRun> = {}): WorkerRun => ({ id: 'r1', title: '写 hello', status: 'running', sessionFile: null, cost: 0, startedAt: 1, endedAt: null, summary: null, ...over });

describe('buildTimeline', () => {
  it('主模型的流式文字合并成一条，结束时以最终文本为准；空文本的消息不显示', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'user', text: '你好' }),
      ev({ t: 'assistant_delta', scope: 'supervisor', delta: '正在' }),
      ev({ t: 'assistant_delta', scope: 'supervisor', delta: '思考' }),
      ev({ t: 'assistant_end', scope: 'supervisor', text: '正在思考完毕' }),
      ev({ t: 'assistant_end', scope: 'supervisor', text: '' }), // 只有工具调用的消息
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'sup']);
    expect(items[1]).toMatchObject({ kind: 'sup', text: '正在思考完毕', done: true });
  });

  it('未结束的流式文字标记为未完成', () => {
    seq = 0;
    const { items } = buildTimeline([ev({ t: 'assistant_delta', scope: 'supervisor', delta: 'abc' })]);
    expect(items[0]).toMatchObject({ kind: 'sup', text: 'abc', done: false });
  });

  it('派工：生成一张工单卡片，打工的输出、工具调用、汇报都归到这张卡片里，不污染主时间线', () => {
    seq = 0;
    const { items, runs } = buildTimeline([
      ev({ t: 'user', text: '做' }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'dispatch_worker', args: {} }),
      ev({ t: 'worker_run', run: run() }),
      ev({ t: 'tool_start', scope: 'worker', runId: 'r1', name: 'write', args: { path: 'a.txt' } }),
      ev({ t: 'tool_end', scope: 'worker', runId: 'r1', name: 'write', isError: false }),
      ev({ t: 'assistant_delta', scope: 'worker', runId: 'r1', delta: '汇报中' }),
      ev({ t: 'assistant_end', scope: 'worker', runId: 'r1', text: '## 汇报\n完成' }),
      ev({ t: 'worker_run', run: run({ status: 'done', endedAt: 9, cost: 0.003 }) }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'dispatch_worker', isError: false }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'run']); // 没有 dispatch_worker 的工具行，也没有重复的卡片
    const d = runs.r1;
    expect(d.run.status).toBe('done');
    expect(d.run.cost).toBe(0.003);
    // startedAt 是 W3 新增的耗时依据，这里只关心工具的身份与状态
    expect(d.tools).toMatchObject([{ name: 'write', args: { path: 'a.txt' }, done: true, isError: false }]);
    expect(d.reports).toEqual(['## 汇报\n完成']);
    expect(d.streaming).toBe('');
  });

  it('主模型连着调的工具合成一组，每项各自标记完成；失败的标记 isError', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'tool_start', scope: 'supervisor', name: 'read', args: { path: 'a.ts' } }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'grep', args: { pattern: 'x' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'grep', isError: true }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'read', isError: false }),
    ]);
    expect(items).toMatchObject([
      {
        kind: 'tools',
        tools: [
          { name: 'read', args: { path: 'a.ts' }, done: true, isError: false },
          { name: 'grep', args: { pattern: 'x' }, done: true, isError: true },
        ],
      },
    ]);
  });

  it('连着读 3 个文件只占一组，组里 3 项都标记完成', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'tool_start', scope: 'supervisor', name: 'read', args: { path: 'a.ts' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'read', isError: false }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'read', args: { path: 'b.ts' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'read', isError: false }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'read', args: { path: 'c.ts' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'read', isError: false }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'tools',
      tools: [
        { name: 'read', args: { path: 'a.ts' }, done: true },
        { name: 'read', args: { path: 'b.ts' }, done: true },
        { name: 'read', args: { path: 'c.ts' }, done: true },
      ],
    });
  });

  it('同名工具按调用编号归位，班头和不同工单可以同时复用同一编号', () => {
    const sup = { scope: 'supervisor', name: 'read' } as const;
    const w1 = { scope: 'worker', runId: 'r1', name: 'read' } as const;
    const w2 = { ...w1, runId: 'r2' };
    const { items, runs } = buildTimeline([
      ev({ t: 'tool_start', ...sup, toolCallId: '1', args: 'a' }),
      ev({ t: 'tool_start', ...sup, toolCallId: '2', args: 'b' }),
      ev({ t: 'tool_start', ...w1, toolCallId: '1', args: 'c' }),
      ev({ t: 'tool_start', ...w1, toolCallId: '2', args: 'd' }),
      ev({ t: 'tool_start', ...w2, toolCallId: '1', args: 'e' }),
      ev({ t: 'tool_end', ...sup, toolCallId: '1', isError: true }),
      ev({ t: 'tool_end', ...w1, toolCallId: '1', isError: false, preview: 'c 的内容', durationMs: 12 }),
      ev({ t: 'tool_end', ...w1, toolCallId: '1', isError: true, preview: '重复结果' }),
      ev({ t: 'tool_end', ...w2, toolCallId: '1', isError: true, preview: '文件不存在' }),
    ]);
    expect(items).toMatchObject([{ kind: 'tools', tools: [
      { args: 'a', done: true, isError: true },
      { args: 'b', done: false },
    ] }]);
    expect(runs.r1.tools).toMatchObject([
      { args: 'c', done: true, isError: false, preview: 'c 的内容', durationMs: 12 },
      { args: 'd', done: false },
    ]);
    expect(runs.r2.tools).toMatchObject([{ args: 'e', done: true, isError: true, preview: '文件不存在' }]);
  });

  it('不带调用编号的历史工具事件仍按同名倒序归位，不误配新记录', () => {
    const tool = { scope: 'worker', runId: 'r1', name: 'read' } as const;
    const { runs } = buildTimeline([
      ev({ t: 'tool_start', ...tool, args: 'a' }),
      ev({ t: 'tool_start', ...tool, args: 'b' }),
      ev({ t: 'tool_start', ...tool, toolCallId: 'fresh', args: 'c' }),
      ev({ t: 'tool_end', ...tool, isError: false, preview: 'b' }),
      ev({ t: 'tool_end', ...tool, isError: true, preview: 'a' }),
    ]);
    expect(runs.r1.tools).toMatchObject([
      { args: 'a', done: true, isError: true, preview: 'a' },
      { args: 'b', done: true, isError: false, preview: 'b' },
      { args: 'c', done: false },
    ]);
  });

  it('中间夹了班头的一句话就分成两组', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'tool_start', scope: 'supervisor', name: 'read', args: { path: 'a.ts' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'read', isError: false }),
      ev({ t: 'assistant_end', scope: 'supervisor', text: '再看看搜索' }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'grep', args: { pattern: 'x' } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'grep', isError: false }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['tools', 'sup', 'tools']);
    expect(items[0]).toMatchObject({ kind: 'tools', tools: [{ name: 'read' }] });
    expect(items[2]).toMatchObject({ kind: 'tools', tools: [{ name: 'grep', done: true }] });
  });

  it('update_plan 不占时间线（清单在别处显示），对应的 tool_end 也不会出错', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'user', text: '做' }),
      ev({ t: 'tool_start', scope: 'supervisor', name: 'update_plan', args: { items: [] } }),
      ev({ t: 'tool_end', scope: 'supervisor', name: 'update_plan', isError: false }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user']);
  });

  it('检查结果和错误各自一条；状态和费用事件不进时间线', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'status', status: 'running' }),
      ev({ t: 'cost', cost: { supervisor: 1, worker: 2 } }),
      ev({ t: 'check', exitCode: 1, timedOut: false, durationMs: 1200, output: 'FAIL' }),
      ev({ t: 'error', message: '模型调用失败' }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['check', 'error']);
    expect(items[0]).toMatchObject({ exitCode: 1, output: 'FAIL' });
  });

  it('只有打工的事件而没有 worker_run 时也不会崩（兜底卡片），之后补上 worker_run 能更新且不重复', () => {
    seq = 0;
    const first = buildTimeline([ev({ t: 'assistant_delta', scope: 'worker', runId: 'rX', delta: 'hi' })]);
    expect(first.runs.rX.streaming).toBe('hi');
    const both = buildTimeline([
      ev({ t: 'assistant_delta', scope: 'worker', runId: 'r1', delta: 'hi' }),
      ev({ t: 'worker_run', run: run() }),
      ev({ t: 'worker_run', run: run({ status: 'done' }) }),
    ]);
    expect(both.items.filter((i) => i.kind === 'run')).toHaveLength(1);
    expect(both.runs.r1.run.status).toBe('done');
  });

  it('多任务改同一文件的协调记录：相邻重复的只留一条，换了 kind / 文件就单独一条', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'file_coord', kind: 'wait', file: 'src/a.ts', otherTaskId: 't_b', otherTitle: '改登录页', text: '排队第 1 位：改登录页正在改 src/a.ts' }),
      ev({ t: 'file_coord', kind: 'wait', file: 'src/a.ts', otherTaskId: 't_b', otherTitle: '改登录页', text: '排队第 1 位：改登录页正在改 src/a.ts' }),
      ev({ t: 'file_coord', kind: 'acquired', file: 'src/a.ts', otherTaskId: 't_b', otherTitle: '改登录页', text: '轮到你了：改 src/a.ts' }),
      ev({ t: 'file_coord', kind: 'acquired', file: 'src/b.ts', otherTaskId: 't_b', otherTitle: '改登录页', text: '轮到你了：改 src/b.ts' }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['coord', 'coord', 'coord']);
    expect(items).toMatchObject([
      { kind: 'coord', coordKind: 'wait', file: 'src/a.ts', otherTitle: '改登录页', text: '排队第 1 位：改登录页正在改 src/a.ts' },
      { kind: 'coord', coordKind: 'acquired', file: 'src/a.ts' },
      { kind: 'coord', coordKind: 'acquired', file: 'src/b.ts' },
    ]);
  });

  it('同样的输入重复构建得到同样的结果（纯函数）', () => {
    seq = 0;
    const events = [ev({ t: 'user', text: 'a' }), ev({ t: 'assistant_delta', scope: 'supervisor', delta: 'b' })];
    expect(buildTimeline(events)).toEqual(buildTimeline(events));
  });

  it('打工每一步之间说的话，会作为下一条工具的目的（intent）挂上去', () => {
    seq = 0;
    const { runs } = buildTimeline([
      ev({ t: 'worker_run', run: run() }),
      ev({ t: 'assistant_end', scope: 'worker', runId: 'r1', text: '先看看登录页现在怎么写的' }),
      ev({ t: 'tool_start', scope: 'worker', runId: 'r1', name: 'read', args: { path: 'src/Login.tsx' } }),
      ev({ t: 'tool_end', scope: 'worker', runId: 'r1', name: 'read', isError: false }),
      ev({ t: 'assistant_end', scope: 'worker', runId: 'r1', text: '校验放在提交后太晚，把它挪到提交前' }),
      ev({ t: 'tool_start', scope: 'worker', runId: 'r1', name: 'edit', args: { path: 'src/Login.tsx' } }),
    ]);
    const tools = runs.r1.tools;
    expect(tools.map((t) => t.name)).toEqual(['read', 'edit']);
    expect(tools[0].intent).toBe('先看看登录页现在怎么写的');
    expect(tools[1].intent).toBe('校验放在提交后太晚，把它挪到提交前');
    expect(runs.r1.reports).toEqual(['先看看登录页现在怎么写的', '校验放在提交后太晚，把它挪到提交前']);
  });

  it('一批并行派出的工单只生成一块看板，里面的工单不再单列成卡', () => {
    seq = 0;
    const { items, runs } = buildTimeline([
      ev({ t: 'worker_batch', batchId: 'b1', title: '并行改三个页面', runIds: ['r1', 'r2', 'r3'], status: 'running' }),
      ev({ t: 'worker_run', run: run({ id: 'r1', title: '改登录页', batchId: 'b1', batchIndex: 0 }) }),
      ev({ t: 'worker_run', run: run({ id: 'r2', title: '改注册页', batchId: 'b1', batchIndex: 1 }) }),
      ev({ t: 'worker_run', run: run({ id: 'r3', title: '改找回密码', batchId: 'b1', batchIndex: 2 }) }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['batch']);
    expect(items[0]).toMatchObject({
      kind: 'batch',
      batchId: 'b1',
      title: '并行改三个页面',
      runIds: ['r1', 'r2', 'r3'],
      done: false,
    });
    // 三张工单的数据都在，只是显示在看板里不再各自占一条
    expect(Object.keys(runs).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(items.filter((i) => i.kind === 'run')).toHaveLength(0);
  });

  it('批次完成事件把已有的看板标记为已完成', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'worker_batch', batchId: 'b1', title: '并行改三个页面', runIds: ['r1', 'r2'], status: 'running' }),
      ev({ t: 'worker_run', run: run({ id: 'r1', batchId: 'b1', batchIndex: 0 }) }),
      ev({ t: 'worker_run', run: run({ id: 'r2', batchId: 'b1', batchIndex: 1 }) }),
      ev({ t: 'worker_batch', batchId: 'b1', title: '并行改三个页面', runIds: ['r1', 'r2'], status: 'done' }),
    ]);
    expect(items.filter((i) => i.kind === 'batch')).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'batch', batchId: 'b1', done: true });
  });

  it('有 batchId 但没收到 worker_batch 时，退回原来的单列工单卡', () => {
    seq = 0;
    const { items } = buildTimeline([ev({ t: 'worker_run', run: run({ batchId: 'b1', batchIndex: 0 }) })]);
    expect(items.map((i) => i.kind)).toEqual(['run']);
  });
});

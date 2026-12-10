// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BatchBoard } from '../src/components/BatchBoard';
import type { RunDetail, WorkerTool } from '../src/timeline';
import type { WorkerRun } from '../src/types';

/** 并行批次看板：3 个工单并排，各自显示状态与进度 */

const run = (over: Partial<WorkerRun> = {}): WorkerRun => ({
  id: 'r1',
  title: '改登录页',
  status: 'running',
  sessionFile: null,
  cost: 0,
  startedAt: 1_000_000,
  endedAt: null,
  summary: null,
  ...over,
});

const detail = (over: Partial<RunDetail> = {}): RunDetail => ({
  run: run(),
  streaming: '',
  thinking: '',
  thinkingDone: false,
  thinkingMs: 0,
  tools: [],
  reports: [],
  approvals: [],
  lastEventAt: Date.now(),
  ...over,
});

const tool = (over: Partial<WorkerTool> = {}): WorkerTool => ({
  name: 'read',
  args: { path: 'src/a.ts' },
  done: false,
  isError: false,
  ...over,
});

describe('并行批次看板', () => {
  afterEach(() => cleanup());

  const d1 = detail({
    run: run({ id: 'r1', title: '改登录页', batchId: 'b1', batchIndex: 0, startedAt: Date.now() - 3_000 }),
    tools: [tool()],
  });
  const d2 = detail({
    run: run({ id: 'r2', title: '改注册页', batchId: 'b1', batchIndex: 1, startedAt: Date.now() - 5_000 }),
    tools: [tool({ name: 'read', args: { path: 'src/b.ts' }, done: true })],
    streaming: '正在写汇报：注册页的校验已经挪到提交前',
  });
  const d3 = detail({
    run: run({
      id: 'r3',
      title: '改找回密码',
      status: 'done',
      batchId: 'b1',
      batchIndex: 2,
      startedAt: Date.now() - 20_000,
      endedAt: Date.now() - 2_000,
    }),
    tools: [tool({ name: 'read', args: { path: 'src/c.ts' }, done: true })],
    reports: ['改好了：把校验提到提交前\n第二行细节\n第三行细节'],
  });
  const runs = { r1: d1, r2: d2, r3: d3 };

  const view = () =>
    render(<BatchBoard batchId="b1" title="并行改三个页面" runIds={['r1', 'r2', 'r3']} runs={runs} done={false} taskActive />);

  it('3 个子任务并排成 3 个面板，各自显示正在做什么', () => {
    const { container } = view();
    expect(container.querySelectorAll('[id^="run-"]')).toHaveLength(3);
    // 跑着的第一列：读文件；第二列：正在写汇报（状态行与步骤/输出里都会出现）
    expect(screen.getAllByText(/正在读 src\/a\.ts/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/正在写汇报：注册页的校验/).length).toBeGreaterThan(0);
    // 完成的那列给出汇报摘要
    expect(screen.getByText(/改好了：把校验提到提交前/)).toBeTruthy();
    // 顶部聚合：2 个在跑、1 个完成
    expect(screen.getByText('3 个子任务 · 2 执行中 · 1 完成')).toBeTruthy();
  });

  it('完成后点展开详情能看到完整的工单卡片与汇报', () => {
    view();
    fireEvent.click(screen.getByRole('button', { name: '展开详情' }));
    // 展开后是完整的 WorkerRunCard：再点它的标题展开，能看到「汇报」正文
    fireEvent.click(screen.getByRole('button', { name: /改找回密码/ }));
    expect(screen.getByText('汇报')).toBeTruthy();
    expect(screen.getByText(/第三行细节/)).toBeTruthy();
  });

  it('完成的列右侧只显示「共 N 步」，用时不会重复出现', () => {
    const { container } = view();
    const pane = container.querySelector('#run-r3') as HTMLElement;
    // 左边状态行已经写了「已完成，用时 18s」，右边不再重复一遍
    expect(pane.textContent).toContain('已完成，用时 18s');
    expect((pane.textContent ?? '').match(/18s/g)).toHaveLength(1);
    expect(within(pane).getByText('共 1 步')).toBeTruthy();
    expect(within(pane).queryByText(/第 1 步/)).toBeNull();
  });

  it('汇报摘要去掉 Markdown 井号和单独成行的「汇报」', () => {
    const finished = detail({
      run: run({ id: 'r4', title: '改找回密码', status: 'done', startedAt: Date.now() - 20_000, endedAt: Date.now() - 2_000 }),
      tools: [tool({ name: 'read', done: true })],
      reports: ['## 汇报\n- 状态：完成\n- 把校验提到提交前'],
    });
    const { container } = render(
      <BatchBoard batchId="b2" title="并行改页面" runIds={['r4']} runs={{ r4: finished }} done taskActive={false} />,
    );
    const pane = container.querySelector('#run-r4') as HTMLElement;
    expect(within(pane).queryByText(/##/)).toBeNull();
    expect(within(pane).queryByText(/^汇报$/)).toBeNull();
    // 摘要第一行就是正文，不再是 Markdown 标题
    expect(within(pane).getByText(/- 状态：完成/)).toBeTruthy();
  });
});

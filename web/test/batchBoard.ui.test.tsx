// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BatchBoard } from '../src/components/BatchBoard';
import type { RunDetail, WorkerTool } from '../src/timeline';
import type { WorkerRun } from '../src/types';

/** 并行批次看板：按行显示进展，聚焦任一工单查看细节 */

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

  it('3 个子任务各自显示正在做什么，汇总和筛选实时更新', () => {
    const { container } = view();
    expect(container.querySelectorAll('li[id^="run-"]')).toHaveLength(3);
    expect(screen.getAllByText(/正在读 src\/a\.ts/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/正在写汇报：注册页的校验/).length).toBeGreaterThan(0);
    expect(screen.getByText(/改好了：把校验提到提交前/)).toBeTruthy();
    expect(screen.getByText('1 / 3 完成')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '执行中 2' }));
    expect(screen.queryByText('改找回密码')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '完成 1' }));
    expect(screen.getByText('改找回密码')).toBeTruthy();
    expect(screen.queryByText('改登录页')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全部 3' }));
    expect(container.querySelectorAll('li[id^="run-"]')).toHaveLength(3);
  });

  it('完成后点展开详情能看到完整的工单卡片与汇报', () => {
    view();
    fireEvent.click(screen.getByRole('button', { name: /改找回密码/ }));
    expect(screen.getByText('汇报')).toBeTruthy();
    expect(screen.getByText(/第三行细节/)).toBeTruthy();
  });

  it('完成的行右侧只显示「共 N 步」，用时不会重复出现', () => {
    const { container } = view();
    const pane = container.querySelector('#run-r3') as HTMLElement;
    expect(within(pane).getByText('已完成')).toBeTruthy();
    expect((pane.textContent ?? '').match(/18s/g)).toHaveLength(1);
    expect(within(pane).getByText('共 1 步')).toBeTruthy();
    expect(within(pane).queryByText(/第 1 步/)).toBeNull();
  });

  it('直接查看运行中的工单，切换焦点只保留一个详情，可用键盘导航和收起', () => {
    view();
    const login = screen.getByRole('button', { name: /改登录页/ });
    const register = screen.getByRole('button', { name: /改注册页/ });
    fireEvent.click(login);
    expect(screen.getByRole('region', { name: '改登录页详情' })).toBeTruthy();
    fireEvent.keyDown(login, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(register);
    fireEvent.click(register);
    expect(screen.queryByRole('region', { name: '改登录页详情' })).toBeNull();
    expect(screen.getByText('正在输出')).toBeTruthy();
    fireEvent.keyDown(register, { key: 'Escape' });
    expect(register.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('正在输出')).toBeNull();
  });

  it('只等待所需的工单，详情中可从等待列表跳转到前置工单，并展示写入范围', () => {
    const queued = detail({
      run: run({ id: 'r4', title: '登录联调', waitingFor: 'dependency', dependsOn: [1], files: ['src/auth.ts'] }),
    });
    render(<BatchBoard batchId="b1" title="并行改页面" runIds={['r1', 'r4']} runs={{ r1: d1, r4: queued }} done={false} taskActive />);
    expect(screen.getByRole('button', { name: '执行中 1' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '等待 1' }));
    fireEvent.click(screen.getByRole('button', { name: /等待工单 #1 完成/ }));
    expect(screen.getByText('src/auth.ts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /#1 改登录页/ }));
    expect(screen.getByRole('region', { name: '改登录页详情' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /改登录页/ }));
  });

  it('工单结束时保留用户正在查看的详情，即使当前筛选了执行中', () => {
    const { rerender } = view();
    fireEvent.click(screen.getByRole('button', { name: '执行中 2' }));
    fireEvent.click(screen.getByRole('button', { name: /改登录页/ }));
    const finished = { ...d1, run: run({ status: 'done', summary: '校验已修复' }) };
    rerender(<BatchBoard batchId="b1" title="并行改三个页面" runIds={['r1', 'r2', 'r3']} runs={{ ...runs, r1: finished }} done={false} taskActive />);
    const region = screen.getByRole('region', { name: '改登录页详情' });
    expect(within(region).getByText('校验已修复')).toBeTruthy();
    expect(screen.getByRole('button', { name: '全部 3' }).getAttribute('aria-pressed')).toBe('true');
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
    // 摘要跳过泛泛的状态声明，直接展示改了什么。
    expect(within(pane).getByText('把校验提到提交前')).toBeTruthy();
  });
});

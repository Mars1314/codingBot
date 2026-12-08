// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkerRunCard } from '../src/components/WorkerRunCard';
import { phaseText, runPhase, toolSummary } from '../src/runPhase';
import type { RunDetail, WorkerTool } from '../src/timeline';
import type { WorkerRun } from '../src/types';

/** W3：打工卡片实时状态 + 工具行 + 结束折叠 */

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
  lastEventAt: 1_000_000,
  ...over,
});

const tool = (over: Partial<WorkerTool> = {}): WorkerTool => ({
  name: 'read',
  args: { path: 'src/Login.tsx' },
  done: false,
  isError: false,
  ...over,
});

describe('W3 runPhase 状态推导', () => {
  it('工具进行中 → 说人话，带已耗时', () => {
    const d = detail({ tools: [tool()] });
    const p = runPhase(d, 1_003_000);
    expect(p.kind).toBe('tool');
    expect(phaseText(p, d, 1_003_000)).toBe('正在读 src/Login.tsx（3s）');
  });

  it('连续调用工具时显示最后一个未结束的，不显示已完成的', () => {
    const d = detail({
      tools: [tool({ done: true }), tool({ name: 'edit', args: { path: 'src/a.ts' } })],
    });
    const p = runPhase(d, 1_000_500);
    expect(phaseText(p, d, 1_000_500)).toContain('正在修改 src/a.ts');
  });

  it('30 秒没有新动静 → 标黄并写已多久没动静', () => {
    const d = detail({ tools: [tool()], lastEventAt: 1_000_000 });
    const now = 1_000_000 + 45_000;
    const p = runPhase(d, now);
    expect(p.stale).toBe(true);
    expect(phaseText(p, d, now)).toContain('已 45 秒没有新动静');

    // 29 秒还不算卡
    expect(runPhase(detail({ tools: [tool()] }), 1_029_000).stale).toBe(false);
  });

  it('重试等待 → 显示原因和第几次 + 倒计时', () => {
    const d = detail({
      retry: { phase: 'wait', attempt: 2, retryAt: 1_012_000, reason: '网络连接中断' },
    });
    const p = runPhase(d, 1_002_000);
    expect(p.kind).toBe('retry');
    expect(phaseText(p, d, 1_002_000)).toBe('网络/上游中断：网络连接中断，第 2 次重试，10 秒后');
  });

  it('等审批优先于工具，且提示等待用户', () => {
    const d = detail({
      tools: [tool()],
      approvals: [{ approval: { id: 'a1' } as never, decision: null }],
    });
    expect(runPhase(d, 1_001_000).kind).toBe('approval');
  });

  it('结束后给出状态与总用时，且不再标卡', () => {
    const d = detail({ run: run({ status: 'done', endedAt: 1_060_000 }) });
    const p = runPhase(d, 1_500_000);
    expect(p.kind).toBe('finished');
    // 一分钟以上换算成人话，不再写「60s」「34723s」
    expect(phaseText(p, d, 1_500_000)).toBe('已完成，用时 1 分');
    expect(p.stale).toBe(false);
  });

  it('每一步命令上方显示「为什么」，并展示过程说明，不再只看到一串命令', () => {
    const d = detail({
      run: run({ status: 'done', endedAt: 1_060_000 }),
      tools: [
        tool({ name: 'read', args: { path: 'src/Login.tsx' }, done: true, intent: '先看看登录页现在怎么写的' }),
        tool({ name: 'bash', args: { command: 'npm test' }, done: true, intent: '改完跑测试确认没弄坏别的' }),
      ],
      reports: ['先看看登录页现在怎么写的', '改完跑测试确认没弄坏别的', '## 汇报\n完成'],
    });
    render(<WorkerRunCard d={d} />);
    fireEvent.click(screen.getByRole('button', { name: /改登录页/ }));
    expect(screen.getAllByText('为什么').length).toBe(2);
    // 已经作为某一步「为什么」显示过的说明不再在过程说明里重复
    expect(screen.getAllByText('先看看登录页现在怎么写的')).toHaveLength(1);
    expect(screen.getAllByText('改完跑测试确认没弄坏别的')).toHaveLength(1);
    expect(screen.queryByText('过程说明')).toBeNull();
  });
});

describe('W3 卡片渲染', () => {
  afterEach(() => cleanup());

  it('运行中不展开也能看到实时状态行', () => {
    render(<WorkerRunCard d={detail({ tools: [tool()] })} />);
    // 状态行在折叠态就存在（展开后还有工具行也是同样的文案，这里取靠在状态行里的那条）
    const rows = screen.getAllByText(/正在读 src\/Login\.tsx/);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((el) => el.closest('div')?.className?.includes('border-t'))).toBe(true);
  });

  it('结束后自动折叠，显示汇报首行摘要', () => {
    const d = detail({
      run: run({ status: 'done', endedAt: 1_060_000 }),
      tools: [tool({ done: true })],
      reports: ['改好了：把校验提到提交前\n第二行细节'],
    });
    render(<WorkerRunCard d={d} />);
    // 折叠态：有摘要，没有工具行
    expect(screen.getByText('改好了：把校验提到提交前')).toBeTruthy();
    expect(screen.queryByText(/正在读/)).toBeNull();

    // 点开能看到工具与汇报
    fireEvent.click(screen.getByRole('button', { name: /改登录页/ }));
    expect(screen.getByText('汇报')).toBeTruthy();
  });

  it('工具结果预览可展开，错误用红字', () => {
    const d = detail({
      tools: [tool({ done: true, isError: true, durationMs: 1234, preview: 'ENOENT: no such file' })],
    });
    render(<WorkerRunCard d={d} />);
    const preview = screen.getByText('ENOENT: no such file');
    expect(preview.className).toContain('text-err');
    expect(screen.getByText('1.2s')).toBeTruthy();
  });
});

describe('W3 工具输出折叠', () => {
  afterEach(() => cleanup());

  it('默认压成一行，点击后展开原文（保留换行）', () => {
    const t = tool({
      name: 'bash',
      args: { command: 'npm test' },
      done: true,
      isError: true,
      preview: '第一行输出\n第二行输出\n第三行输出',
      durationMs: 1200,
    });
    render(<WorkerRunCard d={detail({ run: run({ status: 'running' }), tools: [t] })} />);
    const collapsed = screen.getByTitle('点击展开全文');
    expect(collapsed.textContent).toContain('第一行输出 第二行输出 第三行输出');
    expect(collapsed.querySelector('pre')).toBeNull();
    fireEvent.click(collapsed);
    const expanded = screen.getByTitle('点击收起');
    expect(expanded.querySelector('pre')?.textContent).toContain('第二行输出');
  });
});

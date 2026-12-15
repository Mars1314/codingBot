// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkerRunCard } from '../src/components/WorkerRunCard';
import { phaseText, runPhase } from '../src/runPhase';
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

afterEach(() => cleanup());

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
    expect(phaseText(p, d, 1_002_000)).toBe('网络连接中断，第 2 次重试，10 秒后');
  });

  it('重试等待 → 带上诊断摘要；等待模型超过 30 秒提示会先诊断再重发', () => {
    const d = detail({
      retry: {
        phase: 'wait',
        attempt: 1,
        retryAt: 1_005_000,
        reason: '模型服务能连通，但请求卡住/流被中断（HTTP 200，120ms）',
        detail: '诊断：HTTP 200，120ms；上一次没有任何输出',
      },
    });
    expect(phaseText(runPhase(d, 1_002_000) as never, d, 1_002_000)).toBe(
      '模型服务能连通，但请求卡住/流被中断（HTTP 200，120ms），第 1 次重试 · 诊断：HTTP 200，120ms；上一次没有任何输出，3 秒后',
    );

    const waiting = detail({ lastEventAt: 1_000_000, tools: [tool({ done: true })] });
    const p = runPhase(waiting, 1_045_000);
    expect(p.kind).toBe('waiting');
    expect(p.text).toBe('等待模型响应 45 秒（超过 90 秒无响应会先诊断再自动重发）');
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

  it.each([
    ['dependency', '等待工单 #1、#3 完成'],
    ['capacity', '等待可用的并发名额'],
    ['files', '等待其他工单释放文件'],
  ] as const)('排队原因 %s 不会误报模型超时', (waitingFor, text) => {
    const d = detail({ run: run({ waitingFor, dependsOn: [1, 3] }) });
    expect(runPhase(d, 1_900_000)).toEqual({ kind: 'queued', stale: false, text });
  });

  it('旁边的工具完成后，正在运行的命令耗时仍从它自己的起点开始算', () => {
    const d = detail({ tools: [tool({ startedAt: 998_000 })] });
    expect(phaseText(runPhase(d, 1_003_000), d, 1_003_000)).toBe('正在读 src/Login.tsx（5s）');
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

  it('运行中不展开也能看到实时状态行', () => {
    render(<WorkerRunCard d={detail({ tools: [tool()] })} />);
    const toggle = screen.getByRole('button', { name: /改登录页/ });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('正在读 src/Login.tsx');
  });

  it('流式正文限高滚动，不把整段都铺开（一次能涨到几百行）', () => {
    const long = Array.from({ length: 40 }, (_, i) => `第 ${i} 段：我正在逐个核对构建产物里的接口地址`).join('\n');
    render(<WorkerRunCard d={detail({ streaming: long, tools: [tool({ done: true })] })} />);

    expect(screen.getByText('正在输出')).toBeTruthy();
    const box = screen.getByText('正在输出').nextElementSibling as HTMLElement;
    expect(box.className).toContain('max-h-[120px]');
    expect(box.className).toContain('overflow-y-auto');
    // 全文仍在（只是滚动看），不会被截掉
    expect(box.textContent).toBe(long);
  });

  it('运行中的总耗时只在标题行出现一次', () => {
    const startedAt = Date.now() - 23_000;
    render(<WorkerRunCard d={detail({ run: run({ startedAt }), tools: [tool({ done: true })] })} />);
    expect(screen.getAllByText('23s')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /改登录页/ }).textContent).toContain('23s');
  });

  it('跑完：头部保留总耗时，状态行不再重复', () => {
    const startedAt = Date.now() - 23_000;
    render(<WorkerRunCard d={detail({ run: run({ status: 'done', startedAt, endedAt: startedAt + 23_000 }), tools: [tool({ done: true })] })} />);
    const rows = screen.getAllByText('23s');
    expect(rows).toHaveLength(1);
    expect(screen.getByRole('button', { name: /改登录页/ }).textContent).toContain('23s');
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

  it('运行中可切换写入、命令、错误，长命令保留全文', () => {
    const command = 'npm run test -- --exclude="**/*.js" --another-very-long-flag';
    const tools = [
      tool({ name: 'edit', args: { path: 'login.ts' }, done: true }),
      tool({ name: 'bash', args: { command }, done: true, isError: true, preview: '拒绝访问' }),
      tool({ done: true, isError: true, preview: '未找到文件' }),
    ];
    render(<WorkerRunCard d={detail({ tools })} />);
    fireEvent.click(screen.getByRole('button', { name: '文件写入 1' }));
    expect(screen.getByText('修改 login.ts')).toBeTruthy();
    expect(screen.queryByText('拒绝访问')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '命令 1' }));
    expect(screen.getByText('运行 ' + command)).toBeTruthy();
    expect(screen.queryByText('未找到文件')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '错误 2' }));
    expect(screen.getByText('拒绝访问')).toBeTruthy();
    expect(screen.getByText('未找到文件')).toBeTruthy();
    expect(screen.queryByText('修改 login.ts')).toBeNull();
  });

  it('工单失败时优先显示错误，保留中途的过程说明', () => {
    render(<WorkerRunCard d={detail({
      run: run({ status: 'error', summary: '令牌无效' }),
      reports: ['已读取登录页'],
    })} />);
    const button = screen.getByRole('button', { name: /改登录页/ });
    expect(button.textContent).toContain('令牌无效');
    fireEvent.click(button);
    expect(screen.getByText('未完成原因')).toBeTruthy();
    expect(screen.getByText('已读取登录页')).toBeTruthy();
  });

  it('在工单详情里可以一跳定位该工单的待审批请求', () => {
    const d = detail({
      approvals: [{
        approval: { id: 'a1', runId: 'r1', tool: 'bash', kind: 'bash', summary: 'npm test', detail: '', createdAt: 10 },
        decision: null,
      }],
    });
    render(<><WorkerRunCard d={d} /><div id="approval-a1" tabIndex={-1}>审批区</div></>);
    fireEvent.click(screen.getByRole('button', { name: /查看审批请求 · npm test/ }));
    expect(document.activeElement).toBe(screen.getByText('审批区'));
  });
});

describe('W3 工具输出折叠', () => {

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

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../src/components/Composer';
import { isUnpriced, unpricedInfo } from '../src/components/ModelPicker';
import { CheckMissingCard, costLabel } from '../src/components/TaskView';
import { AppProvider } from '../src/store';
import { buildTimeline } from '../src/timeline';
import type { ModelInfo, ProjectInfo, Settings, StoredEvent, UiEvent } from '../src/types';

/**
 * 设计问题的网页端部分：
 * - 没配检查命令时的提示卡片：一键用建议命令，或自己填
 * - 建任务时项目里有没提交的改动：弹选择框，选了再建
 * - 单价为 0 的模型标「未定价」
 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
const SETTINGS: Settings = {
  supervisor: ref('p1', 'sup'),
  worker: ref('p1', 'wrk'),
  maxConcurrentTasks: 3,
  maxWorkerRunsPerTask: 20,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};
const model = (id: string, input: number, output: number): ModelInfo => ({
  provider: 'p1',
  providerName: '甲',
  id,
  name: id,
  reasoning: false,
  thinkingLevels: ['off'],
  cost: { input, output, cacheRead: 0, cacheWrite: 0 },
  hasAuth: true,
  input: ['text'],
});

type Call = { method: string; url: string; body?: Record<string, unknown> };
let calls: Call[] = [];
let projects: ProjectInfo[] = [];
/** 第一次建任务返回什么：默认 409（有没提交的改动），之后成功 */
let createReplies: Array<{ status: number; body: unknown }> = [];

const PROJECT = 'D:\\proj';
const project = (checkCommand: string | null): ProjectInfo => ({
  path: PROJECT,
  name: 'proj',
  exists: true,
  isGit: true,
  branch: 'main',
  taskCount: 1,
  lastActivity: 1,
  checkCommand,
});

beforeEach(() => {
  calls = [];
  projects = [project(null)];
  createReplies = [];
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const key = `${method} ${u}`;
    if (key === 'GET /api/settings') return new Response(JSON.stringify(SETTINGS), { status: 200 });
    // wrk 是选中的工人（选中的一行显示 ✓）；free 没选中、单价是 0，用来看「未定价」
    if (key === 'GET /api/models') return new Response(JSON.stringify([model('sup', 2, 10), model('wrk', 0.3, 1.2), model('free', 0, 0)]), { status: 200 });
    if (key === 'GET /api/providers' || key === 'GET /api/tasks') return new Response('[]', { status: 200 });
    if (key === 'GET /api/projects') return new Response(JSON.stringify(projects), { status: 200 });
    if (key === 'PUT /api/projects/check') {
      projects = [project((body?.command as string | null) ?? null)];
      return new Response(JSON.stringify({ path: body?.path, checkCommand: body?.command ?? null }), { status: 200 });
    }
    if (key === 'POST /api/tasks') {
      const r = createReplies.shift() ?? { status: 201, body: { id: 't_new0001', title: 'x', status: 'idle' } };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }
    if (key.startsWith('GET /api/tasks/')) return new Response(JSON.stringify({ task: { id: 't_new0001' }, events: [], pendingApprovals: [], context: null }), { status: 200 });
    return new Response(JSON.stringify({ error: `未模拟 ${key}` }), { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
    onmessage: unknown = null;
    onclose: unknown = null;
    send() {}
    close() {}
  };
});
afterEach(() => cleanup());

describe('没配检查命令的提示', () => {
  const ev = (seq: number, event: UiEvent): StoredEvent => ({ taskId: 't_1', seq, ts: seq, event });

  it('时间线里有这一项，带项目路径和建议命令', () => {
    const { items } = buildTimeline([ev(1, { t: 'check_missing', projectPath: PROJECT, suggested: 'npm test' })]);
    expect(items).toEqual([{ kind: 'check_missing', seq: 1, projectPath: PROJECT, suggested: 'npm test' }]);
  });

  it('点「用这条」：保存成这个项目的检查命令，卡片变成「已配置」', async () => {
    render(
      <AppProvider>
        <CheckMissingCard it={{ kind: 'check_missing', seq: 1, projectPath: PROJECT, suggested: 'npm test' }} />
      </AppProvider>,
    );
    fireEvent.click(await screen.findByText('用这条'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/projects/check')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ path: PROJECT, command: 'npm test' });
    expect(await screen.findByText(/这个项目的检查命令已配置/)).toBeTruthy();
  });

  it('猜不出建议命令：直接给输入框，自己填了才能保存', async () => {
    render(
      <AppProvider>
        <CheckMissingCard it={{ kind: 'check_missing', seq: 1, projectPath: PROJECT, suggested: null }} />
      </AppProvider>,
    );
    const save = await screen.findByText('保存');
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('检查命令'), { target: { value: 'pytest -q' } });
    fireEvent.click(save);
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ path: PROJECT, command: 'pytest -q' }));
  });
});

describe('建任务时有没提交的改动', () => {
  async function submitHome() {
    render(
      <AppProvider>
        <Composer mode="home" />
      </AppProvider>,
    );
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    fireEvent.change(document.querySelector('textarea')!, { target: { value: '修一下登录' } });
    fireEvent.change(screen.getByPlaceholderText(/项目目录的完整路径/), { target: { value: PROJECT } });
    fireEvent.click(document.querySelector('button[title="发送"]') as HTMLButtonElement);
  }

  it('服务端说有没提交的改动：弹选择框列出改动，不弹红字；选「直接在原目录里改」再建一次', async () => {
    createReplies = [{ status: 409, body: { error: '项目里有 2 个还没提交的改动', code: 'uncommitted', files: ['M src/a.ts', '?? wip.txt'] } }];
    await submitHome();
    const dialog = await screen.findByRole('dialog', { name: '项目里有没提交的改动' });
    expect(dialog.textContent).toContain('M src/a.ts');
    expect(dialog.textContent).toContain('?? wip.txt');
    fireEvent.click(screen.getByRole('button', { name: '直接在原目录里改' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/tasks')).toHaveLength(2));
    const second = calls.filter((c) => c.method === 'POST' && c.url === '/api/tasks')[1];
    expect(second.body).toMatchObject({ prompt: '修一下登录', projectPath: PROJECT, workspace: 'inplace' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '项目里有没提交的改动' })).toBeNull());
  });

  it('选「隔离开工」：带 workspace=isolated 再建；选「取消」：不再发请求，输入内容还在', async () => {
    createReplies = [{ status: 409, body: { error: 'x', code: 'uncommitted', files: ['M a.ts'] } }];
    await submitHome();
    fireEvent.click(await screen.findByRole('button', { name: '隔离开工（不带这些改动）' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')[1]?.body).toMatchObject({ workspace: 'isolated' }));

    cleanup();
    calls = [];
    createReplies = [{ status: 409, body: { error: 'x', code: 'uncommitted', files: ['M a.ts'] } }];
    await submitHome();
    fireEvent.click(await screen.findByRole('button', { name: '取消，我先提交' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/tasks')).toHaveLength(1);
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('修一下登录');
  });
});

describe('单价为 0 的模型标「未定价」', () => {
  it('判断规则：输入输出单价都是 0 才算；找不到模型时不乱标', () => {
    expect(unpricedInfo(model('a', 0, 0))).toBe(true);
    expect(unpricedInfo(model('a', 0, 1))).toBe(false);
    const list = [model('sup', 2, 10), model('wrk', 0, 0)];
    expect(isUnpriced(list, ref('p1', 'wrk'))).toBe(true);
    expect(isUnpriced(list, ref('p1', 'sup'))).toBe(false);
    expect(isUnpriced(list, ref('p1', 'gone'))).toBe(false);
    expect(isUnpriced(list, null)).toBe(false);
  });

  it('模型下拉里显示「未定价」而不是 $0/0', async () => {
    render(
      <AppProvider>
        <Composer mode="home" />
      </AppProvider>,
    );
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    const workerBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('工') && b.textContent?.includes('wrk'));
    expect(workerBtn).toBeTruthy();
    fireEvent.click(workerBtn!);
    await waitFor(() => expect(screen.getAllByText('未定价').length).toBeGreaterThan(0));
    expect(screen.queryByText('$0/0')).toBeNull();
    // 有单价的照常显示单价（按行找：单价和模型名在同一个按钮里）
    const supRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.startsWith('sup') && b.textContent?.includes('/10'));
    expect(supRow?.textContent).toContain('2/10');
    const freeRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.startsWith('free'));
    expect(freeRow?.textContent).toBe('free未定价');
  });

  it('任务标题栏的花费：未定价的一侧不显示 $0', () => {
    expect(costLabel(0, true)).toBe('未定价');
    expect(costLabel(0.5, true)).toBe('$0.50+未定价');
    expect(costLabel(0.5, false)).toBe('$0.50');
    expect(costLabel(0, false)).toBe('$0');
  });
});

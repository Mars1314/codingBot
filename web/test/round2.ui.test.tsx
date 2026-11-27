// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { AppProvider } from '../src/store';
import type { ModelInfo, Settings, StoredEvent, TaskRecord, UiEvent } from '../src/types';

interface Call { method: string; url: string; body: any }
let calls: Call[];
let routes: Record<string, (body: any) => unknown>;

class FakeWS {
  static OPEN = 1;
  static instances: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.instances.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(s: string) { this.sent.push(s); }
  close() { this.onclose?.(); }
}

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' });
const MODEL = (provider: string, id: string, name: string, providerName: string): ModelInfo => ({
  provider, providerName, id, name, reasoning: false, thinkingLevels: ['off'],
  cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true,
});
const MODELS = [MODEL('p1', 'big', 'Big', '甲'), MODEL('p2', 'cheap', 'Cheap', '乙')];
const SETTINGS: Settings = {
  supervisor: ref('p1', 'big') as any, worker: ref('p2', 'cheap') as any,
  maxConcurrentTasks: 3, maxWorkerRunsPerTask: 20, checkCommand: null, checkTimeoutSec: 300,
  customProviders: [], permissionMode: 'auto-edit',
};
const TASK = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 't_aa000001', title: '重构侧栏', projectPath: 'D:\\projA', workDir: 'D:\\projA', isolation: 'none', branch: null,
  status: 'idle', createdAt: 1, updatedAt: 2, models: { supervisor: ref('p1', 'big') as any, worker: ref('p2', 'cheap') as any },
  cost: { supervisor: 0, worker: 0 }, supervisorSessionFile: null, workerRuns: [],
  pinned: false, archived: false, titleEdited: false, unread: false, permissionMode: 'auto-edit',
  baseCommit: null, mergedAt: null, mergeCommit: null, ...over,
});

let seq: number;
const ev = (taskId: string, event: UiEvent): StoredEvent => ({ taskId, seq: ++seq, ts: 0, event });
const approvalEvent = (): StoredEvent[] => {
  seq = 0;
  return [
    ev('t_aa000001', { t: 'user', text: '跑一下测试' }),
    ev('t_aa000001', { t: 'status', status: 'waiting' }),
    ev('t_aa000001', { t: 'approval_request', approval: { id: 'ap1', runId: 'r1', tool: 'bash', kind: 'bash', summary: 'npm test', detail: 'npm test', createdAt: 1 } }),
  ];
};

beforeEach(() => {
  calls = [];
  FakeWS.instances = [];
  routes = {
    'GET /api/settings': () => SETTINGS,
    'GET /api/models': () => MODELS,
    'GET /api/providers': () => [],
    'GET /api/projects': () => [{ path: 'D:\\projA', name: 'projA', exists: true, isGit: true, branch: 'main', taskCount: 1, lastActivity: 2 }],
    'GET /api/tasks': () => [TASK()],
    'GET /api/tasks/t_aa000001': () => ({ task: TASK({ status: 'waiting' }), events: approvalEvent(), context: { tokens: 1000, contextWindow: 8000, percent: 12.5 } }),
  };
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url);
    calls.push({ method, url: u, body });
    const h = routes[`${method} ${u.split('?')[0]}`];
    if (!h) return new Response(JSON.stringify({ error: `未模拟 ${method} ${u}` }), { status: 404 });
    const r = h(body);
    return r === undefined ? new Response(null, { status: 204 }) : new Response(JSON.stringify(r), { status: 200 });
  }) as typeof fetch;
  (globalThis as any).WebSocket = FakeWS;
  location.hash = '';
});
afterEach(() => {
  cleanup();
  delete (window as any).codingbot;
});

const mount = () => render(<AppProvider><App /></AppProvider>);
const called = (method: string, url: string) => calls.filter((c) => c.method === method && c.url.split('?')[0] === url);

async function openTask() {
  mount();
  fireEvent.click((await screen.findAllByText('重构侧栏'))[0]);
  await screen.findByText('跑一下测试');
}

describe('侧栏（P1–P6）', () => {
  it('按项目分组显示，并默认列出任务', async () => {
    mount();
    await screen.findByText('projA');
    expect(screen.getAllByText('重构侧栏').length).toBeGreaterThan(0);
  });

  it('右键菜单可以重命名，Enter 保存后发送 PATCH', async () => {
    routes['PATCH /api/tasks/t_aa000001'] = (b) => TASK({ title: b.title });
    mount();
    const row = (await screen.findAllByText('重构侧栏'))[0];
    fireEvent.contextMenu(row.closest('button')!);
    fireEvent.click(await screen.findByText('重命名'));
    const input = (await screen.findByDisplayValue('重构侧栏')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '新标题' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(called('PATCH', '/api/tasks/t_aa000001')).toHaveLength(1));
    expect(called('PATCH', '/api/tasks/t_aa000001')[0].body).toEqual({ title: '新标题' });
  });

  it('置顶菜单发送 pinned', async () => {
    routes['PATCH /api/tasks/t_aa000001'] = (b) => TASK({ pinned: b.pinned });
    mount();
    const row = (await screen.findAllByText('重构侧栏'))[0];
    fireEvent.contextMenu(row.closest('button')!);
    fireEvent.click(await screen.findByText('置顶'));
    await waitFor(() => expect(called('PATCH', '/api/tasks/t_aa000001')).toHaveLength(1));
    expect(called('PATCH', '/api/tasks/t_aa000001')[0].body).toEqual({ pinned: true });
  });
});

describe('审批卡片（A4）', () => {
  it('显示待批准的操作，允许后发送 allow', async () => {
    routes['POST /api/tasks/t_aa000001/approvals/ap1'] = () => ({ ok: true });
    await openTask();
    expect(screen.getByTestId('approval-card').textContent).toContain('npm test');
    fireEvent.click(screen.getByText('允许'));
    await waitFor(() => expect(called('POST', '/api/tasks/t_aa000001/approvals/ap1')).toHaveLength(1));
    expect(called('POST', '/api/tasks/t_aa000001/approvals/ap1')[0].body).toEqual({ decision: 'allow' });
  });

  it('拒绝时可以写反馈，一起发出去', async () => {
    routes['POST /api/tasks/t_aa000001/approvals/ap1'] = () => ({ ok: true });
    await openTask();
    fireEvent.click(screen.getByText('拒绝…'));
    fireEvent.change(screen.getByPlaceholderText(/告诉模型接下来该怎么做/), { target: { value: '换个命令' } });
    fireEvent.click(screen.getByText('确认拒绝'));
    await waitFor(() => expect(called('POST', '/api/tasks/t_aa000001/approvals/ap1')).toHaveLength(1));
    expect(called('POST', '/api/tasks/t_aa000001/approvals/ap1')[0].body).toEqual({ decision: 'deny', feedback: '换个命令' });
  });
});

describe('权限模式（A3）', () => {
  it('切到完全访问要二次确认，勾选后才发 PATCH permissionMode=full', async () => {
    routes['PATCH /api/tasks/t_aa000001'] = (b) => TASK({ permissionMode: b.permissionMode });
    await openTask();
    fireEvent.click(screen.getByText('自动编辑'));
    fireEvent.click(await screen.findByText('完全访问'));
    await screen.findByText('开启完全访问？');
    const ok = screen.getByText('开启完全访问') as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.click(screen.getByText('我已了解风险'));
    fireEvent.click(ok);
    await waitFor(() => expect(called('PATCH', '/api/tasks/t_aa000001')).toHaveLength(1));
    expect(called('PATCH', '/api/tasks/t_aa000001')[0].body).toEqual({ permissionMode: 'full' });
  });
});

describe('上下文圆环（M2）与网页版降级（D7）', () => {
  it('显示上下文用量圆环', async () => {
    await openTask();
    expect(screen.getByTitle(/上下文已用/)).toBeTruthy();
  });

  it('网页版（没有 window.codingbot）显示手填路径入口', async () => {
    mount();
    await screen.findByPlaceholderText(/项目目录的完整路径/);
    expect((window as any).codingbot).toBeUndefined();
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider } from '../src/store';
import { TaskView } from '../src/components/TaskView';
import type { ModelInfo, Settings, StoredEvent, TaskRecord, UiEvent, WorkerRun } from '../src/types';

/** 任务页布局：宽屏右侧信息栏 + 窄屏单列，清单永远只渲染一份 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
const SETTINGS: Settings = {
  supervisor: ref('p1', 'sup'),
  worker: ref('p1', 'wrk'),
  maxConcurrentTasks: 3,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};
const MODELS: ModelInfo[] = [
  { provider: 'p1', providerName: '甲', id: 'sup', name: 'Sup', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
  { provider: 'p1', providerName: '甲', id: 'wrk', name: 'Wrk', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
];
const TASK: TaskRecord = {
  id: 't_bb000001',
  title: '重做任务页布局',
  projectPath: 'D:\\projB',
  workDir: 'D:\\projB',
  isolation: 'none',
  branch: null,
  status: 'running',
  createdAt: 1,
  updatedAt: 2,
  models: { supervisor: ref('p1', 'sup'), worker: ref('p1', 'wrk') },
  cost: { supervisor: 1.5, worker: 2.4 },
  supervisorSessionFile: null,
  workerRuns: [],
  pinned: false,
  archived: false,
  titleEdited: false,
  unread: false,
  permissionMode: 'auto-edit',
  baseCommit: null,
  mergedAt: null,
  mergeCommit: null,
};

const run = (over: Partial<WorkerRun>): WorkerRun => ({
  id: 'r1',
  title: '改登录页',
  status: 'running',
  sessionFile: null,
  cost: 0,
  startedAt: Date.now() - 5000,
  endedAt: null,
  summary: null,
  ...over,
});

const ev = (seq: number, event: UiEvent): StoredEvent => ({ taskId: TASK.id, seq, ts: seq, event });

let EVENTS: StoredEvent[] = [
  ev(1, { t: 'user', text: '把任务页重新排一下' }),
  ev(2, { t: 'plan', items: [{ text: '读现有布局', status: 'done' }, { text: '改标题栏', status: 'in_progress' }] }),
  ev(3, { t: 'worker_run', run: run({ id: 'r1', title: '改标题栏', status: 'running' }) }),
  ev(4, { t: 'worker_run', run: run({ id: 'r2', title: '写测试', status: 'done', startedAt: Date.now() - 90_000, endedAt: Date.now() - 30_000 }) }),
];

class FakeWS {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send() {}
  close() {}
}

/** jsdom 没有 matchMedia：按需装上，让 hook 认为宽屏匹配 / 不匹配 */
const setMatchMedia = (matches: boolean) => {
  (window as unknown as { matchMedia: unknown }).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches,
    media: q,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
};

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const u = String(url).split('?')[0];
    const routes: Record<string, unknown> = {
      'GET /api/settings': SETTINGS,
      'GET /api/models': MODELS,
      'GET /api/providers': [],
      'GET /api/projects': [],
      'GET /api/tasks': [TASK],
      [`GET /api/tasks/${TASK.id}`]: { task: TASK, events: EVENTS, pendingApprovals: [], context: null },
    };
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
  location.hash = `#/task/${TASK.id}`;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  vi.restoreAllMocks();
});

describe('任务页宽屏布局', () => {
  it('≥1280px：右侧出现工单/费用信息栏，清单只渲染一份', async () => {
    setMatchMedia(true);
    render(
      <AppProvider>
        <TaskView />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText('把任务页重新排一下')).toBeTruthy(), { timeout: 5000 });

    // 信息栏的四个小标题都在
    const aside = document.querySelector('aside');
    expect(aside).toBeTruthy();
    // 信息栏固定 320px，头部留出项目路径一行。
    expect(aside?.className).toContain('w-[320px]');
    expect(document.querySelector('header')?.className).toContain('h-[54px]');
    expect(within(aside as HTMLElement).getByText('工单')).toBeTruthy();
    expect(within(aside as HTMLElement).getByText('费用')).toBeTruthy();

    // 清单只在信息栏里出现一次（不能再在输入框上方来一份）
    expect(screen.getAllByText('读现有布局')).toHaveLength(1);
    expect(within(aside as HTMLElement).getByText('读现有布局')).toBeTruthy();
    expect(within(aside as HTMLElement).getByText(/1 执行中 · 1 已完成/)).toBeTruthy();
    // 面板里「任务清单」只有那一节标题，不会和清单自己的小标题重复
    expect(screen.getAllByText('任务清单')).toHaveLength(1);
  }, 20000);

  it('窄屏：没有费用信息栏，清单在输入框上方且只渲染一份', async () => {
    render(
      <AppProvider>
        <TaskView />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText('把任务页重新排一下')).toBeTruthy(), { timeout: 5000 });

    expect(document.querySelector('aside')).toBeNull();
    expect(screen.queryByText('费用')).toBeNull();
    expect(screen.getAllByText('读现有布局')).toHaveLength(1);
    expect(screen.getByText('任务清单')).toBeTruthy();
  }, 20000);

  it('顶栏下方不留空带：两列里都不再有 titlebar-spacer', async () => {
    setMatchMedia(true);
    render(
      <AppProvider>
        <TaskView />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText('把任务页重新排一下')).toBeTruthy(), { timeout: 5000 });

    // 顶部拖拽区已由 TopTabs 统一负责，下面再垫一条 spacer 就是一条空白死带
    expect(document.querySelectorAll('.titlebar-spacer')).toHaveLength(0);
  }, 20000);

  it('同一批的三张工单在侧栏按批内序号排列：1/3、2/3、3/3', async () => {
    setMatchMedia(true);
    const start = Date.now() - 10_000;
    const batch = (seq: number, id: string, title: string, index: number): StoredEvent =>
      ev(seq, {
        t: 'worker_run',
        run: run({ id, title, batchId: 'b1', batchIndex: index, status: 'done', startedAt: start, endedAt: start + 5_000 }),
      });
    // 事件顺序故意打乱（3、1、2）：只按开始时间排的话会显示成 3/3、1/3、2/3
    const saved = EVENTS;
    EVENTS = [
      ev(1, { t: 'user', text: '并行改三个页面' }),
      batch(2, 'r3', '改找回密码', 2),
      batch(3, 'r1', '改登录页', 0),
      batch(4, 'r2', '改注册页', 1),
    ];
    try {
      render(
        <AppProvider>
          <TaskView />
        </AppProvider>,
      );
      await waitFor(() => expect(screen.getByText('并行改三个页面')).toBeTruthy(), { timeout: 5000 });

      const aside = document.querySelector('aside') as HTMLElement;
      const labels = within(aside)
        .getAllByText(/^并行 \d\/3$/)
        .map((el) => el.textContent);
      expect(labels).toEqual(['并行 1/3', '并行 2/3', '并行 3/3']);
    } finally {
      EVENTS = saved;
    }
  }, 20000);

  it('点信息栏里的工单行会滚动到时间线上那张卡', async () => {
    setMatchMedia(true);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView as unknown as Element['scrollIntoView'];
    render(
      <AppProvider>
        <TaskView />
      </AppProvider>,
    );
    await waitFor(() => expect(document.getElementById('run-r1')).toBeTruthy(), { timeout: 5000 });

    const aside = document.querySelector('aside') as HTMLElement;
    fireEvent.click(within(aside).getByTitle('改标题栏'));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(document.getElementById('run-r1'));
  }, 20000);

  it('从侧栏跳到被折叠和筛选隐藏的工单，可直接查看汇报', async () => {
    setMatchMedia(true);
    const saved = EVENTS;
    EVENTS = [
      ev(1, { t: 'worker_batch', batchId: 'b1', title: '并行改造', runIds: ['r1', 'r2'], status: 'running' }),
      ev(2, { t: 'worker_run', run: run({ id: 'r1', title: '接口', batchId: 'b1', batchIndex: 0 }) }),
      ev(3, { t: 'worker_run', run: run({ id: 'r2', title: '文档', batchId: 'b1', batchIndex: 1, status: 'done', summary: '使用说明已更新' }) }),
    ];
    try {
      render(<AppProvider><TaskView /></AppProvider>);
      const batch = await screen.findByRole('region', { name: '并行改造' });
      fireEvent.click(within(batch).getByRole('button', { name: '执行中 1' }));
      fireEvent.click(within(batch).getByRole('button', { name: /并行改造/ }));
      expect(within(batch).queryByText('文档')).toBeNull();
      const sidebar = document.querySelector('aside') as HTMLElement;
      fireEvent.click(within(sidebar).getByTitle('文档'));
      const detail = within(batch).getByRole('region', { name: '文档详情' });
      expect(within(detail).getByText('使用说明已更新')).toBeTruthy();
      expect(document.activeElement).toBe(within(batch).getByRole('button', { name: /文档/ }));
      expect(within(sidebar).getByTitle('文档').getAttribute('aria-current')).toBe('true');
    } finally {
      EVENTS = saved;
    }
  }, 20000);
});

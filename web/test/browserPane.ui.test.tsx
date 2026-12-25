// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { resetBrowserSceneForTest } from '../src/browserScene';
import { TaskView } from '../src/components/TaskView';
import { browserToolText } from '../src/runPhase';
import { AppProvider } from '../src/store';
import type { ModelInfo, Settings, StoredEvent, TaskRecord, UiEvent } from '../src/types';

/** 浏览器面板：和对话左右并排（窄了就盖在对话上），模型打开网页时不切走对话，弹窗打开时网页换成静态画面 */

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
  id: 't_bp000001',
  title: '验证注册页',
  projectPath: 'D:\\projB',
  workDir: 'D:\\projB',
  isolation: 'none',
  branch: null,
  status: 'running',
  createdAt: 1,
  updatedAt: 2,
  models: { supervisor: ref('p1', 'sup'), worker: ref('p1', 'wrk') },
  cost: { supervisor: 0, worker: 0 },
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
const ev = (seq: number, event: UiEvent): StoredEvent => ({ taskId: TASK.id, seq, ts: 1_700_000_000_000 + seq * 1000, event });
const EVENTS: StoredEvent[] = [
  ev(1, { t: 'user', text: '打开注册页填一个邮箱提交' }),
  ev(2, { t: 'plan', items: [{ text: '打开注册页', status: 'in_progress' }] }),
  ev(3, { t: 'browser_action', scope: 'supervisor', kind: 'loaded', detail: '打开了 127.0.0.1:5173/signup', url: 'http://127.0.0.1:5173/signup', actor: '班头', sender: 'agent', ok: true }),
  ev(4, {
    t: 'browser_action',
    scope: 'worker',
    runId: 'r1',
    kind: 'click',
    detail: '点击了 [3] button 「提交注册」',
    intent: '提交注册表单',
    url: 'http://127.0.0.1:5173/signup',
    actor: '工人·改注册页',
    sender: 'agent',
    ok: false,
  }),
];

class FakeWS {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send() {}
  close() {}
}

const BROWSER_STATE = {
  taskId: TASK.id,
  open: true,
  shown: true,
  tabs: [
    { id: 'tab_1', title: '注册 · 演示站', url: 'http://127.0.0.1:5173/signup', loading: false, owner: 'supervisor', ownerLabel: '班头', busy: false },
    { id: 'tab_2', title: '', url: 'http://127.0.0.1:5173/login', loading: true, owner: 'worker', ownerLabel: '工人·改注册页', busy: true },
  ],
  activeTabId: 'tab_1',
  url: 'http://127.0.0.1:5173/signup',
  title: '注册 · 演示站',
  loading: false,
  canGoBack: true,
  canGoForward: false,
  error: null,
  agent: null,
};

function installDesktop() {
  const stateListeners: Array<(s: unknown) => void> = [];
  let agentOpened: ((taskId: string) => void) | null = null;
  const api = {
    isDesktop: true as const,
    platform: 'win32',
    pickFolder: vi.fn(async () => null),
    openPath: vi.fn(async () => ({ ok: true })),
    notify: vi.fn(async () => undefined),
    restartServer: vi.fn(async () => undefined),
    openLogs: vi.fn(async () => undefined),
    quitDecision: vi.fn(async () => undefined),
    onQuitPrompt: () => () => undefined,
    onOpenTask: () => () => undefined,
    browserState: vi.fn(async () => BROWSER_STATE),
    browserSnapshot: vi.fn(async () => ({ ok: true, png: 'AAAA', mime: 'image/jpeg' })),
    browserClose: vi.fn(async () => ({ ok: true })),
    browserDrop: vi.fn(async () => ({ ok: true })),
    browserScene: vi.fn(async () => ({ ok: true })),
    browserNavigate: vi.fn(async () => ({ ok: true })),
    browserControl: vi.fn(async () => ({ ok: true })),
    browserTab: vi.fn(async () => ({ ok: true })),
    browserTakeover: vi.fn(async (_taskId: string, on: boolean) => ({ ok: true, takeover: on })),
    browserActive: vi.fn(async () => ({ taskId: null })),
    onBrowserAgentOpened: (cb: (taskId: string) => void) => {
      agentOpened = cb;
      return () => undefined;
    },
    onBrowserState: (cb: (s: unknown) => void) => {
      stateListeners.push(cb);
      return () => undefined;
    },
  };
  (window as unknown as { codingbot: unknown }).codingbot = api;
  return {
    api,
    push: (s: unknown) => act(() => stateListeners.forEach((l) => l(s))),
    agentOpened: (id: string) => act(() => agentOpened?.(id)),
  };
}

let width = 1400;

beforeEach(() => {
  resetBrowserSceneForTest();
  width = 1400;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width });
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
      [`GET /api/tasks/${TASK.id}/changes`]: { files: [], diff: '', base: null, truncated: false },
      [`POST /api/tasks/${TASK.id}/abort`]: { ...TASK, status: 'aborted' },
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
  delete (window as unknown as { codingbot?: unknown }).codingbot;
  delete (HTMLElement.prototype as unknown as { clientWidth?: unknown }).clientWidth;
  vi.restoreAllMocks();
});

const renderTask = () =>
  render(
    <AppProvider>
      <TaskView />
    </AppProvider>,
  );

describe('浏览器面板布局', () => {
  it('宽度够时和对话左右并排；打开后网页贴到面板上，收起后设成不可见', async () => {
    const { api } = installDesktop();
    renderTask();
    const toggle = await screen.findByRole('button', { name: /浏览器/, pressed: false }, { timeout: 5000 });
    fireEvent.click(toggle);

    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    expect(pane.getAttribute('data-mode')).toBe('split');
    // 对话还在左边，输入框也在
    expect(screen.getByText('打开注册页填一个邮箱提交')).toBeTruthy();
    expect(screen.getByRole('separator')).toBeTruthy();
    await waitFor(() => expect(api.browserScene).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id, visible: true })));

    fireEvent.click(within(pane).getByRole('button', { name: '收起浏览器' }));
    expect(screen.queryByRole('region', { name: '内置浏览器' })).toBeNull();
    await waitFor(() => expect(api.browserScene).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false })));
  }, 20000);

  it('任务页太窄放不下两栏时，浏览器盖在对话上，按钮变成「回到对话」', async () => {
    width = 700;
    installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    expect(pane.getAttribute('data-mode')).toBe('overlay');
    expect(screen.queryByRole('separator')).toBeNull();
    fireEvent.click(within(pane).getByRole('button', { name: '回到对话' }));
    expect(screen.queryByRole('region', { name: '内置浏览器' })).toBeNull();
  }, 20000);

  it('面板打开时右侧信息栏让位，任务清单回到输入框上方', async () => {
    // 只让「宽屏」这一条成立（手机宽度那条也匹配的话，清单会默认收起）
    (window as unknown as { matchMedia: unknown }).matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('min-width: 1280px'),
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      installDesktop();
      renderTask();
      await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 });
      expect(document.querySelector('aside')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /浏览器/ }));
      await screen.findByRole('region', { name: '内置浏览器' });
      expect(document.querySelector('aside')).toBeNull();
      expect(screen.getAllByText('打开注册页')).toHaveLength(1);
    } finally {
      delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    }
  }, 20000);

  it('网页版没有浏览器开关', async () => {
    renderTask();
    await screen.findByText('打开注册页填一个邮箱提交', {}, { timeout: 5000 });
    expect(screen.queryByRole('button', { name: /浏览器/ })).toBeNull();
  }, 20000);

  it('Ctrl+2 展开、Ctrl+1 收起', async () => {
    installDesktop();
    renderTask();
    await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 });
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    expect(await screen.findByRole('region', { name: '内置浏览器' })).toBeTruthy();
    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole('region', { name: '内置浏览器' })).toBeNull());
  }, 20000);
});

describe('标签页、操作记录、弹窗遮挡', () => {
  it('每个操作者一个标签页，点标签切换；操作记录写清是谁做的、成没成功', async () => {
    const { api } = installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    const tabs = await within(pane).findAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(within(tabs[1]).getByText('工人')).toBeTruthy();
    // 地址栏在 effect 里跟着当前标签页更新，比标签页出现晚一拍
    await waitFor(() => expect((within(pane).getByLabelText('地址') as HTMLInputElement).value).toBe('http://127.0.0.1:5173/signup'));
    fireEvent.click(tabs[1]);
    expect(api.browserTab).toHaveBeenCalledWith(TASK.id, 'select', 'tab_2');

    // 收起时显示最近一步，展开后逐条列出
    const bar = within(pane).getByRole('button', { name: /操作记录/ });
    expect(bar.textContent).toContain('工人·改注册页');
    // 写了目的的一步先说目的，具体动作跟在后面
    expect(bar.textContent).toContain('提交注册表单点击了 [3] button 「提交注册」');
    fireEvent.click(bar);
    const list = within(pane).getByRole('list', { name: '浏览器操作记录' });
    expect(within(list).getByText('打开了 127.0.0.1:5173/signup')).toBeTruthy();
    expect(within(list).getByText('提交注册表单')).toBeTruthy();
    expect(within(list).getByText('✗')).toBeTruthy();
  }, 20000);

  it('模型正在操作时显示是谁在做什么；页面打不开时换成出错页，可以重新加载', async () => {
    const { api, push } = installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    await push({ ...BROWSER_STATE, agent: { tabId: 'tab_1', actor: '班头', action: 'click', detail: '点击 [3]', startedAt: 1 } });
    expect(within(pane).getByRole('status').textContent).toContain('班头正在点击 [3]');

    await push({ ...BROWSER_STATE, error: { code: -105, description: 'ERR_NAME_NOT_RESOLVED', url: 'https://nope.invalid/' } });
    expect(within(pane).getByText('打不开这个网页')).toBeTruthy();
    fireEvent.click(within(pane).getByRole('button', { name: '重新加载' }));
    expect(api.browserControl).toHaveBeenCalledWith(TASK.id, 'reload');
    // 出错时网页本身是空白，原生视图收起来，显示这张出错页
    await waitFor(() => expect(api.browserScene).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false })));
  }, 20000);

  it('模型写了这一步要达到什么：正在做的事和操作记录都先说目的，再带上具体动作', async () => {
    const { push } = installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    await push({ ...BROWSER_STATE, agent: { tabId: 'tab_1', actor: '班头', action: 'click', detail: '点击 [3]', intent: '打开发布弹窗', startedAt: 1 } });
    expect(within(pane).getByRole('status').textContent).toContain('班头：打开发布弹窗');
  }, 20000);

  it('我来接手：通知主进程，接手期间面板写明模型已暂停，按钮变成「交还」', async () => {
    const { api, push } = installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    fireEvent.click(await within(pane).findByRole('button', { name: '我来接手' }));
    expect(api.browserTakeover).toHaveBeenCalledWith(TASK.id, true);

    // 接手期间即使状态里还挂着模型上一步，也不再显示「班头正在…」
    await push({ ...BROWSER_STATE, takeover: true, agent: { tabId: 'tab_1', actor: '班头', action: 'click', detail: '点击 [3]', startedAt: 1 } });
    expect(within(pane).getByRole('status').textContent).toContain('你在操作，班头和工人已暂停');
    expect(within(pane).queryByRole('button', { name: '我来接手' })).toBeNull();
    fireEvent.click(within(pane).getByRole('button', { name: '交还' }));
    expect(api.browserTakeover).toHaveBeenLastCalledWith(TASK.id, false);
  }, 20000);

  it('任务在跑时面板上也能中止，和对话框里的「中止」是同一个动作', async () => {
    installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    fireEvent.click(await within(pane).findByRole('button', { name: /中止/ }));
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining(`/api/tasks/${TASK.id}/abort`), expect.objectContaining({ method: 'POST' })),
    );
    // 任务停了，面板上的「中止」随之消失
    await waitFor(() => expect(within(pane).queryByRole('button', { name: /中止/ })).toBeNull());
  }, 20000);

  it('弹窗打开时先取一张画面垫底，再把原生网页设成不可见；关掉后恢复', async () => {
    const { api } = installDesktop();
    renderTask();
    fireEvent.click(await screen.findByRole('button', { name: /浏览器/ }, { timeout: 5000 }));
    await screen.findByRole('region', { name: '内置浏览器' });
    await waitFor(() => expect(api.browserScene).toHaveBeenCalledWith(expect.objectContaining({ visible: true })));

    fireEvent.click(screen.getByRole('button', { name: /改动/ }));
    await waitFor(() => expect(api.browserSnapshot).toHaveBeenCalledWith(TASK.id, { format: 'jpeg' }));
    await waitFor(() => expect(api.browserScene).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false })));
    expect(document.querySelector('[data-browser-pane] img')?.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA');
  }, 20000);
});

describe('模型打开网页', () => {
  it('当前任务放得下两栏：自动展开面板，对话不动', async () => {
    const d = installDesktop();
    render(
      <AppProvider>
        <App />
      </AppProvider>,
    );
    await screen.findByRole('button', { name: /浏览器/ }, { timeout: 8000 });
    await d.agentOpened(TASK.id);
    const pane = await screen.findByRole('region', { name: '内置浏览器' });
    expect(pane.getAttribute('data-mode')).toBe('split');
    expect(screen.getByText('打开注册页填一个邮箱提交')).toBeTruthy();
  }, 20000);

  it('放不下两栏：不盖住对话，只在浏览器按钮上亮个点提醒', async () => {
    width = 700;
    const d = installDesktop();
    render(
      <AppProvider>
        <App />
      </AppProvider>,
    );
    const toggle = await screen.findByRole('button', { name: /浏览器/ }, { timeout: 8000 });
    await d.agentOpened(TASK.id);
    expect(screen.queryByRole('region', { name: '内置浏览器' })).toBeNull();
    expect(within(toggle).getByLabelText('模型打开了网页')).toBeTruthy();
  }, 20000);
});

describe('浏览器工具在对话里的一句话说明', () => {
  it('按动作写清楚做了什么', () => {
    expect(browserToolText({ url: 'http://127.0.0.1:5173/signup' })).toBe('浏览器打开 127.0.0.1:5173/signup');
    expect(browserToolText({ action: 'click', ref: 3 })).toBe('浏览器点击 [3]');
    expect(browserToolText({ action: 'type', label: '邮箱', text: 'a@b.c' })).toBe('浏览器输入 「邮箱」 「a@b.c」');
    expect(browserToolText({ action: 'press', key: 'Enter' })).toBe('浏览器按键 Enter');
    expect(browserToolText({ action: 'screenshot', width: 375, height: 812 })).toBe('浏览器截图 375×812');
    expect(browserToolText({ action: 'upload', ref: 3, paths: ['C:\\work\\fixtures\\cover.png'] })).toBe('浏览器上传文件 cover.png');
    expect(browserToolText({ action: 'upload', paths: ['a/1.png', 'a/2.png', 'a/3.png', 'a/4.png'] })).toBe('浏览器上传文件 1.png、2.png、3.png…');
    expect(browserToolText({ action: 'upload', ref: 3 })).toBe('浏览器上传文件 [3]');
  });

  it('模型写了这一步要达到什么（intent）就放在前面', () => {
    expect(browserToolText({ action: 'click', ref: 3, intent: ' 打开发布弹窗 ' })).toBe('打开发布弹窗 · 浏览器点击 [3]');
    expect(browserToolText({ action: 'click', ref: 3, intent: '' })).toBe('浏览器点击 [3]');
  });
});

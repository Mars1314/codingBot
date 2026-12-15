// @vitest-environment jsdom
// 用 jsdom 渲染真实组件并模拟点击，验证交互逻辑。这不能代替在真实浏览器里看一眼布局。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { AppProvider } from '../src/store';
import type { ModelInfo, ProviderInfo, Settings, StoredEvent, TaskRecord, UiEvent, WorkerRun } from '../src/types';

// ------------------------------------------------------------------ 假后端
interface Call {
  method: string;
  url: string;
  body: any;
}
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
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  push(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const ref = (provider: string, modelId: string, thinkingLevel = 'off') => ({ provider, modelId, thinkingLevel });
const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
const mk = (provider: string, providerName: string, id: string, name: string, hasAuth: boolean, thinkingLevels = ['off']): ModelInfo => ({
  provider, providerName, id, name, reasoning: thinkingLevels.length > 1, thinkingLevels, cost, hasAuth,
});
const MODELS: ModelInfo[] = [
  mk('p-sup', '提供方甲', 'big', 'Big', true, ['off', 'low', 'high']),
  mk('p-wrk', '提供方乙', 'cheap', 'Cheap', true),
  mk('p-wrk', '提供方乙', 'cheap2', 'Cheap2', true),
  mk('p-nokey', '提供方丙', 'nokey', 'NoKey', false),
];
const SETTINGS: Settings = {
  supervisor: ref('p-sup', 'big') as any,
  worker: ref('p-wrk', 'cheap') as any,
  maxConcurrentTasks: 3,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};
let providers: ProviderInfo[];
const TASK: TaskRecord = {
  id: 't_abc12345', title: '给项目加 NOTES', projectPath: 'D:\\proj', workDir: 'D:\\proj', isolation: 'none', branch: null,
  status: 'running', createdAt: 1, updatedAt: 2,
  models: { supervisor: ref('p-sup', 'big') as any, worker: ref('p-wrk', 'cheap') as any },
  cost: { supervisor: 0.0131, worker: 0.0015 }, supervisorSessionFile: null, workerRuns: [],
  pinned: false, archived: false, titleEdited: false, unread: false, permissionMode: 'auto-edit',
  baseCommit: null, mergedAt: null, mergeCommit: null,
};
const run = (over: Partial<WorkerRun> = {}): WorkerRun => ({ id: 'r1', title: '新增 NOTES.md', status: 'running', sessionFile: null, cost: 0, startedAt: 1000, endedAt: null, summary: null, ...over });
let seq: number;
const ev = (event: UiEvent): StoredEvent => ({ taskId: TASK.id, seq: ++seq, ts: 0, event });
const taskEvents = (): StoredEvent[] => {
  seq = 0;
  return [
    ev({ t: 'user', text: '请创建笔记文件' }),
    ev({ t: 'status', status: 'running' }),
    ev({ t: 'assistant_end', scope: 'supervisor', text: '我来派工' }),
    ev({ t: 'worker_run', run: run() }),
    ev({ t: 'assistant_end', scope: 'worker', runId: 'r1', text: '## 汇报\n完成了' }),
    ev({ t: 'worker_run', run: run({ status: 'done', endedAt: 4000, cost: 0.0015 }) }),
    ev({ t: 'check', exitCode: 0, timedOut: false, durationMs: 1200, output: '12 tests passed' }),
  ];
};

beforeEach(() => {
  calls = [];
  FakeWS.instances = [];
  providers = [
    { id: 'p-sup', name: '提供方甲', hasKey: true, keyMask: 'sk-…1234', custom: false },
    { id: 'p-wrk', name: '提供方乙', hasKey: false, keyMask: null, custom: false },
  ];
  routes = {
    'GET /api/settings': () => SETTINGS,
    'GET /api/models': () => MODELS,
    'GET /api/providers': () => providers,
    'GET /api/tasks': () => [TASK],
    'GET /api/tasks/t_abc12345': () => ({ task: TASK, events: taskEvents() }),
    'GET /api/projects': () => [],
  };
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url);
    calls.push({ method, url: u, body });
    const h = routes[`${method} ${u.split('?')[0]}`];
    if (!h) return new Response(JSON.stringify({ error: `未模拟的请求 ${method} ${u}` }), { status: 404 });
    const r = h(body);
    return r === undefined ? new Response(null, { status: 204 }) : new Response(JSON.stringify(r), { status: 200 });
  }) as typeof fetch;
  (globalThis as any).WebSocket = FakeWS;
  location.hash = '';
});
afterEach(() => cleanup());

const mount = () =>
  render(
    <AppProvider>
      <App />
    </AppProvider>,
  );
const calledWith = (method: string, url: string) => calls.filter((c) => c.method === method && c.url.split('?')[0] === url);
const supBtn = () => screen.getByTitle('班头：拆解、派工、审查');
const wrkBtn = () => screen.getByTitle('工人：执行具体编码');

describe('首页与输入框', () => {
  it('最近项目可直接回填，模板只追加到草稿，不会自动发送', async () => {
    routes['GET /api/projects'] = () => [{ name: 'demo', path: '/Users/demo', branch: 'dev', taskCount: 3, exists: true }];
    mount();
    fireEvent.click(await screen.findByText('最近项目'));
    fireEvent.click(screen.getByText('demo'));
    expect(screen.getByDisplayValue('/Users/demo')).toBeTruthy();
    expect(screen.getByText('dev')).toBeTruthy();
    const input = screen.getByLabelText('开发需求') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '订单流程' } });
    fireEvent.click(screen.getByText('补充测试'));
    expect(input.value).toMatch(/^订单流程\n.*边界条件/);
    expect(document.activeElement).toBe(input);
    expect(calledWith('POST', '/api/tasks')).toHaveLength(0);
  });

  it('跨任务切换时草稿隔离，发送成功后清空已发送的那一份', async () => {
    routes['POST /api/tasks/t_abc12345/messages'] = () => ({ ok: true });
    mount();
    fireEvent.change(screen.getByLabelText('开发需求'), { target: { value: '草稿 A' } });
    fireEvent.click(await screen.findByText(TASK.title));
    // 第一次打开任务会按需加载时间线和 Markdown 模块。
    const taskInput = await screen.findByLabelText('继续对话', {}, { timeout: 5000 }) as HTMLTextAreaElement;
    expect(taskInput.value).toBe('');
    fireEvent.change(taskInput, { target: { value: '草稿 B' } });
    fireEvent.click(screen.getByText('新建任务'));
    expect(screen.getByDisplayValue('草稿 A')).toBeTruthy();
    fireEvent.click(screen.getByText(TASK.title));
    expect(await screen.findByDisplayValue('草稿 B')).toBeTruthy();
    fireEvent.click(screen.getByTitle('发送'));
    await waitFor(() => expect(screen.queryByDisplayValue('草稿 B')).toBeNull());
    fireEvent.click(screen.getByText('新建任务'));
    expect(screen.getByDisplayValue('草稿 A')).toBeTruthy();
  });

  it('顶栏统计正在占用的名额，侧栏筛选可直接定位待确认任务', async () => {
    routes['GET /api/settings'] = () => ({ ...SETTINGS, maxTotalWorkers: 12 });
    routes['GET /api/tasks'] = () => [
      { ...TASK, workerRuns: [run(), run({ id: 'r2', waitingFor: 'dependency' }), run({ id: 'r3', waitingFor: 'files' })] },
      { ...TASK, id: 't_approval', status: 'waiting', title: '审批测试' },
      { ...TASK, id: 't_queued', status: 'queued', title: '排队测试' },
    ];
    mount();
    const capacity = await screen.findByTitle(/查看并发设置/);
    expect(capacity.textContent).toContain('任务2 / 3');
    expect(capacity.textContent).toContain('工人1 / 12');
    expect(capacity.textContent).toContain('1 排队中');
    fireEvent.click(screen.getByText('待确认'));
    expect(screen.queryByText('排队测试')).toBeNull();
    expect(screen.getByText('审批测试')).toBeTruthy();
    fireEvent.click(screen.getByTitle('收起任务侧栏'));
    expect(screen.queryByRole('complementary', { name: '项目任务' })).toBeNull();
    fireEvent.click(screen.getByTitle('展开任务侧栏'));
    expect(screen.getByRole('complementary', { name: '项目任务' })).toBeTruthy();
    expect(screen.queryByText('排队测试')).toBeNull();
  });

  it('默认带出设置里的主、工模型，并有两个独立的选择器（R2.1、R2.2）', async () => {
    mount();
    await screen.findByRole('heading', { name: '开始一项新任务' });
    await waitFor(() => expect(supBtn().textContent).toContain('Big'));
    expect(wrkBtn().textContent).toContain('Cheap');
    expect(supBtn().textContent).toContain('班');
    expect(wrkBtn().textContent).toContain('工');
  });

  it('选了不同的打工模型后发送：请求里带着所选的主、工模型（R2.3、R2.5）', async () => {
    routes['POST /api/tasks'] = () => ({ ...TASK, id: 't_abc12345', status: 'running' });
    mount();
    await waitFor(() => expect(wrkBtn().textContent).toContain('Cheap'));
    fireEvent.click(wrkBtn());
    fireEvent.click(await screen.findByRole('button', { name: /Cheap2/ }));
    expect(wrkBtn().textContent).toContain('Cheap2');

    fireEvent.change(screen.getByPlaceholderText(/项目目录的完整路径/), { target: { value: 'D:\\code\\demo' } });
    fireEvent.change(screen.getByPlaceholderText(/描述你要完成的开发任务/), { target: { value: '做一个小功能' } });
    fireEvent.click(screen.getByTitle('发送'));
    await waitFor(() => expect(calledWith('POST', '/api/tasks')).toHaveLength(1));
    expect(calledWith('POST', '/api/tasks')[0].body).toEqual({
      prompt: '做一个小功能',
      projectPath: 'D:\\code\\demo',
      supervisor: { provider: 'p-sup', modelId: 'big', thinkingLevel: 'off' },
      worker: { provider: 'p-wrk', modelId: 'cheap2', thinkingLevel: 'off' },
      permissionMode: 'auto-edit',
      // 新任务默认带队（设置里没存 mode 时也按 crew 发）
      mode: 'crew',
    });
  });

  it('没填项目路径时不发请求并提示', async () => {
    mount();
    await waitFor(() => expect(wrkBtn().textContent).toContain('Cheap'));
    fireEvent.change(screen.getByPlaceholderText(/项目目录的完整路径/), { target: { value: '' } });
    fireEvent.change(screen.getByPlaceholderText(/描述你要完成的开发任务/), { target: { value: 'x' } });
    fireEvent.click(screen.getByTitle('发送'));
    await screen.findByText('请先选择或填写项目路径');
    expect(calledWith('POST', '/api/tasks')).toHaveLength(0);
  });

  it('没有配置密钥的模型只能通过搜索看到，且不可选', async () => {
    mount();
    await waitFor(() => expect(wrkBtn().textContent).toContain('Cheap'));
    fireEvent.click(wrkBtn());
    expect(screen.queryByRole('button', { name: /NoKey/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('搜索模型或 provider'), { target: { value: 'nokey' } });
    const opt = (await screen.findByRole('button', { name: /NoKey/ })) as HTMLButtonElement;
    expect(opt.disabled).toBe(true);
    expect(opt.textContent).toContain('未配置密钥');
  });

  it('换成不支持当前思考强度的模型时，思考强度自动回退', async () => {
    routes['GET /api/settings'] = () => ({ ...SETTINGS, supervisor: ref('p-sup', 'big', 'high') });
    mount();
    await waitFor(() => expect(supBtn().textContent).toContain('Big'));
    expect(supBtn().textContent).toContain('高');
    fireEvent.click(wrkBtn());
    fireEvent.click(await screen.findByRole('button', { name: /Cheap2/ }));
    expect(wrkBtn().textContent).not.toContain('高'); // 只支持 off 的模型不显示强度
  });
});

describe('任务页', () => {
  async function openTask() {
    mount();
    fireEvent.click((await screen.findAllByText('给项目加 NOTES'))[0]);
    await screen.findByText('请创建笔记文件');
  }

  it('显示用户消息、主模型文字、工单卡片、检查结果和分栏费用（R5.1、R5.2）', async () => {
    await openTask();
    expect(screen.getByText('我来派工')).toBeTruthy();
    expect(screen.getByText('新增 NOTES.md')).toBeTruthy();
    expect(screen.getByText(/退出码 0/)).toBeTruthy();
    expect(screen.getByText(/主 \$0\.0131 · 工 \$0\.0015/)).toBeTruthy();
    expect(location.hash).toBe('#/task/t_abc12345');
  });

  it('工单卡片展开后能看到汇报', async () => {
    await openTask();
    expect(screen.getByText('完成了')).toBeTruthy(); // 折叠时露出首行摘要
    expect(screen.queryByText('汇报')).toBeNull();
    fireEvent.click(screen.getByText('新增 NOTES.md'));
    expect(await screen.findByText('汇报')).toBeTruthy();
    expect(screen.getByRole('region', { name: '新增 NOTES.md详情' }).textContent).toContain('完成了');
  });

  it('运行中有“中止”按钮，点击后调用中止接口（R4.6）', async () => {
    routes['POST /api/tasks/t_abc12345/abort'] = () => ({ ...TASK, status: 'aborted' });
    await openTask();
    fireEvent.click(screen.getByText('中止'));
    await waitFor(() => expect(calledWith('POST', '/api/tasks/t_abc12345/abort')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText('中止')).toBeNull());
  });

  it('任务内更换打工模型：只发送 PATCH，且带的是该任务的 id（R2.4）', async () => {
    routes['PATCH /api/tasks/t_abc12345/models'] = (b) => ({ ...TASK, models: { ...TASK.models, worker: b.worker } });
    await openTask();
    expect(wrkBtn().textContent).toContain('Cheap');
    fireEvent.click(wrkBtn());
    fireEvent.click(await screen.findByRole('button', { name: /Cheap2/ }));
    await waitFor(() => expect(calledWith('PATCH', '/api/tasks/t_abc12345/models')).toHaveLength(1));
    expect(calledWith('PATCH', '/api/tasks/t_abc12345/models')[0].body).toEqual({ worker: { provider: 'p-wrk', modelId: 'cheap2', thinkingLevel: 'off' } });
    await waitFor(() => expect(wrkBtn().textContent).toContain('Cheap2'));
  });

  it('发送消息走该任务的接口', async () => {
    routes['POST /api/tasks/t_abc12345/messages'] = () => ({ ok: true });
    await openTask();
    fireEvent.change(screen.getByPlaceholderText(/插话/), { target: { value: '再检查一遍' } });
    fireEvent.click(screen.getByTitle('发送'));
    await waitFor(() => expect(calledWith('POST', '/api/tasks/t_abc12345/messages')).toHaveLength(1));
    expect(calledWith('POST', '/api/tasks/t_abc12345/messages')[0].body).toEqual({ text: '再检查一遍' });
  });

  it('实时事件：订阅时带上已有的 seq；新事件出现，重复事件被丢弃（R5.1）', async () => {
    await openTask();
    const ws = FakeWS.instances[0];
    await waitFor(() => expect(ws.sent.length).toBeGreaterThan(0));
    expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({ subscribe: 't_abc12345', since: 7 });
    const last: StoredEvent = { taskId: 't_abc12345', seq: 8, ts: 0, event: { t: 'assistant_end', scope: 'supervisor', text: '全部完成，已核对' } };
    ws.push(last);
    await screen.findByText('全部完成，已核对');
    ws.push(last);
    ws.push({ ...last, seq: 3 }); // 乱序的旧事件
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getAllByText('全部完成，已核对')).toHaveLength(1);
  });

  it('别的任务的事件不会出现在当前任务页', async () => {
    await openTask();
    const ws = FakeWS.instances[0];
    ws.push({ taskId: 't_other9999', seq: 1, ts: 0, event: { t: 'assistant_end', scope: 'supervisor', text: '这是别的任务的内容' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('这是别的任务的内容')).toBeNull();
  });
});

describe('设置', () => {
  const openSettings = async () => {
    mount();
    fireEvent.click(await screen.findByText(/设置$/));
    await screen.findByText('这里设置的是新任务的默认模型。每个任务创建时会保存一份快照，之后改这里不会影响已有任务。');
  };

  it('密钥页：保存只发送一次 PUT，之后界面只显示掩码（R1.3）', async () => {
    const secret = 'sk-secret-very-long-xyz';
    routes['PUT /api/providers/p-wrk/key'] = () => {
      providers = providers.map((p) => (p.id === 'p-wrk' ? { ...p, hasKey: true, keyMask: 'sk-…-xyz' } : p));
      return undefined;
    };
    await openSettings();
    fireEvent.click(screen.getByText('密钥'));
    const input = (await screen.findByPlaceholderText('粘贴 API Key')) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getAllByText('保存').find((b) => !(b as HTMLButtonElement).disabled)!);
    await waitFor(() => expect(calledWith('PUT', '/api/providers/p-wrk/key')).toHaveLength(1));
    expect(calledWith('PUT', '/api/providers/p-wrk/key')[0].body).toEqual({ key: secret });
    await screen.findByText('sk-…-xyz');
    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it('模型页：保存时把检查命令、并发数等一起提交，并保留已有的主、工模型', async () => {
    routes['PUT /api/settings'] = (b) => b;
    await openSettings();
    fireEvent.change(screen.getByPlaceholderText('npm test'), { target: { value: '  npm test ' } });
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(calledWith('PUT', '/api/settings')).toHaveLength(1));
    const body = calledWith('PUT', '/api/settings')[0].body;
    expect(body).toMatchObject({
      checkCommand: 'npm test',
      maxConcurrentTasks: 3,
      maxParallelWorkers: 6,
      maxTotalWorkers: 12,
      checkTimeoutSec: 300,
      supervisor: { provider: 'p-sup', modelId: 'big', thinkingLevel: 'off' },
      worker: { provider: 'p-wrk', modelId: 'cheap', thinkingLevel: 'off' },
    });
  });

  it('模型页：预览实际工人上限，阻止无效设置并保存并发选择', async () => {
    routes['PUT /api/settings'] = (b) => b;
    await openSettings();
    const change = (name: string, value: string) => fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });
    const save = screen.getByText('保存') as HTMLButtonElement;
    expect(screen.getByText('单任务最多 6 名工人 · 全部任务最多 12 名')).toBeTruthy();
    change('每个任务的工人数', '17');
    expect(save.disabled).toBe(true);
    change('每个任务的工人数', '2');
    change('并发任务数', '12');
    change('全局工人数', '64');
    expect(screen.getByText('单任务最多 2 名工人 · 全部任务最多 24 名')).toBeTruthy();
    change('全局工人数', '1');
    expect(screen.getByText('单任务最多 1 名工人 · 全部任务最多 1 名')).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(calledWith('PUT', '/api/settings')[0]?.body)
      .toMatchObject({ maxConcurrentTasks: 12, maxParallelWorkers: 2, maxTotalWorkers: 1 }));
  });

  it('保存被后端拒绝时，在对话框里显示原因', async () => {
    routes['PUT /api/settings'] = () => {
      throw new Error('never');
    };
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'PUT') return new Response(JSON.stringify({ error: 'maxConcurrentTasks 必须是 1 到 16 的整数' }), { status: 400 });
      const h = routes[`${method} ${String(url).split('?')[0]}`];
      return new Response(JSON.stringify(h ? h(undefined) : {}), { status: 200 });
    }) as typeof fetch;
    await openSettings();
    fireEvent.click(screen.getByText('保存'));
    await screen.findByText('maxConcurrentTasks 必须是 1 到 16 的整数');
  });
});

describe('两个任务之间切换（R3.7）', () => {
  const TASK_B: TaskRecord = {
    ...TASK,
    id: 't_def67890',
    title: '梳理登录流程',
    status: 'idle',
    cost: { supervisor: 0.5, worker: 0.05 },
    models: { supervisor: ref('p-sup', 'big') as any, worker: ref('p-wrk', 'cheap2') as any },
  };
  const eventsB = (): StoredEvent[] => [
    { taskId: TASK_B.id, seq: 1, ts: 0, event: { t: 'user', text: 'B任务的需求：梳理登录' } },
    { taskId: TASK_B.id, seq: 2, ts: 0, event: { t: 'assistant_end', scope: 'supervisor', text: 'B任务的回复' } },
  ];

  it('来回切换时各自的消息、费用、打工模型互不串；切换时重新订阅对应任务', async () => {
    routes['GET /api/tasks'] = () => [TASK, TASK_B];
    routes['GET /api/tasks/t_def67890'] = () => ({ task: TASK_B, events: eventsB() });
    mount();

    fireEvent.click((await screen.findAllByText('给项目加 NOTES'))[0]);
    await screen.findByText('请创建笔记文件');
    expect(screen.getByText(/主 \$0\.0131 · 工 \$0\.0015/)).toBeTruthy();
    expect(wrkBtn().textContent).toContain('Cheap');
    expect(wrkBtn().textContent).not.toContain('Cheap2');

    fireEvent.click(screen.getByText('梳理登录流程', { selector: 'span' }));
    await screen.findByText('B任务的需求：梳理登录');
    expect(screen.queryByText('请创建笔记文件')).toBeNull();
    expect(screen.queryByText('我来派工')).toBeNull();
    expect(screen.getByText(/主 \$0\.50 · 工 \$0\.0500/)).toBeTruthy();
    expect(wrkBtn().textContent).toContain('Cheap2');

    // 订阅切到了 B，并带着 B 自己的 seq
    const ws = FakeWS.instances[0];
    const last = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(last).toEqual({ subscribe: 't_def67890', since: 2 });

    // A 的迟到事件即使被收到，也不会出现在 B 的页面上
    ws.push({ taskId: TASK.id, seq: 99, ts: 0, event: { t: 'assistant_end', scope: 'supervisor', text: 'A任务迟到的消息' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('A任务迟到的消息')).toBeNull();

    // 切回 A：内容回到 A，B 的内容消失
    fireEvent.click(screen.getAllByText('给项目加 NOTES', { selector: 'span' })[0]);
    await screen.findByText('请创建笔记文件');
    expect(screen.queryByText('B任务的需求：梳理登录')).toBeNull();
    expect(screen.queryByText('B任务的回复')).toBeNull();
    expect(JSON.parse(ws.sent[ws.sent.length - 1]).subscribe).toBe('t_abc12345');
  });
});

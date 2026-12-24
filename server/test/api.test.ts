import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';
import type { StoredEvent, UiEvent } from '../src/types.js';
import { waitFor } from './engineEnv.js';
import { useTempHome } from './helpers.js';

const FULL_KEY = 'sk-this-is-a-very-secret-key-123456';
const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' });

describe('HTTP / WebSocket 接口（3.1、3.2）', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-api-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  async function boot() {
    svc = await Services.create();
    app = await buildApp(svc);
    await app.ready();
  }
  async function fauxModel(name: string, model: string, replies: string[] = ['好的']) {
    const h = fauxProvider({ provider: name, models: [{ id: model, name: model, reasoning: false }] });
    svc.models.runtime.registerNativeProvider(h.provider);
    await svc.models.runtime.setRuntimeApiKey(name, 'faux-key-123456');
    h.setResponses(replies.map((r) => fauxAssistantMessage(r)));
    return h;
  }
  const json = (res: { payload: string }) => JSON.parse(res.payload);

  beforeEach(async () => {
    home = useTempHome();
    await boot();
  });
  afterEach(async () => {
    await app.close();
    await svc.shutdown();
    home.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('密钥：保存后只返回掩码，任何接口都找不到完整 key；删除后恢复', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/providers/deepseek/key', payload: { key: FULL_KEY } })).statusCode).toBe(204);
    const bodies: string[] = [];
    for (const url of ['/api/providers', '/api/settings', '/api/models?provider=deepseek', '/api/custom-providers', '/api/tasks']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      bodies.push(res.payload);
    }
    expect(bodies.join('\n')).not.toContain(FULL_KEY);
    const ds = json(await app.inject({ method: 'GET', url: '/api/providers' })).find((p: { id: string }) => p.id === 'deepseek');
    expect(ds).toMatchObject({ hasKey: true, keyMask: 'sk-…3456', custom: false });
    const models = json(await app.inject({ method: 'GET', url: '/api/models?provider=deepseek' }));
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m: { hasAuth: boolean }) => m.hasAuth)).toBe(true);

    expect((await app.inject({ method: 'DELETE', url: '/api/providers/deepseek/key' })).statusCode).toBe(204);
    const ds2 = json(await app.inject({ method: 'GET', url: '/api/providers' })).find((p: { id: string }) => p.id === 'deepseek');
    expect(ds2).toMatchObject({ hasKey: false, keyMask: null });
    expect(json(await app.inject({ method: 'GET', url: '/api/models?provider=deepseek' })).every((m: { hasAuth: boolean }) => !m.hasAuth)).toBe(true);
  });

  it('密钥：未知 provider 返回 404，非法 key 返回 400', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/providers/nope/key', payload: { key: FULL_KEY } })).statusCode).toBe(404);
    const r = await app.inject({ method: 'PUT', url: '/api/providers/deepseek/key', payload: { key: 'has space' } });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toContain('空白');
    expect((await app.inject({ method: 'PUT', url: '/api/providers/deepseek/key', payload: { key: 123 } })).statusCode).toBe(400);
  });

  it('设置：保存后整个服务重启，设置和密钥都还在，无需重填（R1.6）', async () => {
    await app.inject({ method: 'PUT', url: '/api/providers/deepseek/key', payload: { key: FULL_KEY } });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { supervisor: ref('anthropic', 'claude-opus-5-5'), worker: ref('deepseek', 'deepseek-flash'), checkCommand: 'npm test', maxConcurrentTasks: 2 },
    });
    expect(put.statusCode).toBe(200);
    await app.close();
    await svc.shutdown();

    await boot(); // 相当于关掉应用再启动
    const s = json(await app.inject({ method: 'GET', url: '/api/settings' }));
    expect(s).toMatchObject({ worker: ref('deepseek', 'deepseek-flash'), checkCommand: 'npm test', maxConcurrentTasks: 2 });
    expect(s.supervisor).toEqual(ref('anthropic', 'claude-opus-5-5'));
    const models = json(await app.inject({ method: 'GET', url: '/api/models?provider=deepseek' }));
    expect(models.every((m: { hasAuth: boolean }) => m.hasAuth)).toBe(true);
  });

  it('设置：非法值返回 400 和中文原因', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxConcurrentTasks: 99 } });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toContain('maxConcurrentTasks');
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: [1, 2] })).statusCode).toBe(400);
    // 非 JSON 的请求体一律拒绝（400 或 415 都表示被拒）
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { 'content-type': 'text/plain' }, payload: 'x' })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('设置：调整全局工人上限立即唤醒已排队的其他任务', async () => {
    const update = (maxTotalWorkers: number) =>
      app.inject({ method: 'PUT', url: '/api/settings', payload: { maxTotalWorkers } });
    expect((await update(1)).statusCode).toBe(200);
    const a = svc.workerPool.forTask('a', home.dir);
    const b = svc.workerPool.forTask('b', home.dir);
    await a.acquire();
    const events: string[] = [];
    const waiting = b.acquire(undefined, (reason) => events.push(reason));
    expect(events).toEqual(['capacity']);
    expect(json(await update(2))).toMatchObject({ maxParallelWorkers: 6, maxTotalWorkers: 2 });
    await expect(waiting).resolves.toBe(true);
    a.release();
    b.release();
  });

  it('设置：只改部分字段时不会清空自定义 provider（界面保留供应商）', async () => {
    const cp = {
      id: 'keep-me',
      name: '保留的供应商',
      baseUrl: 'https://example.invalid/v1',
      api: 'openai-completions',
      models: [{ id: 'km', name: 'KM', reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
    };
    expect((await app.inject({ method: 'POST', url: '/api/custom-providers', payload: cp })).statusCode).toBe(201);
    // 模拟演示脚本：只传班头/工人，不传 customProviders
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { supervisor: ref('anthropic', 'claude-opus-5-5'), worker: ref('deepseek', 'deepseek-flash') },
    });
    expect(put.statusCode).toBe(200);
    const s = json(await app.inject({ method: 'GET', url: '/api/settings' }));
    expect(s.customProviders.map((p: { id: string }) => p.id)).toContain('keep-me');
    expect(s.supervisor).toEqual(ref('anthropic', 'claude-opus-5-5'));
    // 显式传空数组仍然可以清空
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...s, customProviders: [] } })).statusCode).toBe(200);
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).customProviders).toEqual([]);
  });

  it('自定义 provider：增、查、模型可见、重名被拒、删除时一并删除密钥', async () => {
    const cpKeep = {
      id: 'keep-me',
      name: '保留的供应商',
      baseUrl: 'https://example.invalid/v1',
      api: 'openai-completions',
      models: [{ id: 'km', name: 'KM', reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
    };
    expect((await app.inject({ method: 'POST', url: '/api/custom-providers', payload: cpKeep })).statusCode).toBe(201);
    // 模拟演示脚本：只传班头/工人，不传 customProviders，供应商不能被清空
    const putPartial = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { supervisor: ref('anthropic', 'claude-opus-5-5'), worker: ref('deepseek', 'deepseek-flash') },
    });
    expect(putPartial.statusCode).toBe(200);
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).customProviders.map((p: { id: string }) => p.id)).toContain('keep-me');

    const cp = {
      id: 'my-relay',
      name: '中转站',
      baseUrl: 'https://example.invalid/v1',
      api: 'openai-completions',
      models: [{ id: 'rm', name: 'RM', reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
    };
    expect((await app.inject({ method: 'POST', url: '/api/custom-providers', payload: cp })).statusCode).toBe(201);
    expect((await app.inject({ method: 'PUT', url: '/api/providers/my-relay/key', payload: { key: FULL_KEY } })).statusCode).toBe(204);
    const m = json(await app.inject({ method: 'GET', url: '/api/models?provider=my-relay' }));
    expect(m[0]).toMatchObject({ id: 'rm', hasAuth: true });
    expect(json(await app.inject({ method: 'GET', url: '/api/providers' })).find((p: { id: string }) => p.id === 'my-relay').custom).toBe(true);
    const dup = await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...cp, id: 'deepseek' } });
    expect(dup.statusCode).toBe(400);
    expect(json(dup).error).toContain('重名');
    expect((await app.inject({ method: 'DELETE', url: '/api/custom-providers/my-relay' })).statusCode).toBe(204);
    expect(json(await app.inject({ method: 'GET', url: '/api/models?provider=my-relay' }))).toEqual([]);
    expect(await svc.secrets.get('my-relay')).toBeNull();
    expect((await app.inject({ method: 'DELETE', url: '/api/custom-providers/my-relay' })).statusCode).toBe(404);
  });

  it('创建任务：非法路径 400；没选模型 400；模型快照与请求一致，之后改全局设置不影响（R2.3）', async () => {
    await fauxModel('faux-sup', 's1');
    await fauxModel('faux-wrk', 'w1');
    await fauxModel('faux-wrk2', 'w2');

    const noModel = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: newProject() } });
    expect(noModel.statusCode).toBe(400);
    expect(json(noModel).error).toContain('班头');

    const badPath = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: 'x', projectPath: path.join(os.tmpdir(), 'cb-definitely-missing-dir'), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') },
    });
    expect(badPath.statusCode).toBe(400);
    expect(json(badPath).error).toContain('不存在');
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).payload).toBe('[]');

    const noKey = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('deepseek', 'deepseek-flash') },
    });
    expect(noKey.statusCode).toBe(400);
    expect(json(noKey).error).toContain('还没有配置密钥');

    const created = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') },
    });
    expect(created.statusCode).toBe(201);
    const task = json(created);
    expect(task.models).toEqual({ supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await svc.manager.get(task.id)!.whenIdle();

    await app.inject({ method: 'PUT', url: '/api/settings', payload: { supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk2', 'w2') } });
    const again = json(await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` }));
    expect(again.task.models.worker).toEqual(ref('faux-wrk', 'w1'));
    expect(again.events.length).toBeGreaterThan(0);
    expect(again.events[0].seq).toBe(1);

    // 只在请求里没带模型时才使用全局设置
    const viaDefault = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '再来一个', projectPath: newProject() } });
    expect(viaDefault.statusCode).toBe(201);
    expect(json(viaDefault).models.worker).toEqual(ref('faux-wrk2', 'w2'));
  });

  it('任务操作：未知或格式不对的 id 返回 404；改模型、发消息、删除', async () => {
    await fauxModel('faux-sup', 's1', ['第一轮', '第二轮']);
    await fauxModel('faux-wrk', 'w1');
    await fauxModel('faux-wrk2', 'w2');
    for (const url of ['/api/tasks/t_nonexist1', '/api/tasks/..%2F..%2Fetc']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: 'POST', url: '/api/tasks/t_nonexist1/messages', payload: { text: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/t_nonexist1/abort' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/tasks/t_nonexist1' })).statusCode).toBe(404);

    const t = json(
      await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } }),
    );
    const runner = svc.manager.get(t.id)!;
    await runner.whenIdle();

    const patched = await app.inject({ method: 'PATCH', url: `/api/tasks/${t.id}/models`, payload: { worker: ref('faux-wrk2', 'w2') } });
    expect(patched.statusCode).toBe(200);
    expect(json(patched).models.worker).toEqual(ref('faux-wrk2', 'w2'));
    expect((await app.inject({ method: 'PATCH', url: `/api/tasks/${t.id}/models`, payload: { worker: ref('nope', 'x') } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/messages`, payload: { text: '' } })).statusCode).toBe(400);

    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/messages`, payload: { text: '继续' } })).statusCode).toBe(202);
    await runner.whenIdle();
    const evs = json(await app.inject({ method: 'GET', url: `/api/tasks/${t.id}` })).events as StoredEvent[];
    expect(evs.filter((e) => e.event.t === 'user').map((e) => (e.event as { text: string }).text)).toEqual(['你好', '继续']);

    expect((await app.inject({ method: 'DELETE', url: `/api/tasks/${t.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${t.id}` })).statusCode).toBe(404);
    expect(json(await app.inject({ method: 'GET', url: '/api/tasks' }))).toEqual([]);
  });

  it('浏览器操作记录：记下模型说的这一步要干什么（截到 120 字），接手 / 交还也记；不认识的种类拒收', async () => {
    await fauxModel('faux-sup', 's1');
    await fauxModel('faux-wrk', 'w1');
    const t = json(
      await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } }),
    );
    await svc.manager.get(t.id)!.whenIdle();
    const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/tasks/${t.id}/browser-actions`, payload });
    expect((await post({ kind: 'click', detail: '点击了 [3] button 「发布文章」', url: 'https://mp.example.com/', intent: `打开发布弹窗${'。'.repeat(200)}`, sender: 'agent' })).statusCode).toBe(200);
    expect((await post({ kind: 'takeover', detail: '接手了浏览器，班头和工人先停下', url: '', sender: 'user', actor: '你' })).statusCode).toBe(200);
    expect((await post({ kind: 'teleport', detail: 'x', url: '' })).statusCode).toBe(400);
    const evs = json(await app.inject({ method: 'GET', url: `/api/tasks/${t.id}` })).events as StoredEvent[];
    const steps = evs.map((e) => e.event).filter((e): e is Extract<UiEvent, { t: 'browser_action' }> => e.t === 'browser_action');
    expect(steps.map((e) => e.kind)).toEqual(['click', 'takeover']);
    const click = steps[0];
    expect(click.intent?.startsWith('打开发布弹窗')).toBe(true);
    expect(click.intent).toHaveLength(120);
    expect(steps[1].intent).toBeUndefined();
  });

  it('安全：非本机的 Host 或 Origin 被拒绝，本应用自己的来源放行', async () => {
    const get = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/settings', headers });
    expect((await get({ host: 'evil.example.com' })).statusCode).toBe(403);
    expect((await get({ host: 'localhost:3737', origin: 'http://evil.example.com' })).statusCode).toBe(403);
    expect((await get({ host: 'localhost:3737', origin: 'null' })).statusCode).toBe(403);
    // 同源：桌面版和生产模式（页面由服务自己托管）
    expect((await get({ host: '127.0.0.1:3737', origin: 'http://127.0.0.1:3737' })).statusCode).toBe(200);
    // 开发模式：vite 代理不改 Host，页面 5173 → 代理 5173，仍然同源
    expect((await get({ host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' })).statusCode).toBe(200);
    expect((await get({ host: '[::1]:3737' })).statusCode).toBe(200);
    // WebSocket 同样受限
    await expect(app.injectWS('/ws', { headers: { host: 'localhost:3737', origin: 'http://evil.example.com' } })).rejects.toThrow(/403/);
    await expect(app.injectWS('/ws', { headers: { host: 'evil.example.com' } })).rejects.toThrow(/403/);
  });

  it('安全：本机别的端口上的页面不能调接口，也不能连 WebSocket 读事件', async () => {
    const get = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/tasks', headers });
    // 同主机不同端口：例如别的项目的开发服务器、打工模型起的页面
    expect((await get({ host: '127.0.0.1:3737', origin: 'http://127.0.0.1:8080' })).statusCode).toBe(403);
    expect((await get({ host: '127.0.0.1:3737', origin: 'http://localhost:5173' })).statusCode).toBe(403);
    // 主机名写法不同也不算同源（localhost 和 127.0.0.1 是两个来源）
    expect((await get({ host: '127.0.0.1:3737', origin: 'http://localhost:3737' })).statusCode).toBe(403);
    // https 来源不是本应用（本应用只走 http）
    expect((await get({ host: '127.0.0.1:3737', origin: 'https://127.0.0.1:3737' })).statusCode).toBe(403);
    await expect(app.injectWS('/ws', { headers: { host: '127.0.0.1:3737', origin: 'http://127.0.0.1:8080' } })).rejects.toThrow(/403/);
    // 不带 Origin 的跨站请求（no-cors GET、<img>、链接跳转）靠 Sec-Fetch-Site 拦
    expect((await get({ host: '127.0.0.1:3737', 'sec-fetch-site': 'same-site' })).statusCode).toBe(403);
    expect((await get({ host: '127.0.0.1:3737', 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await get({ host: '127.0.0.1:3737', 'sec-fetch-site': 'same-origin' })).statusCode).toBe(200);
    // 用户在地址栏直接打开（none）、脚本和测试（不带这两个头）照常可用
    expect((await get({ host: '127.0.0.1:3737', 'sec-fetch-site': 'none' })).statusCode).toBe(200);
    expect((await get({ host: '127.0.0.1:3737' })).statusCode).toBe(200);
  });

  it('第二轮接口：重命名/置顶/归档、权限模式、项目列表、记忆、改动、审批的参数校验', async () => {
    await fauxModel('faux-sup', 's1', ['你好']);
    await fauxModel('faux-wrk', 'w1');
    const proj = newProject();
    const created = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '做点事', projectPath: proj, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'ask' } });
    expect(created.statusCode).toBe(201);
    const t = json(created);
    expect(t.permissionMode).toBe('ask');
    await svc.manager.get(t.id)!.whenIdle();
    // 创建任务时选的权限模式被记住，作为新任务的默认值
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).permissionMode).toBe('ask');

    const p1 = await app.inject({ method: 'PATCH', url: '/api/tasks/' + t.id, payload: { title: '  新标题  ', pinned: true, archived: true, unread: false, permissionMode: 'full' } });
    expect(p1.statusCode).toBe(200);
    expect(json(p1)).toMatchObject({ title: '新标题', titleEdited: true, pinned: true, archived: true, unread: false, permissionMode: 'full' });
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).permissionMode).toBe('full');
    for (const bad of [{ title: '' }, { title: 'x'.repeat(81) }, { pinned: 'yes' }, { permissionMode: 'root' }]) {
      expect((await app.inject({ method: 'PATCH', url: '/api/tasks/' + t.id, payload: bad })).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await app.inject({ method: 'PATCH', url: '/api/tasks/t_nonexist1', payload: { title: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: proj, permissionMode: 'root' } })).statusCode).toBe(400);

    const projects = json(await app.inject({ method: 'GET', url: '/api/projects' }));
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ exists: true, isGit: false, taskCount: 1 });
    expect((await app.inject({ method: 'POST', url: '/api/projects', payload: { path: path.join(proj, 'nope') } })).statusCode).toBe(400);

    expect((await app.inject({ method: 'PUT', url: '/api/memory', payload: { path: proj, text: '- 测试命令是 pnpm test' } })).statusCode).toBe(200);
    expect(json(await app.inject({ method: 'GET', url: '/api/memory?path=' + encodeURIComponent(proj) })).text.trim()).toBe('- 测试命令是 pnpm test');
    expect(json(await app.inject({ method: 'GET', url: '/api/memory' }))).toHaveLength(1);
    expect((await app.inject({ method: 'PUT', url: '/api/memory', payload: { path: proj, text: 'x'.repeat(9000) } })).statusCode).toBe(400);

    const ch = json(await app.inject({ method: 'GET', url: '/api/tasks/' + t.id + '/changes' }));
    expect(ch.available).toBe(false); // 非 git 目录
    expect((await app.inject({ method: 'POST', url: '/api/tasks/' + t.id + '/merge' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/' + t.id + '/approvals/a_nope', payload: { decision: 'allow' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/' + t.id + '/approvals/a_nope', payload: { decision: 'maybe' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/' + t.id + '/memory/m_nope', payload: { accept: true } })).statusCode).toBe(400);
    const detail = json(await app.inject({ method: 'GET', url: '/api/tasks/' + t.id }));
    expect(detail.pendingApprovals).toEqual([]);
    expect(detail.context).not.toBeUndefined();
    const comp = await app.inject({ method: 'POST', url: '/api/tasks/' + t.id + '/compact' });
    expect(comp.statusCode).toBe(400); // 对话只有一轮，没有可压缩的内容
    expect(json(comp).error).toContain('对话还很短');

    // 干活模式：带队 / 单干，随任务存、也被记住当默认；乱传一律 400
    // （放最后：会新建一个项目，别搅了上面「项目列表」的断言）
    const proj2 = newProject();
    const solo = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: '小改动', projectPath: proj2, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), mode: 'solo' },
    });
    expect(solo.statusCode).toBe(201);
    const soloTask = json(solo);
    expect(soloTask.mode).toBe('solo');
    await svc.manager.get(soloTask.id)!.whenIdle();
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).mode).toBe('solo');
    // 单干 ↔ 带队随时能切（下次建会话生效）
    expect(json(await app.inject({ method: 'PATCH', url: '/api/tasks/' + soloTask.id, payload: { mode: 'crew' } })).mode).toBe('crew');
    for (const badMode of ['Crew', 'auto', 1]) {
      expect(
        (await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: proj2, mode: badMode } })).statusCode,
        String(badMode),
      ).toBe(400);
    }
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...json(await app.inject({ method: 'GET', url: '/api/settings' })), mode: 'crew' } });
  });
  async function openWs() {
    const ws = await app.injectWS('/ws', { headers: { host: 'localhost:5173', origin: 'http://localhost:5173' } });
    const msgs: Array<StoredEvent & { error?: string }> = [];
    ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
    return { ws, msgs };
  }

  it('WebSocket：只收到订阅任务的事件；重连带 since 只补发缺的；实时事件不重复、seq 连续', async () => {
    await fauxModel('faux-sup-a', 'sa', ['A的回复', 'A的第二轮']);
    await fauxModel('faux-sup-b', 'sb', ['B的回复']);
    await fauxModel('faux-wrk', 'w1');
    const a = json(await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '任务A', projectPath: newProject(), supervisor: ref('faux-sup-a', 'sa'), worker: ref('faux-wrk', 'w1') } }));
    const b = json(await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '任务B', projectPath: newProject(), supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk', 'w1') } }));
    await Promise.all([svc.manager.get(a.id)!.whenIdle(), svc.manager.get(b.id)!.whenIdle()]);
    const stored = await svc.store.readEvents(a.id, 0);

    // 1) 订阅 A，从头补发，只含 A 的事件
    const c1 = await openWs();
    c1.ws.send(JSON.stringify({ subscribe: a.id }));
    await waitFor(() => c1.msgs.length >= stored.length, 5000, '补发 A 的全部事件');
    await new Promise((r) => setTimeout(r, 150));
    expect(c1.msgs.length).toBe(stored.length);
    expect(c1.msgs.every((m) => m.taskId === a.id)).toBe(true);
    expect(JSON.stringify(c1.msgs)).not.toContain('B的回复');
    expect(c1.msgs.map((m) => m.seq)).toEqual(stored.map((e) => e.seq));

    // 2) 重连带 since，只补发缺的两条
    const c2 = await openWs();
    expect(stored.length).toBeGreaterThan(4);
    const since = stored[stored.length - 4].seq; // since 本身不会重发，所以应补发最后 3 条
    c2.ws.send(JSON.stringify({ subscribe: a.id, since }));
    await waitFor(() => c2.msgs.length >= 3, 5000, '补发尾部事件');
    await new Promise((r) => setTimeout(r, 150));
    expect(c2.msgs.map((m) => m.seq)).toEqual(stored.slice(-3).map((e) => e.seq));

    // 3) 已订阅的连接继续收到实时事件，seq 连续且不重复；订阅 B 的连接收不到
    const c3 = await openWs();
    c3.ws.send(JSON.stringify({ subscribe: b.id, since: 10_000 }));
    const lastSeq = stored[stored.length - 1].seq;
    await app.inject({ method: 'POST', url: `/api/tasks/${a.id}/messages`, payload: { text: '继续' } });
    await svc.manager.get(a.id)!.whenIdle();
    await waitFor(() => c1.msgs.some((m) => m.seq > lastSeq && m.event.t === 'assistant_end'), 5000, '实时收到 A 的新事件');
    await new Promise((r) => setTimeout(r, 150));
    const live = c1.msgs.filter((m) => m.seq > lastSeq).map((m) => m.seq);
    expect(live[0]).toBe(lastSeq + 1);
    expect(new Set(live).size).toBe(live.length);
    expect(live).toEqual(live.map((_, i) => lastSeq + 1 + i));
    expect(c3.msgs).toEqual([]);

    // 4) 订阅不存在的任务得到错误提示
    c3.ws.send(JSON.stringify({ subscribe: 't_doesnotexist' }));
    await waitFor(() => c3.msgs.length > 0, 3000, '收到错误提示');
    expect(c3.msgs[0].error).toContain('没有这个任务');
    for (const c of [c1, c2, c3]) c.ws.terminate();
  });

  it('自定义 provider 可以连同 API Key 一起保存，之后能改 baseUrl 且留空不清 key', async () => {
    const base = {
      id: 'relay-x',
      name: '中转站X',
      baseUrl: 'https://relay.example.invalid/v1',
      api: 'openai-completions' as const,
      models: [{ id: 'mx', name: 'MX', reasoning: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
      apiKey: 'sk-relay-x-abcdefgh',
    };
    // 1) 首次创建：baseUrl 和 key 一起提交
    const r1 = await app.inject({ method: 'POST', url: '/api/custom-providers', payload: base });
    expect(r1.statusCode).toBe(201);
    // 列表里能看到这个 provider 且有密钥（只显示掩码）
    const list1 = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; hasKey: boolean; keyMask: string | null }>;
    const px1 = list1.find((x) => x.id === 'relay-x')!;
    expect(px1.hasKey).toBe(true);
    expect(px1.keyMask).toBe('sk-…efgh');
    // 完整 key 不能出现在任何接口响应里
    expect((await app.inject({ method: 'GET', url: '/api/providers' })).payload).not.toContain('sk-relay-x-abcdefgh');

    // 2) 改 baseUrl，不传 apiKey → key 必须保留
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/custom-providers',
      payload: { ...base, baseUrl: 'https://relay2.example.invalid/v1', apiKey: undefined },
    });
    expect(r2.statusCode).toBe(201);
    const settings2 = JSON.parse((await app.inject({ method: 'GET', url: '/api/settings' })).payload) as { customProviders: Array<{ id: string; baseUrl: string }> };
    expect(settings2.customProviders.find((x) => x.id === 'relay-x')!.baseUrl).toBe('https://relay2.example.invalid/v1');
    const list2 = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; hasKey: boolean }>;
    expect(list2.find((x) => x.id === 'relay-x')!.hasKey).toBe(true);

    // 3) 传空字符串 apiKey → 也不清（留空=不改）
    await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...base, apiKey: '   ' } });
    const list3 = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; hasKey: boolean }>;
    expect(list3.find((x) => x.id === 'relay-x')!.hasKey).toBe(true);

    // 4) 传新 key → 替换
    await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...base, apiKey: 'sk-relay-x-NEWKEY99' } });
    const list4 = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; keyMask: string | null }>;
    expect(list4.find((x) => x.id === 'relay-x')!.keyMask).toBe('sk-…EY99');
    // 旧 key 已经不在响应里
    expect((await app.inject({ method: 'GET', url: '/api/providers' })).payload).not.toContain('efgh');

    // 5) apiKey 不是字符串 → 400
    const r5 = await app.inject({ method: 'POST', url: '/api/custom-providers', payload: { ...base, apiKey: 123 } });
    expect(r5.statusCode).toBe(400);
    expect(JSON.parse(r5.payload).error).toContain('apiKey');
  });

  it('自定义 provider 不传 apiKey 时也能创建（之后再补填）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/custom-providers',
      payload: {
        id: 'relay-y',
        name: '中转站Y',
        baseUrl: 'https://relay-y.example.invalid/v1',
        api: 'openai-completions',
        models: [{ id: 'my', name: 'MY', reasoning: false, contextWindow: 64000, maxTokens: 4096, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
      },
    });
    expect(r.statusCode).toBe(201);
    const list = JSON.parse((await app.inject({ method: 'GET', url: '/api/providers' })).payload) as Array<{ id: string; hasKey: boolean }>;
    expect(list.find((x) => x.id === 'relay-y')!.hasKey).toBe(false);
  });
});

import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { SecretsError } from '../storage/secretsStore.js';
import { SettingsError, validateCustomProvider, validateModelRefStrict } from '../storage/settingsStore.js';
import type { Services } from '../services.js';
import type { StoredEvent } from '../types.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (m: string) => new HttpError(404, m);

function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('请求体必须是 JSON 对象');
  return v as Record<string, unknown>;
}
function reqString(v: unknown, label: string, max: number): string {
  if (typeof v !== 'string' || v.trim() === '') throw bad(`${label}不能为空`);
  if (v.length > max) throw bad(`${label}太长（最多 ${max} 个字符）`);
  return v;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}
function originHostname(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function toHttp(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('同一目录同时只能运行一个任务') || msg.includes('正在排队')) return new HttpError(409, msg);
  return bad(msg.slice(0, 500));
}

export async function buildApp(svc: Services, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ? { level: 'info' } : false, bodyLimit: 1024 * 1024 });
  await app.register(websocket);

  // 只接受发往本机的请求，且来源页面也必须是本机：防止别的网站通过浏览器操作本地服务（DNS rebinding / CSRF）
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!LOCAL_HOSTS.has(hostnameOf(host))) return reply.code(403).send({ error: '只允许通过 localhost 访问' });
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin !== 'null') {
      const oh = originHostname(origin);
      if (!oh || !LOCAL_HOSTS.has(oh === '::1' ? '[::1]' : oh)) return reply.code(403).send({ error: '不允许的来源' });
    } else if (origin === 'null') {
      return reply.code(403).send({ error: '不允许的来源' });
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof SettingsError || err instanceof SecretsError) return reply.code(400).send({ error: err.message });
    const status = err.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: status === 415 ? '请求必须是 JSON' : '请求格式不对' });
    }
    app.log.error({ msg: err.message }, '未处理的错误'); // 不记录请求头和请求体，避免泄露密钥
    return reply.code(500).send({ error: '服务器内部错误' });
  });

  // ------------------------------------------------------------ 模型与设置
  app.get('/api/models', async (req) => {
    const q = req.query as { provider?: string };
    return svc.models.listModels(typeof q.provider === 'string' && q.provider ? q.provider : undefined);
  });

  app.get('/api/settings', async () => svc.settings);
  app.put('/api/settings', async (req) => svc.saveSettings(asObject(req.body)));

  app.get('/api/providers', async () => svc.listProviders());

  app.put('/api/providers/:id/key', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.models.listProviders().some((p) => p.id === id)) throw notFound('没有这个 provider');
    await svc.setKey(id, asObject(req.body).key);
    return reply.code(204).send();
  });
  app.delete('/api/providers/:id/key', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.models.listProviders().some((p) => p.id === id)) throw notFound('没有这个 provider');
    await svc.deleteKey(id);
    return reply.code(204).send();
  });

  app.get('/api/custom-providers', async () => svc.settings.customProviders);
  app.post('/api/custom-providers', async (req, reply) => {
    const cp = validateCustomProvider(asObject(req.body), svc.models.builtinProviderIds());
    const others = svc.settings.customProviders.filter((p) => p.id !== cp.id);
    await svc.saveSettings({ ...svc.settings, customProviders: [...others, cp] });
    return reply.code(201).send(cp);
  });
  app.delete('/api/custom-providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.settings.customProviders.some((p) => p.id === id)) throw notFound('没有这个自定义 provider');
    await svc.saveSettings({ ...svc.settings, customProviders: svc.settings.customProviders.filter((p) => p.id !== id) });
    await svc.deleteKey(id).catch(() => undefined);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ 任务
  app.get('/api/tasks', async () => svc.manager.list());

  app.post('/api/tasks', async (req, reply) => {
    const body = asObject(req.body);
    const prompt = reqString(body.prompt, '需求', 20000);
    const projectPath = reqString(body.projectPath, '项目路径', 1000);
    const supervisor = body.supervisor !== undefined && body.supervisor !== null ? validateModelRefStrict(body.supervisor, '主模型') : svc.settings.supervisor;
    const worker = body.worker !== undefined && body.worker !== null ? validateModelRefStrict(body.worker, '打工模型') : svc.settings.worker;
    if (!supervisor) throw bad('请先选择主模型');
    if (!worker) throw bad('请先选择打工模型');
    try {
      const runner = await svc.manager.create({ prompt, projectPath, supervisor, worker });
      return reply.code(201).send(runner.task);
    } catch (e) {
      throw toHttp(e);
    }
  });

  const runnerOf = (id: string) => {
    const r = svc.manager.get(id);
    if (!r) throw notFound('没有这个任务');
    return r;
  };

  app.get('/api/tasks/:id', async (req) => {
    const { id } = req.params as { id: string };
    const r = runnerOf(id);
    return { task: r.task, events: await svc.store.readEvents(id, 0) };
  });

  app.post('/api/tasks/:id/messages', async (req, reply) => {
    const r = runnerOf((req.params as { id: string }).id);
    const text = reqString(asObject(req.body).text, '消息', 20000);
    try {
      await r.send(text);
    } catch (e) {
      throw toHttp(e);
    }
    return reply.code(202).send({ ok: true });
  });

  app.patch('/api/tasks/:id/models', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    const patch: Parameters<typeof r.setModels>[0] = {};
    if (body.supervisor !== undefined) patch.supervisor = validateModelRefStrict(body.supervisor, '主模型');
    if (body.worker !== undefined) patch.worker = validateModelRefStrict(body.worker, '打工模型');
    try {
      await r.setModels(patch);
    } catch (e) {
      throw toHttp(e);
    }
    return r.task;
  });

  app.post('/api/tasks/:id/abort', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    await r.abort();
    return r.task;
  });

  app.delete('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    runnerOf(id);
    const q = req.query as { removeWorktree?: string };
    await svc.manager.remove(id, q.removeWorktree === 'true');
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ WebSocket
  app.get('/ws', { websocket: true }, (socket) => {
    const subs = new Map<string, () => void>();
    const send = (obj: unknown) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(obj));
    };

    async function subscribe(taskId: string, since: number) {
      subs.get(taskId)?.();
      let lastSent = since;
      let replaying = true;
      const buffer: StoredEvent[] = [];
      const deliver = (e: StoredEvent) => {
        if (e.seq > lastSent) {
          lastSent = e.seq;
          send(e);
        }
      };
      // 先订阅再读历史：期间到达的事件进缓冲，之后按 seq 去重
      const unsub = svc.hub.subscribe(taskId, (e) => (replaying ? buffer.push(e) : deliver(e)));
      subs.set(taskId, unsub);
      for (const e of await svc.store.readEvents(taskId, since)) deliver(e);
      replaying = false;
      for (const e of buffer) deliver(e);
    }

    socket.on('message', (raw: Buffer) => {
      let msg: Record<string, unknown>;
      try {
        msg = asObject(JSON.parse(raw.toString()));
      } catch {
        send({ error: '消息必须是 JSON 对象' });
        return;
      }
      if (typeof msg.subscribe === 'string') {
        const id = msg.subscribe;
        if (!svc.manager.get(id)) {
          send({ error: '没有这个任务', taskId: id });
          return;
        }
        const since = typeof msg.since === 'number' && Number.isInteger(msg.since) && msg.since >= 0 ? msg.since : 0;
        void subscribe(id, since).catch(() => send({ error: '订阅失败', taskId: id }));
      } else if (typeof msg.unsubscribe === 'string') {
        subs.get(msg.unsubscribe)?.();
        subs.delete(msg.unsubscribe);
      }
    });
    socket.on('close', () => {
      for (const u of subs.values()) u();
      subs.clear();
    });
  });

  return app;
}

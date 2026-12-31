import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { SecretsError } from '../storage/secretsStore.js';
import { GitError, taskChanges, uncommittedChanges } from '../engine/gitOps.js';
import { suggestCheckCommand } from '../engine/checkSuggest.js';
import { ProjectCheckError } from '../storage/projectStore.js';
import { MAX_BATCH_ORDERS } from '../engine/workGraph.js';
import { TaskBusyError } from '../engine/taskRunner.js';
import {
  SettingsError,
  validateCustomProvider,
  validateModelRefStrict,
  validatePermissionMode,
  validateProxy,
  validateTaskMode,
} from '../storage/settingsStore.js';
import { maskProxyUrl, publicSettings, resolveProxy, restoreProxyPassword, testConnectivity } from '../engine/network.js';
import { AttachmentError, MAX_ATTACHMENTS_PER_MESSAGE, MAX_OTHER_BYTES } from '../storage/attachmentStore.js';
import { isValidAttachmentId } from '../paths.js';
import type { Services } from '../services.js';
import { JobError } from '../engine/proactive.js';
import { JobDraftError } from '../engine/schedule.js';
import { FetchModelsError, fetchRemoteModels } from '../engine/fetchCustomModels.js';
import { listSystemFonts } from '../engine/fonts.js';
import { BROWSER_ACTION_KINDS, CUSTOM_API_TYPES } from '../types.js';
import type { BrowserActionKind, CustomApiType, StoredEvent } from '../types.js';

import { tr } from '../i18n.js';
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (m: string) => new HttpError(404, m);

/** 向上找 package.json 报版本号：装完新包先打 /api/health，能确认跑的是哪一版 */
function appVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      try {
        const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
        if (typeof version === 'string' && version) return version;
      } catch {
        // 读不动就继续往上找
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad(tr('请求体必须是 JSON 对象'));
  return v as Record<string, unknown>;
}
function reqString(v: unknown, label: string, max: number): string {
  if (typeof v !== 'string' || v.trim() === '') throw bad(tr('{label}不能为空', { label }));
  if (v.length > max) throw bad(tr('{label}太长（最多 {max} 个字符）', { label, max }));
  return v;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * 解析并校验 attachmentIds：最多 8 个、元素必须是合法 id、必须都在暂存或该任务里。
 * 返回去重后的 id 列表。
 */
function parseAttachmentIds(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad(tr('attachmentIds 必须是数组'));
  if (v.length > MAX_ATTACHMENTS_PER_MESSAGE) throw bad(tr('每条消息最多 {MAX_ATTACHMENTS_PER_MESSAGE} 个附件', { MAX_ATTACHMENTS_PER_MESSAGE }));
  const out: string[] = [];
  for (const x of v) {
    if (!isValidAttachmentId(x)) throw bad(tr('附件 id 格式不对'));
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/**
 * 有图片但主模型不支持看图时直接 400——绝不悄悄把图片丢掉。
 * 必须在创建任务之前调用，失败时不会留下任务，也不会把附件移出暂存目录。
 */
async function assertImagesSupported(
  svc: Services,
  supervisor: { provider: string; modelId: string },
  attachmentIds: string[],
): Promise<void> {
  if (attachmentIds.length === 0) return;
  let hasImage = false;
  for (const id of attachmentIds) {
    const meta = await svc.attachments.getFromStaging(id);
    if (meta?.kind === 'image') {
      hasImage = true;
      break;
    }
  }
  if (!hasImage) return;
  if (!svc.models.modelAcceptsImages(supervisor)) {
    throw bad(tr('当前班头没有勾选「支持看图」，不能发送图片。请换一个能看图的模型，或在设置里勾选。'));
  }
}

function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}
/**
 * 来源必须和请求发往的地址完全一致（协议 http、主机、端口都算）。
 *
 * 只看主机名不够：本机任何端口上的页面（别的项目的开发服务器、打工模型起的页面、
 * 内置浏览器截图时打开的页面）都会被当成本应用，而 WebSocket 不受跨域限制，能读到对话和代码。
 * 开发时 vite 代理不改 Host（见 web/vite.config.ts），页面 5173 发到 5173，同样满足这条。
 */
export function isSameOrigin(origin: string, hostHeader: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  if (!LOCAL_HOSTS.has(u.hostname.toLowerCase())) return false;
  return u.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

/** 浏览器给每个请求都带 Sec-Fetch-Site；不带 Origin 的跨站请求（no-cors GET、链接跳转）靠它拦 */
function isCrossSiteFetch(v: string | string[] | undefined): boolean {
  const s = Array.isArray(v) ? v[0] : v;
  return s === 'cross-site' || s === 'same-site';
}

function toHttp(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof AttachmentError) return new HttpError(e.status, e.message);
  if (e instanceof TaskBusyError) return new HttpError(409, e.message);
  if (e instanceof GitError) return new HttpError(e.status, e.message);
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('正在排队')) return new HttpError(409, msg);
  return bad(msg.slice(0, 500));
}

/** 构建好的前端目录：环境变量优先，其次是仓库里的 web/dist。都没有就不托管页面（开发时由 vite 提供）。 */
export function resolveWebDir(): string | null {
  const fromEnv = process.env.CODINGBOT_WEB_DIR;
  if (fromEnv) return existsSync(path.join(fromEnv, 'index.html')) ? fromEnv : null;
  const repo = fileURLToPath(new URL('../../../web/dist', import.meta.url));
  return existsSync(path.join(repo, 'index.html')) ? repo : null;
}

// 页面只加载自己的脚本和样式；接口与 WebSocket 都是同源
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // blob: 是给本地缩略图用的：粘贴/选择的图片在发出去之前用 URL.createObjectURL 预览，
  // 不放行 blob: 的话附件卡片全是破图（用户反馈过）。
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export async function buildApp(svc: Services, opts: { logger?: boolean; webDir?: string | null } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ? { level: 'info' } : false, bodyLimit: 1024 * 1024 });
  await app.register(websocket);

  // 附件上传走原始字节：全局 bodyLimit 保持 1MB 不变，只给这条路由放宽。
  // parseAs: 'buffer' 拿到的就是完整字节，不需要 base64，也不会撑大 JSON。
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_OTHER_BYTES + 1024 },
    (_req, body, done) => done(null, body),
  );
  const webDir = opts.webDir === undefined ? resolveWebDir() : opts.webDir;
  if (webDir) {
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: '/',
      index: ['index.html'],
      setHeaders(res, filePath) {
        // 不同版本传进来的可能是原生响应（setHeader）或 Fastify 的 reply（header）
        const r = res as unknown as { setHeader?: (k: string, v: string) => void; header?: (k: string, v: string) => void };
        const set = (k: string, v: string) => (r.setHeader ? r.setHeader(k, v) : r.header?.(k, v));
        if (filePath.endsWith('.html')) {
          set('Content-Security-Policy', CSP);
          set('Cache-Control', 'no-cache');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          set('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }

  // 只接受发往本机的请求，且来源页面必须就是本应用自己：防止别的网站或本机别的端口上的页面
  // 通过浏览器操作本地服务（DNS rebinding / CSRF / 跨端口读 WebSocket）。
  // 没有 Origin 也没有 Sec-Fetch-Site 的是脚本、测试、桌面主进程，它们本来就有本机用户的全部权限。
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!LOCAL_HOSTS.has(hostnameOf(host))) return reply.code(403).send({ error: tr('只允许通过 localhost 访问') });
    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      if (!isSameOrigin(origin, host)) return reply.code(403).send({ error: tr('不允许的来源') });
      return;
    }
    const p = req.url;
    const guarded = p.startsWith('/api/') || p === '/ws' || p.startsWith('/ws?');
    if (guarded && isCrossSiteFetch(req.headers['sec-fetch-site'])) return reply.code(403).send({ error: tr('不允许的来源') });
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, ...(err.extra ?? {}) });
    if (err instanceof SettingsError || err instanceof SecretsError) return reply.code(400).send({ error: err.message });
    const status = err.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: status === 415 ? tr('请求必须是 JSON') : tr('请求格式不对') });
    }
    app.log.error({ msg: err.message }, '未处理的错误'); // 不记录请求头和请求体，避免泄露密钥
    return reply.code(500).send({ error: tr('服务器内部错误') });
  });

  // ------------------------------------------------------------ 模型与设置
  app.get('/api/models', async (req) => {
    const q = req.query as { provider?: string };
    return svc.models.listModels(typeof q.provider === 'string' && q.provider ? q.provider : undefined);
  });

  // 代理密码不出接口；界面原样存回时由 saveSettings 还原
  app.get('/api/settings', async () => publicSettings(svc.settings));
  app.put('/api/settings', async (req) => publicSettings(await svc.saveSettings(asObject(req.body))));

  app.get('/api/providers', async () => svc.listProviders());

  // 本机已安装的字体族：外观设置里的字体下拉用（取不到时返回空数组，界面退回手填）
  app.get('/api/fonts', async () => ({ fonts: await listSystemFonts() }));

  // ------------------------------------------------------------ 附件
  // 第一步：POST /api/attachments 上传原始字节，文件名放在 x-filename（URL 编码）。
  // 先落到暂存目录，创建任务 / 发消息时再按 attachmentIds 移进任务目录。
  app.post(
    '/api/attachments',
    { bodyLimit: MAX_OTHER_BYTES + 1024 },
    async (req, reply) => {
      const raw = req.headers['x-filename'];
      const filename = Array.isArray(raw) ? raw[0] : raw;
      if (typeof filename !== 'string' || filename.trim() === '') throw bad(tr('缺少文件名（请求头 x-filename）'));
      const body = req.body;
      if (!Buffer.isBuffer(body)) throw bad(tr('请求体必须是文件原始字节（Content-Type: application/octet-stream）'));
      try {
        const meta = await svc.attachments.saveToStaging(body, filename);
        return reply.code(201).send(meta);
      } catch (e) {
        throw toHttp(e);
      }
    },
  );

  app.put('/api/providers/:id/key', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.models.listProviders().some((p) => p.id === id)) throw notFound(tr('没有这个 provider'));
    await svc.setKey(id, asObject(req.body).key);
    return reply.code(204).send();
  });
  app.delete('/api/providers/:id/key', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.models.listProviders().some((p) => p.id === id)) throw notFound(tr('没有这个 provider'));
    await svc.deleteKey(id);
    return reply.code(204).send();
  });

  app.get('/api/custom-providers', async () => svc.settings.customProviders);
  app.post('/api/custom-providers/fetch-models', async (req) => {
    const body = asObject(req.body);
    const baseUrl = reqString(body.baseUrl, 'baseUrl', 500);
    const apiType = typeof body.api === 'string' && (CUSTOM_API_TYPES as readonly string[]).includes(body.api)
      ? (body.api as CustomApiType)
      : 'openai-completions';
    let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    if (!apiKey && providerId) {
      apiKey = (await svc.secrets.get(providerId)) ?? '';
    }
    try {
      const models = await fetchRemoteModels({ baseUrl, api: apiType, apiKey });
      return { models };
    } catch (e) {
      const status = e instanceof FetchModelsError ? e.status : 502;
      throw new HttpError(status, e instanceof Error ? e.message : String(e));
    }
  });
  app.post('/api/custom-providers', async (req, reply) => {
    const body = asObject(req.body);
    const cp = validateCustomProvider(body, svc.models.builtinProviderIds());
    // 可选的 apiKey：和 baseUrl 一起在同一个表单里保存，省得再去「密钥」页签填一次。
    // 空字符串或未传 = 不改动已有密钥（编辑时这很重要，否则一保存就把 key 清了）。
    const rawKey = body.apiKey;
    if (rawKey !== undefined && rawKey !== null && typeof rawKey !== 'string') throw bad(tr('apiKey 必须是字符串'));
    const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    const others = svc.settings.customProviders.filter((p) => p.id !== cp.id);
    await svc.saveSettings({ ...svc.settings, customProviders: [...others, cp] });
    if (apiKey !== '') await svc.setKey(cp.id, apiKey);
    return reply.code(201).send(cp);
  });
  app.delete('/api/custom-providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!svc.settings.customProviders.some((p) => p.id === id)) throw notFound(tr('没有这个自定义 provider'));
    await svc.saveSettings({ ...svc.settings, customProviders: svc.settings.customProviders.filter((p) => p.id !== id) });
    await svc.deleteKey(id).catch(() => undefined);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ 项目
  app.get('/api/projects', async () => svc.listProjects());
  app.post('/api/projects', async (req) => {
    const p = reqString(asObject(req.body).path, tr('项目路径'), 1000);
    try {
      await svc.projects.touch(p);
    } catch (e) {
      throw toHttp(e);
    }
    return svc.listProjects();
  });
  /** 设置 / 清除某个项目自己的检查命令（command 为空串或 null 表示清除，退回全局默认值） */
  app.put('/api/projects/check', async (req) => {
    const body = asObject(req.body);
    const p = reqString(body.path, tr('项目路径'), 1000);
    if (body.command !== null && body.command !== undefined && typeof body.command !== 'string') throw bad(tr('检查命令必须是字符串或空'));
    try {
      const command = await svc.projects.setCheck(p, (body.command as string | null | undefined) ?? null);
      return { path: p, checkCommand: command };
    } catch (e) {
      if (e instanceof ProjectCheckError) throw bad(e.message);
      throw toHttp(e);
    }
  });

  /** 按项目文件猜一个检查命令，只给建议，不执行 */
  app.get('/api/projects/check-suggestion', async (req) => {
    const p = reqString((req.query as { path?: string }).path, tr('项目路径'), 1000);
    return { path: p, suggested: await suggestCheckCommand(p).catch(() => null) };
  });

  app.delete('/api/projects', async (req, reply) => {
    const p = reqString((req.query as { path?: string }).path, tr('项目路径'), 1000);
    await svc.projects.remove(p);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ 项目记忆
  app.get('/api/memory', async (req) => {
    const p = (req.query as { path?: string }).path;
    if (typeof p === 'string' && p) return { path: p, text: await svc.memory.get(p) };
    return svc.memory.list();
  });
  app.put('/api/memory', async (req) => {
    const body = asObject(req.body);
    const p = reqString(body.path, tr('项目路径'), 1000);
    if (typeof body.text !== 'string') throw bad(tr('记忆内容必须是字符串'));
    try {
      const text = await svc.memory.set(p, body.text);
      svc.manager.memoryChanged(p);
      return { path: p, text };
    } catch (e) {
      throw toHttp(e);
    }
  });

  // ------------------------------------------------------------ 定时任务、主动帮忙
  const jobErr = (e: unknown) => (e instanceof JobError ? new HttpError(e.status, e.message) : e instanceof JobDraftError ? bad(e.message) : toHttp(e));
  const jobIdOf = (req: { params: unknown }) => String((req.params as { id: string }).id);
  app.get('/api/jobs', async () => svc.jobs.list());
  app.post('/api/jobs', async (req) => {
    const b = asObject(req.body);
    try {
      return await svc.jobs.create(b, String(b.projectPath ?? ''));
    } catch (e) {
      throw jobErr(e);
    }
  });
  app.patch('/api/jobs/:id', async (req) => {
    try {
      return await svc.jobs.update(jobIdOf(req), asObject(req.body));
    } catch (e) {
      throw jobErr(e);
    }
  });
  app.delete('/api/jobs/:id', async (req, reply) => {
    try {
      await svc.jobs.remove(jobIdOf(req));
    } catch (e) {
      throw jobErr(e);
    }
    return reply.code(204).send();
  });
  app.post('/api/jobs/:id/run', async (req) => {
    try {
      return await svc.jobs.runNow(jobIdOf(req));
    } catch (e) {
      throw jobErr(e);
    }
  });
  // 班头提议的定时任务：用户在对话里确认（可以顺手改几项）或忽略
  app.post('/api/tasks/:id/jobs/:proposalId', async (req) => {
    const { id, proposalId } = req.params as { id: string; proposalId: string };
    const r = runnerOf(id);
    const b = asObject(req.body);
    if (typeof b.accept !== 'boolean') throw bad(tr('accept 必须是 true 或 false'));
    const edits = b.edits && typeof b.edits === 'object' ? asObject(b.edits) : {};
    try {
      const jobId = await r.resolveJobProposal(proposalId, b.accept, async (draft, projectPath) => (await svc.jobs.create(draft, projectPath)).id, edits);
      return { ok: true, jobId };
    } catch (e) {
      throw jobErr(e);
    }
  });
  // 桌面版报上来：用户回到电脑前了（开着「主动帮忙」时带截图和当前窗口标题），或者电脑睡醒了。截图只交给模型，不存盘
  app.post('/api/proactive/presence', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const b = asObject(req.body);
    const kind = b.kind === 'wake' ? 'wake' : b.kind === 'back' ? 'back' : null;
    if (!kind) throw bad(tr('kind 只能是 back 或 wake'));
    const shot = typeof b.screenshot === 'string' && /^[A-Za-z0-9+/]+=*$/.test(b.screenshot) ? b.screenshot : undefined;
    return svc.jobs.presence({
      kind,
      awaySec: Math.max(0, Number(b.awaySec) || 0),
      ...(typeof b.windowTitle === 'string' && b.windowTitle.trim() ? { windowTitle: b.windowTitle.slice(0, 300) } : {}),
      ...(shot ? { screenshot: shot } : {}),
    });
  });
  app.get('/api/suggestions', async () => svc.jobs.suggestions());
  app.post('/api/suggestions/:id', async (req) => {
    const act = asObject(req.body).act;
    if (act !== 'accept' && act !== 'dismiss') throw bad(tr('act 只能是 accept 或 dismiss'));
    try {
      return await svc.jobs.actOnSuggestion(jobIdOf(req), act);
    } catch (e) {
      throw jobErr(e);
    }
  });

  // 版本探针：确认跑的是哪一版、活了多少秒（排查「装了新版没生效」用）
  app.get('/api/health', async () => ({ ok: true, version: appVersion(), uptimeSec: Math.round(process.uptime()) }));

  // ------------------------------------------------------------ 网络
  /** 现在模型请求实际走哪条路（设置页显示用） */
  app.get('/api/network', async () => {
    const r = svc.network;
    return { managed: r !== null, source: r?.source ?? null, via: r?.url ? maskProxyUrl(r.url) : tr('直连') };
  });

  /**
   * 测试连接：用请求里的代理设置（可以是还没保存的）实际请求一次地址。
   * 不传地址就测当前主模型的接口地址。能收到任何 HTTP 状态码都算通。
   */
  app.post('/api/network/test', async (req) => {
    const body = asObject(req.body ?? {});
    const proxy = validateProxy((restoreProxyPassword({ proxy: body.proxy ?? svc.settings.proxy }, svc.settings) as { proxy: unknown }).proxy);
    let url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!url) {
      const ref = svc.settings.supervisor;
      url = (ref ? (svc.models.getModel(ref) as { baseUrl?: string } | undefined)?.baseUrl : undefined) ?? '';
      if (!url) throw bad(tr('没有可测的地址：先选主模型，或填一个要测的地址'));
    }
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw bad(tr('地址格式不对'));
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(tr('只能测 http:// 或 https:// 地址'));
    return { url: u.origin, ...(await testConnectivity(u.toString(), await resolveProxy(proxy))) };
  });

  // ------------------------------------------------------------ 任务
  app.get('/api/tasks', async () => svc.manager.list());

  app.post('/api/tasks', async (req, reply) => {
    const body = asObject(req.body);
    const prompt = reqString(body.prompt, tr('需求'), 20000);
    const projectPath = reqString(body.projectPath, tr('项目路径'), 1000);
    const external = body.external === true;
    const supervisor = body.supervisor !== undefined && body.supervisor !== null ? validateModelRefStrict(body.supervisor, tr('班头')) : svc.settings.supervisor;
    const worker = body.worker !== undefined && body.worker !== null ? validateModelRefStrict(body.worker, tr('工人')) : svc.settings.worker;
    const permissionMode = body.permissionMode !== undefined ? validatePermissionMode(body.permissionMode) : svc.settings.permissionMode;
    const mode = body.mode !== undefined ? validateTaskMode(body.mode) : (svc.settings.mode ?? 'crew');
    if (!external && !supervisor) throw bad(tr('请先选择班头'));
    if (!worker) throw bad(tr('请先选择工人'));
    const supRef = supervisor ?? worker;
    const attachmentIds = parseAttachmentIds(body.attachmentIds);
    if (body.workspace !== undefined && body.workspace !== 'isolated' && body.workspace !== 'inplace') {
      throw bad(tr('workspace 只能是 isolated（独立 worktree）或 inplace（直接在原目录里改）'));
    }
    const workspace = body.workspace as 'isolated' | 'inplace' | undefined;
    // 有图片但主模型看不了：必须在这里拒绝，不能悄悄丢掉图片，也不能先留下任务
    if (!external) await assertImagesSupported(svc, supRef, attachmentIds);
    // 隔离的任务从最后一次提交开始，看不到还没提交的改动。没说清要哪种就先问，不悄悄在旧代码上开工
    if (workspace === undefined) {
      const files = await uncommittedChanges(projectPath).catch(() => [] as string[]);
      if (files.length > 0) {
        throw new HttpError(409, tr('项目里有 {p}还没提交的改动，隔离开工的话工人看不到它们', { p: files.length >= 50 ? tr('50 个以上') : tr('{n} 个', { n: files.length }) }), {
          code: 'uncommitted',
          files,
        });
      }
    }
    try {
      const runner = await svc.manager.create({
        prompt,
        projectPath,
        supervisor: supRef,
        worker,
        permissionMode,
        mode,
        attachmentIds,
        ...(workspace ? { workspace } : {}),
        ...(external ? { external: true } : {}),
      });
      await svc.projects.touch(projectPath).catch(() => undefined);
      await svc.rememberPermissionMode(permissionMode);
      await svc.rememberMode(mode);
      return reply.code(201).send(runner.task);
    } catch (e) {
      throw toHttp(e);
    }
  });

  const runnerOf = (id: string) => {
    const r = svc.manager.get(id);
    if (!r) throw notFound(tr('没有这个任务'));
    return r;
  };

  app.get('/api/tasks/:id', async (req) => {
    const { id } = req.params as { id: string };
    const r = runnerOf(id);
    return { task: r.task, events: await svc.store.readEvents(id, 0), pendingApprovals: r.pendingApprovals(), context: r.contextUsage() };
  });

  app.patch('/api/tasks/:id', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    const patch: Parameters<typeof r.update>[0] = {};
    if (body.title !== undefined) patch.title = reqString(body.title, tr('标题'), 200);
    for (const k of ['pinned', 'archived', 'unread'] as const) {
      if (body[k] !== undefined) {
        if (typeof body[k] !== 'boolean') throw bad(tr('{k} 必须是 true 或 false', { k }));
        patch[k] = body[k] as boolean;
      }
    }
    if (body.permissionMode !== undefined) patch.permissionMode = validatePermissionMode(body.permissionMode);
    if (body.mode !== undefined) patch.mode = validateTaskMode(body.mode);
    try {
      await r.update(patch);
    } catch (e) {
      throw toHttp(e);
    }
    if (patch.permissionMode) await svc.rememberPermissionMode(patch.permissionMode);
    return r.task;
  });

  app.post('/api/tasks/:id/approvals/:approvalId', async (req) => {
    const { id, approvalId } = req.params as { id: string; approvalId: string };
    const r = runnerOf(id);
    const body = asObject(req.body);
    const decision = body.decision;
    if (decision !== 'allow' && decision !== 'allow_task' && decision !== 'deny') throw bad(tr('decision 必须是 allow、allow_task 或 deny'));
    const feedback = typeof body.feedback === 'string' ? body.feedback : undefined;
    if (!r.resolveApproval(approvalId, decision, feedback)) throw new HttpError(409, tr('这条审批已经处理过，或任务已不在等待状态'));
    return { ok: true };
  });

  app.post('/api/tasks/:id/memory/:proposalId', async (req) => {
    const { id, proposalId } = req.params as { id: string; proposalId: string };
    const r = runnerOf(id);
    const accept = asObject(req.body).accept;
    if (typeof accept !== 'boolean') throw bad(tr('accept 必须是 true 或 false'));
    try {
      await r.resolveMemory(proposalId, accept);
    } catch (e) {
      throw toHttp(e);
    }
    return { ok: true };
  });

  app.get('/api/tasks/:id/context', async (req) => runnerOf((req.params as { id: string }).id).contextUsage());

  /**
   * 下载 / 预览附件。只返回属于该任务的文件：先校验 taskId 和 attId 的格式，
   * 再核对元数据确实在这个任务的目录里，读不到就 404，不泄露别的任务有没有这个文件。
   * 图片按真实 mime 内联；其它一律 octet-stream + attachment（svg 也走这条路，不能被内联执行）。
   */
  app.get('/api/tasks/:id/attachments/:attId', async (req, reply) => {
    const { id, attId } = req.params as { id: string; attId: string };
    runnerOf(id);
    let got: { meta: { name: string; mime: string; kind: string }; buf: Buffer } | null = null;
    try {
      got = await svc.attachments.readBytes(id, attId);
    } catch {
      got = null;
    }
    if (!got) throw notFound(tr('没有这个附件'));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, max-age=3600');
    if (got.meta.kind === 'image') {
      reply.header('Content-Type', got.meta.mime);
      return reply.send(got.buf);
    }
    reply.header('Content-Type', 'application/octet-stream');
    // filename* 用 RFC 5987，中文文件名才不会乱码
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(got.meta.name)}`);
    return reply.send(got.buf);
  });
  app.post('/api/tasks/:id/browser-actions', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    const kind = body.kind;
    if (typeof kind !== 'string' || !(BROWSER_ACTION_KINDS as readonly string[]).includes(kind)) {
      throw new HttpError(400, tr('kind 只能是 {BROWSER_ACTION_KINDS}', { BROWSER_ACTION_KINDS: BROWSER_ACTION_KINDS.join(' / ') }));
    }
    const str = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
    const title = str(body.title, 300);
    const runId = str(body.runId, 80);
    const actor = str(body.actor, 60);
    const tabId = str(body.tabId, 40);
    const intent = str(body.intent, 120);
    await r.recordBrowserAction({
      kind: kind as BrowserActionKind,
      detail: str(body.detail, 500) ?? '',
      url: str(body.url, 2000) ?? '',
      ...(title ? { title } : {}),
      ...(body.sender === 'user' || body.sender === 'agent' ? { sender: body.sender } : {}),
      ...(body.scope === 'worker' || body.scope === 'supervisor' ? { scope: body.scope } : {}),
      ...(runId ? { runId } : {}),
      ...(actor ? { actor } : {}),
      ...(tabId ? { tabId } : {}),
      ...(typeof body.ok === 'boolean' ? { ok: body.ok } : {}),
      ...(intent ? { intent } : {}),
    });
    return { ok: true };
  });

  app.post('/api/tasks/:id/compact', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    try {
      return { context: await r.compact() };
    } catch (e) {
      throw toHttp(e);
    }
  });

  // ---------------------------------------------------------------- 外部班头（Antigravity MCP）直连接口
  app.post('/api/tasks/:id/external/dispatch', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    if (!Array.isArray(body.orders) || body.orders.length === 0 || body.orders.length > MAX_BATCH_ORDERS) {
      throw bad(tr('orders 必须是 1~{MAX_BATCH_ORDERS} 张工单的数组', { MAX_BATCH_ORDERS }));
    }
    const title = typeof body.title === 'string' ? body.title : undefined;
    const step = typeof body.step === 'number' && Number.isInteger(body.step) && body.step >= 1 ? body.step : undefined;
    try {
      const res = await r.externalDispatch(body.orders as never, { title, step });
      return { ...res, task: r.task };
    } catch (e) {
      throw toHttp(e);
    }
  });

  app.post('/api/tasks/:id/external/plan', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 12) {
      throw bad(tr('items 必须是 1~12 项的清单数组'));
    }
    const items = body.items.map((raw) => {
      const o = asObject(raw);
      const status: 'pending' | 'in_progress' | 'done' =
        o.status === 'pending' || o.status === 'in_progress' || o.status === 'done' ? o.status : 'pending';
      return { text: reqString(o.text, tr('清单步骤文字'), 120), status };
    });
    return { plan: await r.externalUpdatePlan(items) };
  });

  app.post('/api/tasks/:id/external/check', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    return r.externalRunCheck();
  });

  app.post('/api/tasks/:id/external/finish', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = req.body ? asObject(req.body) : {};
    const summary = typeof body.summary === 'string' ? body.summary : undefined;
    try {
      await r.externalFinish(summary);
      return { ok: true, task: r.task };
    } catch (e) {
      throw toHttp(e);
    }
  });

  app.get('/api/tasks/:id/changes', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    try {
      const current = await taskChanges(r.task);
      // 变更记录：每个工单做完时追加的摘要（没有隔离任务时为空数组）
      const history = await svc.store.readChanges(r.task.id, 50);
      return { ...current, history };
    } catch (e) {
      throw toHttp(e);
    }
  });
  app.post('/api/tasks/:id/merge', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    try {
      return await r.merge();
    } catch (e) {
      if (e instanceof GitError) throw new HttpError(e.status, e.message);
      throw toHttp(e);
    }
  });

  app.post('/api/tasks/:id/messages', async (req, reply) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    const text = reqString(body.text, tr('消息'), 20000);
    const attachmentIds = parseAttachmentIds(body.attachmentIds);
    await assertImagesSupported(svc, r.task.models.supervisor, attachmentIds);
    try {
      await r.send(text, attachmentIds);
    } catch (e) {
      throw toHttp(e);
    }
    return reply.code(202).send({ ok: true });
  });

  app.patch('/api/tasks/:id/models', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    const body = asObject(req.body);
    const patch: Parameters<typeof r.setModels>[0] = {};
    if (body.supervisor !== undefined) patch.supervisor = validateModelRefStrict(body.supervisor, tr('班头'));
    if (body.worker !== undefined) patch.worker = validateModelRefStrict(body.worker, tr('工人'));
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

  /**
   * 点「继续」：不是发一条字面「继续」，而是让程序把上次的进度快照拼成接力简报交给模型。
   * 这样它知道上次停在哪、最后一步工具跑成什么、还差什么，能真的接着做。
   */
  app.post('/api/tasks/:id/resume', async (req) => {
    const r = runnerOf((req.params as { id: string }).id);
    await r.resume();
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
    const subGen = new Map<string, number>();
    let closed = false;
    const send = (obj: unknown) => {
      if (!closed && socket.readyState === 1) socket.send(JSON.stringify(obj));
    };

    const unsubTask = (taskId: string) => {
      subGen.set(taskId, (subGen.get(taskId) ?? 0) + 1);
      subs.get(taskId)?.();
      subs.delete(taskId);
    };

    async function subscribe(taskId: string, since: number) {
      unsubTask(taskId);
      const gen = (subGen.get(taskId) ?? 0) + 1;
      subGen.set(taskId, gen);
      let lastSent = since;
      let replaying = true;
      const buffer: StoredEvent[] = [];
      const deliver = (e: StoredEvent) => {
        if (closed || subGen.get(taskId) !== gen) return;
        if (e.seq > lastSent) {
          lastSent = e.seq;
          send(e);
        }
      };
      // 先订阅再读历史：期间到达的事件进缓冲，之后按 seq 去重
      const unsub = svc.hub.subscribe(taskId, (e) => (replaying ? buffer.push(e) : deliver(e)));
      subs.set(taskId, unsub);
      const history = await svc.store.readEvents(taskId, since);
      if (closed || subGen.get(taskId) !== gen) {
        unsub();
        return;
      }
      for (const e of history) deliver(e);
      replaying = false;
      for (const e of buffer) deliver(e);
    }

    socket.on('message', (raw: Buffer) => {
      let msg: Record<string, unknown>;
      try {
        msg = asObject(JSON.parse(raw.toString()));
      } catch {
        send({ error: tr('消息必须是 JSON 对象') });
        return;
      }
      if (typeof msg.subscribe === 'string') {
        const id = msg.subscribe;
        if (!svc.manager.get(id)) {
          send({ error: tr('没有这个任务'), taskId: id });
          return;
        }
        const since = typeof msg.since === 'number' && Number.isInteger(msg.since) && msg.since >= 0 ? msg.since : 0;
        void subscribe(id, since).catch(() => send({ error: tr('订阅失败'), taskId: id }));
      } else if (typeof msg.unsubscribe === 'string') {
        unsubTask(msg.unsubscribe);
      }
    });
    socket.on('error', () => {
      closed = true;
    });
    socket.on('close', () => {
      closed = true;
      for (const u of subs.values()) u();
      subs.clear();
    });
  });

  return app;
}

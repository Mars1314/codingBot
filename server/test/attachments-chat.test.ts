import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';
import { paths } from '../src/paths.js';
import { useTempHome } from './helpers.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 0]);

describe('附件接入对话（S3b）', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-s3b-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  async function boot() {
    svc = await Services.create();
    app = await buildApp(svc);
    await app.ready();
  }

  /** 登记一个假模型，记下每次 prompt 收到的 (text, options) */
  async function fauxModel(provider: string, modelId: string, images: boolean) {
    const h = fauxProvider({ provider, models: [{ id: modelId, name: modelId, reasoning: false, input: images ? ['text', 'image'] : ['text'] }] });
    svc.models.runtime.registerNativeProvider(h.provider);
    await svc.models.runtime.setRuntimeApiKey(provider, 'faux-key-123456');
    h.setResponses([fauxAssistantMessage('收到')]);
    return h;
  }

  const upload = async (buf: Buffer, name: string) =>
    JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/api/attachments',
          headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name) },
          payload: buf,
        })
      ).payload,
    );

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

  it('主模型不支持看图：返回 400，没有创建任务，暂存里的文件还在，没有任何附件进入任务目录', async () => {
    await fauxModel('f-text', 'm-text', false);
    await fauxModel('f-wrk', 'm-wrk', false);
    svc.settings = { ...svc.settings, supervisor: { provider: 'f-text', modelId: 'm-text', thinkingLevel: 'off' }, worker: { provider: 'f-wrk', modelId: 'm-wrk', thinkingLevel: 'off' } };
    const meta = await upload(PNG, 'pic.png');
    expect(meta.kind).toBe('image');

    const before = svc.manager.list().length;
    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: '看看这张图', projectPath: newProject(), attachmentIds: [meta.id] },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toContain('支持看图');
    // 没有创建任务
    expect(svc.manager.list().length).toBe(before);
    // 暂存里还在（没被移走）
    expect(await svc.attachments.getFromStaging(meta.id)).not.toBeNull();
    // 没有任何任务目录里有这个附件
    const tasksDir = paths.tasksDir();
    const taskDirs = existsSync(tasksDir) ? readdirSync(tasksDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    for (const t of taskDirs) {
      expect(readdirSync(path.join(tasksDir, t)).includes('attachments')).toBe(false);
    }
  });

  it('附件数量超过 8 个、attachmentId 不存在、attachmentId 格式非法：都是 400', async () => {
    await fauxModel('f2', 'm2', true);
    await fauxModel('f2w', 'm2w', false);
    svc.settings = { ...svc.settings, supervisor: { provider: 'f2', modelId: 'm2', thinkingLevel: 'off' }, worker: { provider: 'f2w', modelId: 'm2w', thinkingLevel: 'off' } };
    const project = newProject();

    const nine = Array.from({ length: 9 }, (_, i) => `a_${'x'.repeat(6)}${i}`);
    const r1 = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: project, attachmentIds: nine } });
    expect(r1.statusCode).toBe(400);
    expect(JSON.parse(r1.payload).error).toContain('最多 8 个');

    const r2 = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: project, attachmentIds: ['a_zzzzzz999'] } });
    expect(r2.statusCode).toBe(400);

    const r3 = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: project, attachmentIds: ['../../etc/passwd'] } });
    expect(r3.statusCode).toBe(400);
    expect(JSON.parse(r3.payload).error).toContain('格式');

    const r4 = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', projectPath: project, attachmentIds: 'not-array' } });
    expect(r4.statusCode).toBe(400);
    expect(JSON.parse(r4.payload).error).toContain('必须是数组');
  });

  it('文本附件：内容被内联，超过 20000 字符时标明截断', async () => {
    await fauxModel('f3', 'm3', true);
    await fauxModel('f3w', 'm3w', false);
    svc.settings = { ...svc.settings, supervisor: { provider: 'f3', modelId: 'm3', thinkingLevel: 'off' }, worker: { provider: 'f3w', modelId: 'm3w', thinkingLevel: 'off' } };

    const big = 'A'.repeat(25000);
    const meta = await upload(Buffer.from(big, 'utf8'), 'big.txt');
    expect(meta.kind).toBe('text');

    // 直接验证「组装给模型的内容」：用 store 层读出的文本 + 内联逻辑
    // （绕开真实 pi 会话，因为 prompt 是否带图/带文由 pi 内部处理，这里只验我们组装对了）
    const seen: string[] = [];
    const runner = await svc.manager.create({
      prompt: '看看这个文件',
      projectPath: newProject(),
      supervisor: { provider: 'f3', modelId: 'm3', thinkingLevel: 'off' },
      worker: { provider: 'f3w', modelId: 'm3w', thinkingLevel: 'off' },
      attachmentIds: [meta.id],
    });
    await runner.whenIdle();
    // 附件已移进任务目录，按组装规则自己算一遍，和实现走同一条路径
    const payload = await (runner as unknown as { attachmentPayload: (a: unknown[], t: string) => Promise<{ text: string }> }).attachmentPayload(
      [meta],
      '看看这个文件',
    );
    seen.push(payload.text);
    const text = seen[seen.length - 1] ?? '';
    expect(text).toContain('[附件]');
    expect(text).toContain('big.txt');
    expect(text).toContain('A'.repeat(100)); // 内容确实内联了
    expect(text).toContain('20000'); // 截断说明
    expect(text.length).toBeLessThan(30000);
  });

  it('附件说明块里是绝对路径，路径在任务目录里，不在项目目录里', async () => {
    await fauxModel('f4', 'm4', true);
    await fauxModel('f4w', 'm4w', false);
    svc.settings = { ...svc.settings, supervisor: { provider: 'f4', modelId: 'm4', thinkingLevel: 'off' }, worker: { provider: 'f4w', modelId: 'm4w', thinkingLevel: 'off' } };
    const project = newProject();
    const meta = await upload(Buffer.from('hello', 'utf8'), 'note.txt');

    const runner = await svc.manager.create({
      prompt: '看附件',
      projectPath: project,
      supervisor: { provider: 'f4', modelId: 'm4', thinkingLevel: 'off' },
      worker: { provider: 'f4w', modelId: 'm4w', thinkingLevel: 'off' },
      attachmentIds: [meta.id],
    });
    await runner.whenIdle();

    // user 事件带元数据，且不含字节
    const evs = await svc.store.readEvents(runner.task.id);
    const user = evs.map((e) => e.event).find((e) => e.t === 'user') as { attachments?: Array<{ id: string; name: string }> } | undefined;
    expect(user?.attachments?.[0]?.name).toBe('note.txt');
    expect(JSON.stringify(user)).not.toContain('aGVsbG8');

    // 附件落在任务目录，不在项目目录
    const attDir = paths.attachmentsDir(runner.task.id);
    expect(readdirSync(path.join(attDir)).some((n) => n.includes(meta.id))).toBe(true);
    expect(readdirSync(project).includes('note.txt')).toBe(false);
    expect(attDir.startsWith(paths.tasksDir())).toBe(true);
    expect(attDir.startsWith(project)).toBe(false);
  });

  it('重启后事件里的附件元数据还在，下载接口仍可用', async () => {
    await fauxModel('f5', 'm5', false);
    await fauxModel('f5w', 'm5w', false);
    svc.settings = { ...svc.settings, supervisor: { provider: 'f5', modelId: 'm5', thinkingLevel: 'off' }, worker: { provider: 'f5w', modelId: 'm5w', thinkingLevel: 'off' } };
    const meta = await upload(Buffer.from('durable', 'utf8'), 'keep.txt');
    const runner = await svc.manager.create({
      prompt: '存个文件',
      projectPath: newProject(),
      supervisor: { provider: 'f5', modelId: 'm5', thinkingLevel: 'off' },
      worker: { provider: 'f5w', modelId: 'm5w', thinkingLevel: 'off' },
      attachmentIds: [meta.id],
    });
    await runner.whenIdle();

    // 模拟重启：新建一套服务，共用同一个数据目录
    const svc2 = await Services.create();
    const app2 = await buildApp(svc2);
    await app2.ready();
    try {
      const evs = await svc2.store.readEvents(runner.task.id);
      const user = evs.map((e) => e.event).find((e) => e.t === 'user') as { attachments?: Array<{ id: string }> } | undefined;
      expect(user?.attachments?.[0]?.id).toBe(meta.id);

      const dl = await app2.inject({ method: 'GET', url: `/api/tasks/${runner.task.id}/attachments/${meta.id}` });
      expect(dl.statusCode).toBe(200);
      expect(dl.body).toBe('durable');
      // 非图片必须带 attachment 头（这条是强断言，任务真实存在）
      expect(dl.headers['content-disposition']).toContain('attachment');
      expect(dl.headers['content-type']).toContain('application/octet-stream');
      expect(dl.headers['x-content-type-options']).toBe('nosniff');
    } finally {
      await app2.close();
      await svc2.shutdown();
    }
  });
});

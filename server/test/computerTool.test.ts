import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createComputerTool } from '../src/engine/computerTool.js';
import { approvalBucket, toolKind } from '../src/engine/permissions.js';
import type { AttachmentMeta, ModelRef, UiEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

/**
 * 操控电脑工具：桥接（桌面版）用桩服务代替。
 * 验证请求里带上了谁在操作、撤不回的一步先请用户确认再带确认码重发、截图落附件，
 * 以及接进任务以后：设置开关决定有没有这个工具、按权限模式审批、「本任务内都允许」不连带放行运行命令、
 * 定时任务替用户发的话不算用户说了话。
 */

type Reply = { status?: number; body: Record<string, unknown> };
const servers: http.Server[] = [];

async function stubBridge(handler: (body: Record<string, unknown>) => Reply) {
  const seen: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.headers['x-bridge-token'] !== 'tk') return send(403, { error: '令牌不对' });
      if (req.url !== '/computer') return send(404, { error: '没有这个接口' });
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      seen.push(body);
      const r = handler(body);
      send(r.status ?? 200, r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'tk', seen };
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

type ExecResult = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };

function run(tool: unknown, params: Record<string, unknown>): Promise<ExecResult> {
  const exec = (tool as { execute: (...a: unknown[]) => Promise<ExecResult> }).execute;
  return exec.call(tool, 'c1', params, undefined, undefined, undefined);
}

describe('操控电脑工具 computer（桥接用桩）', () => {
  function ctx(bridge: () => { baseUrl: string; token: string } | null, opts: { allow?: boolean; imagesOk?: boolean } = {}) {
    const events: UiEvent[] = [];
    const confirms: Array<[string, string]> = [];
    const saved: string[] = [];
    const tool = createComputerTool({
      taskId: () => 't_comp0001',
      scope: () => ({ scope: 'worker' as const, runId: 'r1' }),
      actorLabel: () => '工人·填表',
      saveShot: async (_taskId: string, img: Buffer, name: string): Promise<AttachmentMeta> => {
        saved.push(name);
        return { id: 'a_shot0001', name, mime: 'image/jpeg', size: img.length, kind: 'image' };
      },
      onEvent: (e) => events.push(e),
      imagesOk: () => opts.imagesOk !== false,
      confirm: async (summary, detail) => {
        confirms.push([summary, detail]);
        return opts.allow === false ? { allowed: false, feedback: '先别发' } : { allowed: true };
      },
      userMessageAt: () => 1234,
      bridge,
      timeoutMs: 5000,
    });
    return { tool, events, confirms, saved };
  }

  it('点按钮：请求里带上任务、操作者、用户最近说话的时间，返回桌面版写好的结果', async () => {
    const b = await stubBridge(() => ({ body: { ok: true, message: '点了 [5] button "保存"（用控件接口，没动鼠标）\n这一步之后的变化：\n- [3] text 名字「还没点」→「已点 1 次」' } }));
    const c = ctx(() => b);
    const r = await run(c.tool, { action: 'click', ref: 5, intent: '保存文档' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('已点 1 次');
    expect(b.seen[0]).toMatchObject({ taskId: 't_comp0001', scope: 'worker', runId: 'r1', actorLabel: '工人·填表', userMessageAt: 1234, action: 'click', ref: 5, intent: '保存文档' });
  });

  it('撤不回的一步：先请用户确认，同意了带着确认码再发一次；不同意就不做，把用户的话告诉模型', async () => {
    const b = await stubBridge((body) =>
      body.confirmed
        ? { body: { ok: true, message: '点了「发送」' } }
        : { body: { ok: false, error: '这一步要用户确认', needsConfirm: { token: 'tok123', summary: '在 WeChat「张三」里点「发送」', detail: '控件：[6] button "发送"' } } },
    );
    const yes = ctx(() => b);
    const r = await run(yes.tool, { action: 'click', ref: 6 });
    expect(r.isError).toBeFalsy();
    expect(yes.confirms).toEqual([['在 WeChat「张三」里点「发送」', '控件：[6] button "发送"']]);
    expect(b.seen.map((x) => x.confirmed ?? null)).toEqual([null, 'tok123']);

    const no = ctx(() => b, { allow: false });
    const denied = await run(no.tool, { action: 'click', ref: 6 });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('用户没有同意');
    expect(denied.content[0].text).toContain('先别发');
    expect(b.seen.map((x) => x.confirmed ?? null)).toEqual([null, 'tok123', null]); // 没有带确认码再发
  });

  it('截图：存成附件给用户看，能看图的模型同时拿到图片；收不了图的只拿文字', async () => {
    const b = await stubBridge(() => ({
      body: { ok: true, message: '截了 {w1} 的图', image: 'QUJD', imageMime: 'image/jpeg', imageWidth: 400, imageHeight: 300, window: { title: '无标题 - 记事本', process: 'notepad' } },
    }));
    const c = ctx(() => b);
    const r = await run(c.tool, { action: 'screenshot', window: 1 });
    expect(r.content.find((p) => p.type === 'image')).toMatchObject({ data: 'QUJD', mimeType: 'image/jpeg' });
    expect(c.saved[0]).toMatch(/^computer-.*\.jpg$/);
    expect(c.events.find((e) => e.t === 'browser_shot')).toMatchObject({ title: '无标题 - 记事本', runId: 'r1' });

    const blind = ctx(() => b, { imagesOk: false });
    const r2 = await run(blind.tool, { action: 'screenshot', window: 1 });
    expect(r2.content.some((p) => p.type === 'image')).toBe(false);
    expect(r2.content[0].text).toContain('收不了图片');
  });

  it('没有桌面版、桌面版拒绝（用户叫停了）：诚实报错', async () => {
    const none = await run(ctx(() => null).tool, { action: 'windows' });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toContain('没有桌面版在运行');
    const b = await stubBridge(() => ({ status: 423, body: { ok: false, error: '用户叫停了操控电脑' } }));
    const r = await run(ctx(() => b).tool, { action: 'click', ref: 5 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('用户叫停了操控电脑');
  });

  it('权限归类：只看不动的算读；打开 .exe 算运行命令；别的算其它工具，「本任务内都允许」按工具各算各的', () => {
    expect(toolKind('computer', { action: 'snapshot' })).toBe('read');
    expect(toolKind('computer', { action: 'screenshot', window: 1 })).toBe('read');
    expect(toolKind('computer', { action: 'click', ref: 1 })).toBe('other');
    expect(toolKind('computer', { action: 'launch', app: 'notepad' })).toBe('other');
    expect(toolKind('computer', { action: 'launch', app: 'D:\\报告.docx' })).toBe('other');
    expect(toolKind('computer', { action: 'launch', app: 'C:\\Tools\\setup.EXE' })).toBe('bash');
    expect(approvalBucket('other', 'computer')).toBe('tool:computer');
    expect(approvalBucket('other', 'browser')).toBe('tool:browser');
    expect(approvalBucket('bash', 'computer')).toBe('bash');
    expect(approvalBucket('edit', 'write')).toBe('edit');
  });

  describe('能用别的工具做的事不操作界面（2026-12-29 用户反馈：看文件夹里文件的创建时间，它去资源管理器截图）', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cb-comp-launch-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const notes = path.join(dir, '会议纪要.txt');
    const sheet = path.join(dir, '报价.xlsx');
    writeFileSync(notes, '纪要');
    writeFileSync(sheet, 'xlsx');

    it('工具说明先讲清楚：看文件信息、读文件、跑命令、文档和网页都有别的工具，非点界面不可才用它', () => {
      const desc = (ctx(() => null).tool as { description: string }).description;
      expect(desc).toContain('先想清楚是不是非点界面不可');
      for (const s of ['→ file_info', '→ read', '→ bash（自己没有 bash 就写进工单派给工人）', '→ office', '→ browser', '用户明确要你在屏幕上打开、做给他看']) expect(desc).toContain(s);
      expect(desc).not.toContain('Office / WPS、记事本、资源管理器、聊天和各种客户端）才用它');
    });

    it('打开文件夹、资源管理器、用记事本打开文本文件：先不做，告诉模型用 file_info / read；用户要看时带 forUser 才真的打开', async () => {
      const b = await stubBridge(() => ({ body: { ok: true, message: '打开了' } }));
      const c = ctx(() => b);
      for (const app of [dir, `"${dir}"`, 'explorer', `explorer.exe ${dir}`, '资源管理器']) {
        const r = await run(c.tool, { action: 'launch', app, intent: '看文件的修改时间' });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain('没有打开：要看文件夹里有哪些文件、文件的大小和创建 / 修改时间，用 file_info');
        expect(r.content[0].text).toContain('forUser: true');
      }
      const txt = await run(c.tool, { action: 'launch', app: notes });
      expect(txt.content[0].text).toContain('读这个文件的内容用 read');
      expect(b.seen).toHaveLength(0);
      // 用户要在屏幕上看：照常打开；forUser 只给服务端看，不发给桌面版
      const shown = await run(c.tool, { action: 'launch', app: dir, forUser: true });
      expect(shown.isError).toBeFalsy();
      // 别的程序、Office 文档照常打开（在 Office 里操作有时就是用户要的）
      await run(c.tool, { action: 'launch', app: 'notepad' });
      await run(c.tool, { action: 'launch', app: sheet });
      expect(b.seen.map((x) => x.app)).toEqual([dir, 'notepad', sheet]);
      expect(b.seen[0]).not.toHaveProperty('forUser');
    });

    it('权限：会被拦下的 launch 什么都不做，不用问用户；带上 forUser 才按原来的规矩问', () => {
      expect(toolKind('computer', { action: 'launch', app: dir })).toBe('read');
      expect(toolKind('computer', { action: 'launch', app: 'explorer.exe' })).toBe('read');
      expect(toolKind('computer', { action: 'launch', app: notes })).toBe('read');
      expect(toolKind('computer', { action: 'launch', app: dir, forUser: true })).toBe('other');
      expect(toolKind('computer', { action: 'launch', app: 'explorer.exe', forUser: true })).toBe('bash');
      expect(toolKind('computer', { action: 'launch', app: sheet })).toBe('other');
      expect(toolKind('file_info', { path: dir })).toBe('read');
    });
  });
});

/** 这一轮模型实际看到的系统提示：开头那条系统消息，加上后面系统消息按名字替换、删掉的分段，以及追加的说明 */
function effectiveSystemPrompt(context: TranscriptContext): string {
  const textOf = (c: string | Array<{ type: string; text?: string }>) => (typeof c === 'string' ? c : c.map((x) => x.text ?? '').join(''));
  const sections = new Map<string, string>();
  const content: string[] = [];
  for (const message of context.messages) {
    if (message.role !== 'system') continue;
    const text = textOf(message.content);
    if (text) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
  }
  return [...content, ...sections.values()].join('\n');
}

/** 模型真正拿到的工具名单（pi 放在系统消息的 toolsAdded / toolsRemoved 里） */
function advertisedTools(context: TranscriptContext): string[] {
  const names = new Set<string>();
  for (const message of context.messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
  }
  return [...names];
}

describe('操控电脑接进任务（模型用假的，桌面版用桩）', () => {
  let env: Env;
  const dirs: string[] = [];
  let savedEnv: { bridge?: string; token?: string } = {};
  const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-comp-'));
    dirs.push(d);
    return d;
  };
  const useBridge = (b: { baseUrl: string; token: string }) => {
    process.env.CODINGBOT_BROWSER_BRIDGE = b.baseUrl;
    process.env.CODINGBOT_BROWSER_TOKEN = b.token;
  };
  async function models() {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    return sup;
  }
  const create = (prompt: string, opts: { permissionMode: 'ask' | 'auto-edit' | 'full'; mode: 'solo' | 'crew'; auto?: boolean }) =>
    env.manager.create({ prompt, projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), ...opts });

  beforeEach(async () => {
    // 本机可能正开着桌面版（环境变量指向真实桥接）：这里一律换成桩
    savedEnv = { bridge: process.env.CODINGBOT_BROWSER_BRIDGE, token: process.env.CODINGBOT_BROWSER_TOKEN };
    delete process.env.CODINGBOT_BROWSER_BRIDGE;
    delete process.env.CODINGBOT_BROWSER_TOKEN;
    env = await makeEnv({ computerUse: { enabled: true } });
  });
  afterEach(async () => {
    await env.cleanup();
    if (savedEnv.bridge === undefined) delete process.env.CODINGBOT_BROWSER_BRIDGE;
    else process.env.CODINGBOT_BROWSER_BRIDGE = savedEnv.bridge;
    if (savedEnv.token === undefined) delete process.env.CODINGBOT_BROWSER_TOKEN;
    else process.env.CODINGBOT_BROWSER_TOKEN = savedEnv.token;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('设置里关着就没有 computer 工具；打开后下一轮会话重建，班头拿到它', async () => {
    env.settings.computerUse = { enabled: false };
    const sup = await models();
    const seen: string[][] = [];
    sup.setResponses([
      (context) => {
        seen.push(advertisedTools(context));
        return fauxAssistantMessage('好的');
      },
      (context) => {
        seen.push(advertisedTools(context));
        return fauxAssistantMessage('好的');
      },
    ]);
    const r = await create('看看', { permissionMode: 'full', mode: 'solo' });
    await r.whenIdle();
    env.settings.computerUse = { enabled: true };
    env.manager.toolsChanged();
    await r.send('再看看');
    await r.whenIdle();
    expect(seen[0]).not.toContain('computer');
    expect(seen[1]).toContain('computer');
  }, 60_000);

  it('打开了操控电脑：系统提示里讲清楚只在非点界面不可时用；两种模式的班头都有 file_info，带队的要跑命令就派工人', async () => {
    const sup = await models();
    const seen: string[][] = [];
    const prompts: string[] = [];
    const record = (context: TranscriptContext) => {
      seen.push(advertisedTools(context));
      prompts.push(effectiveSystemPrompt(context));
      return fauxAssistantMessage('好的');
    };
    sup.setResponses([record, record]);
    await (await create('看看这个文件夹', { permissionMode: 'full', mode: 'crew' })).whenIdle();
    await (await create('看看这个文件夹', { permissionMode: 'full', mode: 'solo' })).whenIdle();
    expect(seen[0]).toEqual(expect.arrayContaining(['computer', 'file_info']));
    expect(seen[0]).not.toContain('bash');
    expect(seen[1]).toEqual(expect.arrayContaining(['computer', 'file_info', 'bash']));
    for (const p of prompts) {
      expect(p).toContain('## 什么时候操控电脑');
      expect(p).toContain('文件夹里有哪些文件、文件的大小和创建 / 修改时间：file_info');
      expect(p).toContain('不要为了看文件信息去打开资源管理器截图');
    }
    expect(prompts[0]).toContain('运行程序和命令：写进工单派给工人（你没有命令行）');
    expect(prompts[0]).toContain('file_info（看文件夹里有哪些文件、文件的大小和修改 / 创建时间，用不着派工）');
    expect(prompts[1]).toContain('运行程序和命令：bash');
  }, 60_000);

  it('带队的班头去开文件夹看文件时间：不弹审批、桌面版收不到，告诉它用 file_info；file_info 也看不了应用数据目录', async () => {
    const b = await stubBridge(() => ({ body: { ok: true, message: '打开了' } }));
    useBridge(b);
    const sup = await models();
    const folder = newProject();
    writeFileSync(path.join(folder, 'a.txt'), 'a');
    let last: TranscriptContext | null = null;
    const keep = (next: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
      last = context;
      return next;
    };
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('computer', { action: 'launch', app: folder, intent: '看文件的创建时间' })], { stopReason: 'toolUse' }),
      keep(fauxAssistantMessage([fauxToolCall('file_info', { path: folder, sort: 'created' })], { stopReason: 'toolUse' })),
      keep(fauxAssistantMessage([fauxToolCall('file_info', { path: env.home.dir })], { stopReason: 'toolUse' })),
      keep(fauxAssistantMessage('好了')),
    ]);
    const r = await create('看看这个文件夹里文件的创建时间', { permissionMode: 'auto-edit', mode: 'crew' });
    await r.whenIdle();
    expect(r.pendingApprovals()).toHaveLength(0);
    expect(b.seen).toHaveLength(0);
    const results = (last as TranscriptContext | null)?.messages.filter((m) => m.role === 'toolResult').map((m) => (m as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? '').join('')) ?? [];
    expect(results).toHaveLength(3);
    expect(results[0]).toContain('没有打开：要看文件夹里有哪些文件');
    expect(results[1]).toContain('a.txt | 1 B |');
    expect(results[2]).toContain('禁止访问应用数据目录');
  }, 60_000);

  it('自动编辑：列窗口不问；点按钮要问；「本任务内都允许」之后操控电脑不再问，运行命令照样问', async () => {
    const b = await stubBridge((body) => ({ body: { ok: true, message: `${String(body.action)} 做完了` } }));
    useBridge(b);
    const sup = await models();
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('computer', { action: 'windows' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('computer', { action: 'click', ref: 5, intent: '保存文档' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('computer', { action: 'click', ref: 6 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo hi' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('做完了'),
    ]);
    const r = await create('在记事本里保存', { permissionMode: 'auto-edit', mode: 'solo' });
    await waitFor(() => r.pendingApprovals().length === 1, 20000, '点按钮的审批');
    const [a] = r.pendingApprovals();
    expect(a).toMatchObject({ tool: 'computer', kind: 'other', runId: 'supervisor', summary: '操控电脑：保存文档' });
    expect(b.seen.map((x) => x.action)).toEqual(['windows']); // 列窗口没问就做了，点按钮还在等
    r.resolveApproval(a.id, 'allow_task');
    await waitFor(() => r.pendingApprovals().some((p) => p.tool === 'bash'), 20000, '运行命令的审批');
    expect(b.seen.map((x) => x.action)).toEqual(['windows', 'click', 'click']); // 第二次点没有再问
    expect(r.pendingApprovals()).toHaveLength(1);
    r.resolveApproval(r.pendingApprovals()[0].id, 'deny');
    await r.whenIdle();
  }, 60_000);

  it('带队的班头自己操控电脑，也按权限模式问', async () => {
    const b = await stubBridge(() => ({ body: { ok: true, message: '点了' } }));
    useBridge(b);
    const sup = await models();
    sup.setResponses([fauxAssistantMessage([fauxToolCall('computer', { action: 'click', ref: 5 })], { stopReason: 'toolUse' }), fauxAssistantMessage('好了')]);
    const r = await create('点一下保存', { permissionMode: 'auto-edit', mode: 'crew' });
    await waitFor(() => r.pendingApprovals().length === 1, 20000, '班头点按钮的审批');
    expect(r.pendingApprovals()[0]).toMatchObject({ tool: 'computer', runId: 'supervisor' });
    expect(b.seen).toHaveLength(0);
    r.resolveApproval(r.pendingApprovals()[0].id, 'allow');
    await r.whenIdle();
    expect(b.seen).toHaveLength(1);
  }, 60_000);

  it('撤不回的一步：完全访问也要用户点；点了「本任务内都允许」也只放行这一次', async () => {
    let n = 0;
    const b = await stubBridge((body) =>
      body.confirmed
        ? { body: { ok: true, message: '发出去了' } }
        : { body: { ok: false, error: '这一步要用户确认', needsConfirm: { token: `tok${++n}`, summary: '在 WeChat「张三」里点「发送」', detail: '控件：[6] button "发送"' } } },
    );
    useBridge(b);
    const sup = await models();
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('computer', { action: 'click', ref: 6 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('computer', { action: 'click', ref: 6 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('好了'),
    ]);
    const r = await create('把消息发给张三', { permissionMode: 'full', mode: 'solo' });
    await waitFor(() => r.pendingApprovals().length === 1, 20000, '第一次发送的确认');
    const [a] = r.pendingApprovals();
    expect(a).toMatchObject({ tool: 'computer', kind: 'confirm', summary: '在 WeChat「张三」里点「发送」', detail: '控件：[6] button "发送"' });
    r.resolveApproval(a.id, 'allow_task');
    await waitFor(() => r.pendingApprovals().length === 1 && r.pendingApprovals()[0].id !== a.id, 20000, '第二次发送又要确认');
    r.resolveApproval(r.pendingApprovals()[0].id, 'deny', '别发了');
    await r.whenIdle();
    expect(b.seen.map((x) => x.confirmed ?? null)).toEqual([null, 'tok1', null]);
  }, 60_000);

  it('请求里带上用户最近一次说话的时间；定时任务替用户发的不算', async () => {
    const b = await stubBridge(() => ({ body: { ok: true, message: '窗口列表' } }));
    useBridge(b);
    const sup = await models();
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('computer', { action: 'windows' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('看过了'),
      fauxAssistantMessage([fauxToolCall('computer', { action: 'windows' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('又看过了'),
    ]);
    const r = await create('【定时任务】看看窗口', { permissionMode: 'full', mode: 'solo', auto: true });
    await r.whenIdle();
    expect(b.seen).toHaveLength(1);
    expect(b.seen[0].userMessageAt).toBeUndefined();
    const before = Date.now();
    await r.send('再看一眼');
    await r.whenIdle();
    expect(b.seen).toHaveLength(2);
    expect(Number(b.seen[1].userMessageAt)).toBeGreaterThanOrEqual(before);
  }, 60_000);
});

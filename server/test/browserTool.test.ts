import http from 'node:http';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { createBrowserTool } from '../src/engine/browserTool.js';
import type { AttachmentMeta, UiEvent } from '../src/types.js';

/**
 * 内置浏览器工具：桥接（桌面版 Electron）用桩服务代替，验证「操作→页面摘要→截图落附件→图片交给模型」这条链路，
 * 请求里带上了谁在操作（班头 / 哪个工人），以及桥接不可用时的诚实报错。
 */

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD/ALX0ZQAAAABJRU5ErkJggg==';

const servers: http.Server[] = [];

async function stubBridge(opts: { token?: string; status?: number; body?: unknown } = {}) {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      const text = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(text);
    };
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-bridge-token'] !== (opts.token ?? 'tk')) return send(403, { error: '令牌不对' });
      if (req.url !== '/act') return send(404, { error: '没有这个接口' });
      seen.push({ url: String(req.url), body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
      send(
        opts.status ?? 200,
        opts.body ?? {
          ok: true,
          action: 'open',
          url: 'http://127.0.0.1:9/',
          title: '页面标题',
          message: '打开了 127.0.0.1:9',
          tabOwner: '工人·改登录页',
          page: '页面：页面标题\n可操作元素（用 ref 编号点击 / 输入）：\n[1] button "登录"\n正文摘录：\n正文第一段',
          image: PNG_1x1,
          imageMime: 'image/png',
          imageWidth: 1,
          imageHeight: 1,
        },
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, token: opts.token ?? 'tk', seen };
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

type ExecResult = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };

/** pi 的 execute 有 5 个参数，测试只关心前两个，这里统一包一层避免签名噪音 */
function run(tool: unknown, params: Record<string, unknown>): Promise<ExecResult> {
  const exec = (tool as { execute: (...a: unknown[]) => Promise<ExecResult> }).execute;
  return exec.call(tool, 'c1', params, undefined, undefined, undefined);
}

function ctx(bridge: () => { baseUrl: string; token: string } | null, imagesOk = true) {
  const events: UiEvent[] = [];
  const saved: Array<{ name: string; bytes: number }> = [];
  return {
    events,
    saved,
    tool: createBrowserTool({
      taskId: () => 't_browser001',
      saveShot: async (_taskId: string, png: Buffer, name: string): Promise<AttachmentMeta> => {
        saved.push({ name, bytes: png.length });
        return { id: 'a_shot0001', name, mime: 'image/png', size: png.length, kind: 'image' };
      },
      onEvent: (e) => events.push(e),
      scope: () => ({ scope: 'worker' as const, runId: 'r1' }),
      actorLabel: () => '工人·改登录页',
      imagesOk: () => imagesOk,
      bridge,
      timeoutMs: 5000,
    }),
  };
}

describe('内置浏览器工具 browser', () => {
  it('打开网页：页面摘要回给模型，截图存成附件、发出 browser_shot 事件，并作为图片交给模型', async () => {
    const bridge = await stubBridge();
    const c = ctx(() => bridge);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });

    expect(r.isError).toBeFalsy();
    const text = r.content[0].text ?? '';
    expect(text).toContain('页面标题');
    expect(text).toContain('[1] button "登录"');
    expect(text).toContain('工人·改登录页的标签页');
    // 截图真的交给了模型（能看图的模型能看到；不能看图的由 pi 换成占位文字）
    const image = r.content.find((p) => p.type === 'image');
    expect(image).toMatchObject({ data: PNG_1x1, mimeType: 'image/png' });

    expect(c.saved.length).toBe(1);
    expect(c.saved[0].name).toMatch(/^browser-.*\.png$/);

    const ev = c.events.find((e) => e.t === 'browser_shot');
    expect(ev && 'title' in ev ? ev.title : '').toBe('页面标题');
    expect(ev && 'attachment' in ev ? ev.attachment.id : '').toBe('a_shot0001');
    expect(ev && 'runId' in ev ? ev.runId : '').toBe('r1');
    expect(ev && 'text' in ev ? ev.text : '').toBe('正文第一段');

    // 请求里带上了动作和操作者：桌面版据此给这个工人单独一个标签页
    expect(bridge.seen[0].body).toMatchObject({ taskId: 't_browser001', action: 'open', url: 'http://127.0.0.1:9/', scope: 'worker', runId: 'r1', actorLabel: '工人·改登录页' });
  }, 20000);

  it('当前模型收不了图片（没勾看图，或网关拒收过）：截图照样存成附件给用户看，模型只拿文字', async () => {
    const bridge = await stubBridge();
    const c = ctx(() => bridge, false);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });
    expect(r.isError).toBeFalsy();
    expect(r.content.some((p) => p.type === 'image')).toBe(false);
    expect(r.content[0].text).toContain('当前模型收不了图片');
    expect(c.saved).toHaveLength(1);
    expect(c.events.some((e) => e.t === 'browser_shot')).toBe(true);
  }, 20000);

  it('点击：按编号操作，原样转给桥；没有截图时只回文字，不发截图事件', async () => {
    const bridge = await stubBridge({
      body: { ok: true, action: 'click', url: 'http://127.0.0.1:9/', title: '页面标题', message: '点击了 [1] button 「登录」', page: '页面：页面标题' },
    });
    const c = ctx(() => bridge);
    const r = await run(c.tool, { action: 'click', ref: 1 });
    expect(r.isError).toBeFalsy();
    expect(r.content).toHaveLength(1);
    expect(r.content[0].text).toContain('点击了 [1] button 「登录」');
    expect(bridge.seen[0].body).toMatchObject({ action: 'click', ref: 1 });
    expect(c.saved).toHaveLength(0);
    expect(c.events.filter((e) => e.t === 'browser_shot')).toHaveLength(0);
  }, 20000);

  it('intent 原样转给桥；「这一步之后的变化」排在页面摘要前面，模型先核对这一步有没有达到目的', async () => {
    const bridge = await stubBridge({
      body: {
        ok: true,
        action: 'click',
        url: 'http://127.0.0.1:9/',
        title: '写文章',
        message: '点击了 [1] button 「发布文章」',
        changes: '这一步之后的变化：\n- 弹出了「发布文章」',
        page: '页面：写文章\n可操作元素（用 ref 编号点击 / 输入）：\n[7] textbox "添加文章标签"',
      },
    });
    const c = ctx(() => bridge);
    const r = await run(c.tool, { action: 'click', ref: 1, intent: '打开发布弹窗' });
    expect(r.isError).toBeFalsy();
    expect(bridge.seen[0].body).toMatchObject({ action: 'click', ref: 1, intent: '打开发布弹窗' });
    const text = r.content[0].text ?? '';
    expect(text).toContain('- 弹出了「发布文章」');
    expect(text.indexOf('这一步之后的变化')).toBeLessThan(text.indexOf('页面：写文章'));
  }, 20000);

  it('用户接手了浏览器（423）：把原因交给模型，让它停下来等用户', async () => {
    const bridge = await stubBridge({ status: 423, body: { error: '用户点了「我来接手」，正在自己操作这个浏览器。先别再调用 browser' } });
    const c = ctx(() => bridge);
    const r = await run(c.tool, { action: 'type', ref: 2, text: 'abc' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('输入没成功：用户点了「我来接手」');
  }, 20000);

  it('工具说明里教了做法：写 intent、看变化、撤掉重来、撤不回的操作先截图核对', () => {
    const c = ctx(() => null);
    const desc = (c.tool as { description: string }).description;
    for (const s of ['intent', '这一步之后的变化', '撤掉重来', '先 screenshot 核对', '我来接手']) expect(desc).toContain(s);
  });

  it('没有桥接（只跑 server 时）：明确报错，不假装成功', async () => {
    const c = ctx(() => null);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('没有可用的内置浏览器');
    expect(c.saved.length).toBe(0);
    expect(c.events.length).toBe(0);
  }, 20000);

  it('网址不是 http(s)、动作不认识：直接拒绝', async () => {
    const c = ctx(() => ({ baseUrl: 'http://127.0.0.1:1', token: 'tk' }));
    const r = await run(c.tool, { url: 'file:///C:/Windows' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('http:// 或 https://');
    const bad = await run(c.tool, { action: 'teleport' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('action 只能是');
  }, 20000);

  it('桥接返回错误码：把原因透传出来，模型知道下一步怎么办', async () => {
    const bridge = await stubBridge({ status: 422, body: { error: '[5] 已经失效（页面变了或换了页面）。先用 action=snapshot 重新读一遍页面' } });
    const c = ctx(() => bridge);
    const r = await run(c.tool, { action: 'click', ref: 5 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('点击没成功');
    expect(r.content[0].text).toContain('action=snapshot');
  }, 20000);

  it('上传文件：路径先按工作目录换成绝对路径、核对能不能传，再交给桥；不能传的不发给桥', async () => {
    const work = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'maban-browser-upload-')));
    onTestFinished(() => rmSync(work, { recursive: true, force: true }));
    writeFileSync(path.join(work, 'cover.png'), 'png');
    const bridge = await stubBridge({
      body: { ok: true, action: 'upload', url: 'http://127.0.0.1:9/', title: '发文章', message: '在 [3] button "上传封面" 里选了 1 个文件：cover.png', page: '页面：发文章' },
    });
    const tool = createBrowserTool({
      taskId: () => 't_browser001',
      saveShot: async () => ({ id: 'a_x00001', name: 'x', mime: 'image/png', size: 0, kind: 'image' }),
      onEvent: () => undefined,
      scope: () => ({ scope: 'supervisor' as const }),
      bridge: () => bridge,
      uploadScope: () => ({ cwd: work, roots: [work], dataDir: path.join(work, '.data'), dataAllow: [], allowOutside: false }),
      timeoutMs: 5000,
    });
    const r = await run(tool, { action: 'upload', ref: 3, paths: ['cover.png'], intent: '上传封面图' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('选了 1 个文件：cover.png');
    expect(bridge.seen[0].body).toMatchObject({ action: 'upload', ref: 3, paths: [path.join(work, 'cover.png')], intent: '上传封面图' });

    const outside = await run(tool, { action: 'upload', paths: [path.join(os.homedir(), '.ssh', 'id_rsa')] });
    expect(outside.isError).toBe(true);
    expect(outside.content[0].text).toContain('上传文件没成功：不能上传');
    expect(outside.content[0].text).toContain('请用户把文件在对话里附上');
    expect(bridge.seen).toHaveLength(1);

    // 没给能传的范围（例如别的调用方）：不能 upload
    const c = ctx(() => bridge);
    const none = await run(c.tool, { action: 'upload', paths: ['cover.png'] });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toContain('这里不能用 upload');
    expect(bridge.seen).toHaveLength(1);
  }, 20000);

  it('工具说明里讲了 upload：不弹系统窗口、点开上传按钮后直接 upload、能传哪些文件', () => {
    const desc = (ctx(() => null).tool as { description: string }).description;
    for (const s of ['upload：', '不会弹出系统的选择文件窗口', '接着直接 upload', '用户在对话里附上的文件', 'showOpenFilePicker / showDirectoryPicker', '跨域内嵌页面（iframe）里的上传控件']) expect(desc).toContain(s);
  });
});

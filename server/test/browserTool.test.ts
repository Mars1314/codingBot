import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserTool } from '../src/engine/browserTool.js';
import type { AttachmentMeta, UiEvent } from '../src/types.js';

/**
 * 内置浏览器工具：桥接（桌面版 Electron）用桩服务代替，验证「打开→截图→落附件→发事件」这条链路，
 * 以及桥接不可用时的诚实报错。
 */

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD/ALX0ZQAAAABJRU5ErkJggg==';

const servers: http.Server[] = [];

async function stubBridge(opts: { token?: string; status?: number; body?: unknown } = {}) {
  const server = http.createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      const text = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(text);
    };
    if (req.headers['x-bridge-token'] !== (opts.token ?? 'tk')) return send(403, { error: '令牌不对' });
    if (req.url !== '/shot') return send(404, { error: '没有这个接口' });
    send(opts.status ?? 200, opts.body ?? { ok: true, url: 'http://127.0.0.1:9/', title: '页面标题', text: '正文第一段', png: PNG_1x1 });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, token: opts.token ?? 'tk' };
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

type ExecResult = { isError?: boolean; content: Array<{ text: string }> };

/** pi 的 execute 有 5 个参数，测试只关心前两个，这里统一包一层避免签名噪音 */
function run(tool: unknown, params: Record<string, unknown>): Promise<ExecResult> {
  const exec = (tool as { execute: (...a: unknown[]) => Promise<ExecResult> }).execute;
  return exec.call(tool, 'c1', params, undefined, undefined, undefined);
}

function ctx(bridge: () => { baseUrl: string; token: string } | null) {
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
      bridge,
      timeoutMs: 5000,
    }),
  };
}

describe('内置浏览器工具 browser', () => {
  it('成功：截图存成附件、发出 browser_shot 事件，并把标题/正文回给模型', async () => {
    const bridge = await stubBridge();
    const c = ctx(() => bridge);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });

    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('页面标题');
    expect(r.content[0].text).toContain('正文第一段');

    expect(c.saved.length).toBe(1);
    expect(c.saved[0].name).toMatch(/^browser-.*\.png$/);
    expect(c.saved[0].bytes).toBeGreaterThan(0);

    const ev = c.events.find((e) => e.t === 'browser_shot');
    expect(ev).toBeTruthy();
    expect(ev && 'title' in ev ? ev.title : '').toBe('页面标题');
    expect(ev && 'attachment' in ev ? ev.attachment.id : '').toBe('a_shot0001');
    expect(ev && 'runId' in ev ? ev.runId : '').toBe('r1');
  }, 20000);

  it('没有桥接（只跑 server 时）：明确报错，不假装成功', async () => {
    const c = ctx(() => null);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('没有可用的内置浏览器');
    expect(c.saved.length).toBe(0);
    expect(c.events.length).toBe(0);
  }, 20000);

  it('网址不是 http(s)：直接拒绝', async () => {
    const c = ctx(() => ({ baseUrl: 'http://127.0.0.1:1', token: 'tk' }));
    const r = await run(c.tool, { url: 'file:///C:/Windows' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('http:// 或 https://');
  }, 20000);

  it('桥接返回错误码：把原因透传出来', async () => {
    const bridge = await stubBridge({ status: 500, body: { error: '窗口被关了' } });
    const c = ctx(() => bridge);
    const r = await run(c.tool, { url: 'http://127.0.0.1:9/' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('窗口被关了');
  }, 20000);
});

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { auditPage, createPageAuditTool } from '../src/engine/pageAudit.js';
import type { BrowserBridge } from '../src/engine/browserTool.js';
import type { UiEvent } from '../src/types.js';

/**
 * inspect_page（质量审查工具）：桥接用桩服务代替，验证
 * 「带令牌请求 → 解析结构化问题 → 发事件 → 给模型可执行的结论」这条链路，
 * 以及各种失败情况都要诚实报错、不许假装通过。
 */

const servers: http.Server[] = [];
let lastAuth = '';

async function stubBridge(payload: unknown, status = 200): Promise<BrowserBridge> {
  const server = http.createServer((req, res) => {
    lastAuth = String(req.headers['x-bridge-token'] ?? '');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, token: 'tk-1' };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

const tool = (bridge: BrowserBridge | null, events: UiEvent[]) =>
  createPageAuditTool({
    taskId: () => 't_test1',
    onEvent: (e) => events.push(e),
    scope: () => ({ scope: 'supervisor' as const }),
    bridge: () => bridge,
  });

const run = async (t: ReturnType<typeof tool>, params: Record<string, unknown>) =>
  (await (t as unknown as { execute: (id: string, p: Record<string, unknown>, s?: AbortSignal) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }).execute('id', params)) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };

describe('inspect_page', () => {
  it('发现问题时如实报未通过，并把问题清单交给模型', async () => {
    const bridge = await stubBridge({
      url: 'http://127.0.0.1:5173/',
      title: '我的页面',
      ok: false,
      issues: [
        { kind: 'h-overflow', detail: '页面横向溢出 12px（视口 1280px）' },
        { kind: 'tiny-target', selector: 'button.icon', detail: '点击区 18×18px，小于 24px' },
      ],
      counts: { elements: 120, clickable: 8, textLen: 300, viewport: 1280 },
      consoleErrors: 2,
    });
    const events: UiEvent[] = [];
    const out = await run(tool(bridge, events), { url: 'http://127.0.0.1:5173/' });

    expect(lastAuth).toBe('tk-1');
    expect(out.isError).toBe(true);
    const text = out.content[0]!.text;
    expect(text).toContain('质量审查未通过');
    expect(text).toContain('横向溢出');
    expect(text).toContain('点击区 18×18px');
    expect(text).toContain('2 条控制台错误');
    expect(text).toContain('有 1 个必修问题');
    expect(text).toContain('建议核对 1 条');
    expect(text).toContain('不要带着必修问题向用户交付');

    const ev = events.find((e) => e.t === 'audit');
    expect(ev).toBeTruthy();
    if (ev && ev.t === 'audit') {
      expect(ev.ok).toBe(false);
      expect(ev.issues).toHaveLength(2);
      expect(ev.issues.map((i) => i.level)).toEqual(['error', 'warn']);
      expect(ev.counts?.viewport).toBe(1280);
      expect(ev.consoleErrors).toBe(2);
    }
  });

  it('只有「建议核对」的推测项：判通过（不挡收工），但把这些项列给模型对照截图判断', async () => {
    const bridge = await stubBridge({
      url: 'http://127.0.0.1:5173/',
      title: '我的页面',
      ok: false,
      issues: [
        { kind: 'tiny-target', selector: 'a.inline', detail: '点击区 18×18px，小于 24px' },
        { kind: 'penetrates', selector: 'svg line', detail: '这条线穿进了 circle 内部（疑似穿模，请对照截图核对）' },
        { kind: 'out-of-view', selector: 'div.drawer', detail: '右边缘 1500px 超出视口 1280px' },
      ],
      counts: { elements: 80, clickable: 6, textLen: 200, viewport: 1280 },
      consoleErrors: 0,
    });
    const events: UiEvent[] = [];
    const out = await run(tool(bridge, events), { url: 'http://127.0.0.1:5173/' });
    expect(out.isError).toBeFalsy();
    const text = out.content[0]!.text;
    expect(text).toContain('质量审查通过（没有必修问题）');
    expect(text).toContain('建议核对 3 条');
    expect(text).toContain('疑似穿模');
    const ev = events.find((e) => e.t === 'audit');
    expect(ev && ev.t === 'audit' ? ev.ok : null).toBe(true);
  });

  it('没问题时给通过，且事件里 ok=true', async () => {
    const bridge = await stubBridge({
      url: 'http://127.0.0.1:5173/',
      title: '我的页面',
      ok: true,
      issues: [],
      counts: { elements: 40, clickable: 3, textLen: 88, viewport: 1280 },
      consoleErrors: 0,
    });
    const events: UiEvent[] = [];
    const out = await run(tool(bridge, events), { url: 'http://127.0.0.1:5173/', width: 1280, height: 720 });

    expect(out.isError).toBeFalsy();
    expect(out.content[0]!.text).toContain('质量审查通过');
    const ev = events.find((e) => e.t === 'audit');
    expect(ev && ev.t === 'audit' ? ev.ok : null).toBe(true);
  });

  it('桥上出错时报错而不是当作通过', async () => {
    const bridge = await stubBridge({ error: '页面打不开' }, 500);
    const out = await run(tool(bridge, []), { url: 'http://127.0.0.1:1/' });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.text).toContain('质量审查没跑起来');
    expect(out.content[0]!.text).toContain('HTTP 500');
  });

  it('没有内置浏览器时明确说明，不当成通过', async () => {
    const out = await run(tool(null, []), { url: 'http://127.0.0.1:5173/' });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.text).toContain('内置浏览器');
    expect(out.content[0]!.text).toContain('不能只靠');
  });

  it('网址不合规时直接拒绝，不去打桥', async () => {
    const out = await run(tool({ baseUrl: 'http://127.0.0.1:1', token: 'x' }, []), { url: 'file:///etc/passwd' });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.text).toContain('http:// 或 https://');
  });
});

describe('auditPage', () => {
  it('issues 不为空时 ok 一定是 false（不信桥自己报的 ok）', async () => {
    const bridge = await stubBridge({ url: 'http://x/', title: '', ok: true, issues: [{ kind: 'blank', detail: '空白' }] });
    const out = await auditPage({ taskId: 't_test1', url: 'http://x/' }, bridge);
    expect(out.ok).toBe(false);
    expect(out.consoleErrors).toBe(0);
  });
});

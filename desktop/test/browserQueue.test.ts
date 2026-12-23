import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserQueue } from '../src/browserQueue';
import { startBrowserBridge, type BridgeHandle } from '../src/browserBridge';
import type { SessionBrowserManager } from '../src/sessionBrowser';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait };
}

describe('会话浏览器并发导航', () => {
  it('同一任务按顺序运行，前一次失败后队列仍可继续', async () => {
    const queue = new BrowserQueue();
    const gate = latch();
    const starts: number[] = [];
    const first = queue.run('a', async () => {
      starts.push(1);
      await gate.wait;
      throw new Error('页面打不开');
    });
    const next = queue.run('a', async () => starts.push(2));
    const last = queue.run('a', async () => starts.push(3));
    await Promise.resolve();
    expect(starts).toEqual([1]);
    gate.release();
    await expect(first).rejects.toThrow('页面打不开');
    await Promise.all([next, last]);
    expect(starts).toEqual([1, 2, 3]);
  });

  let bridge: BridgeHandle;
  afterEach(async () => { await bridge?.close(); });

  function post(route: string, taskId: string, page: string) {
    return fetch(bridge.baseUrl + route, {
      method: 'POST',
      headers: { 'x-bridge-token': bridge.token, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, url: 'https://example.com/' + page }),
    });
  }

  function mockBrowsers() {
    const gate = latch();
    const pages = new Map<string, string>();
    const browsers = {
      has: vi.fn((id: string) => pages.has(id)),
      close: (id: string) => pages.delete(id),
      act: vi.fn(async ({ taskId, url }: { taskId: string; url: string }) => {
        pages.set(taskId, url);
        if (url.endsWith('/slow')) await gate.wait;
        const current = pages.get(taskId);
        if (!current) throw new Error('已关闭');
        return {
          ok: true,
          action: 'open',
          tabId: 'tab_1',
          tabOwner: '班头',
          url: current,
          title: current,
          message: '打开了 ' + current,
          page: current,
          viewport: { width: 1280, height: 900 },
          shot: { data: Buffer.from(current), mime: 'image/jpeg', width: 1, height: 1 },
          actions: [],
        };
      }),
      inspect: vi.fn(async (id: string, { url }: { url: string }) => {
        pages.set(id, url);
        return { ok: true, url };
      }),
    };
    return { gate, browsers, manager: browsers as unknown as SessionBrowserManager };
  }

  it('同任务审查不会覆盖截图中的页面，其他任务可先返回', async () => {
    const { gate, browsers, manager } = mockBrowsers();
    bridge = await startBrowserBridge({ browsers: manager });
    const shot = post('/shot', 'a', 'slow');
    try {
      await vi.waitFor(() => expect(browsers.act).toHaveBeenCalledTimes(1));
      const audit = post('/audit', 'a', 'audit');
      await vi.waitFor(() => expect(browsers.has).toHaveBeenCalledTimes(2));
      const other = await post('/shot', 'b', 'other');
      expect(await other.json()).toMatchObject({ url: 'https://example.com/other' });
      expect(browsers.inspect).not.toHaveBeenCalled();
      gate.release();
      expect(await (await shot).json()).toMatchObject({ png: Buffer.from('https://example.com/slow').toString('base64') });
      expect(await (await audit).json()).toMatchObject({ url: 'https://example.com/audit' });
    } finally {
      gate.release();
    }
  });

  it('关闭页面不等截图，已排队的工单不会重新打开它', async () => {
    const { gate, browsers, manager } = mockBrowsers();
    bridge = await startBrowserBridge({ browsers: manager });
    const shot = post('/shot', 'a', 'slow');
    try {
      await vi.waitFor(() => expect(browsers.act).toHaveBeenCalledTimes(1));
      const queued = post('/shot', 'a', 'queued');
      await vi.waitFor(() => expect(browsers.has).toHaveBeenCalledTimes(2));
      expect((await post('/close', 'a', '')).status).toBe(200);
      gate.release();
      expect((await shot).ok).toBe(false);
      expect((await queued).status).toBe(409);
      expect(browsers.act).toHaveBeenCalledTimes(1);
      expect((await post('/shot', 'a', 'new')).ok).toBe(true);
    } finally {
      gate.release();
    }
  });
});

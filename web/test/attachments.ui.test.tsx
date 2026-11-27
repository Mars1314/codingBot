// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider } from '../src/store';
import { Composer } from '../src/components/Composer';
import type { ModelInfo, Settings } from '../src/types';

/** 用户要求 W1：输入框支持粘贴/拖拽/选择文件上传附件 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
const SETTINGS: Settings = {
  supervisor: ref('p1', 'sup'),
  worker: ref('p1', 'wrk'),
  maxConcurrentTasks: 3,
  maxWorkerRunsPerTask: 20,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};

/** sup 模型能不能看图由变量控制 */
let supInput: ('text' | 'image')[] = ['text'];
const models = (): ModelInfo[] => [
  { provider: 'p1', providerName: '甲', id: 'sup', name: 'Sup', reasoning: true, thinkingLevels: ['off', 'low'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: supInput },
  { provider: 'p1', providerName: '甲', id: 'wrk', name: 'Wrk', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
];

type Calls = Array<{ method: string; url: string; body?: Record<string, unknown> }>;
let calls: Calls = [];
let uploadStatus = 201;
let uploadResponder: ((name: string) => unknown) | null = null;

class FakeXHR {
  static last: FakeXHR | null = null;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  status = 0;
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private headers: Record<string, string> = {};
  constructor() {
    FakeXHR.last = this;
  }
  open() {}
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  send(body: unknown) {
    const name = decodeURIComponent(this.headers['x-filename'] ?? 'file');
    // 模拟进度
    setTimeout(() => this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 }), 0);
    setTimeout(() => {
      if (uploadStatus >= 200 && uploadStatus < 300) {
        this.status = uploadStatus;
        const meta = uploadResponder ? uploadResponder(name) : { id: 'a_upload001', name, mime: 'image/png', size: (body as File).size, kind: name.endsWith('.png') ? 'image' : 'text' };
        this.responseText = JSON.stringify(meta);
        this.onload?.();
      } else {
        this.status = uploadStatus;
        this.responseText = JSON.stringify({ error: '文件太大' });
        this.onload?.();
      }
    }, 0);
  }
  abort() {
    this.onabort?.();
  }
}

const mkFile = (name: string, sizeBytes: number, type = 'application/octet-stream') => {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: sizeBytes });
  return f;
};

beforeEach(() => {
  calls = [];
  uploadStatus = 201;
  uploadResponder = null;
  supInput = ['text'];
  FakeXHR.last = null;
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const routes: Record<string, unknown> = {
      'GET /api/settings': SETTINGS,
      'GET /api/models': models(),
      'GET /api/providers': [],
      'GET /api/projects': [],
      'GET /api/tasks': [],
    };
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200 });
    if (method !== 'GET') return new Response(JSON.stringify({ id: 't_new1' }), { status: 200 });
    return new Response(JSON.stringify({ error: 'nf' }), { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
    onmessage: unknown = null;
    onclose: unknown = null;
    send() {}
    close() {}
  };
  // jsdom 没有这些
  if (!URL.createObjectURL) URL.createObjectURL = () => 'blob:mock';
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => {};
});
afterEach(() => cleanup());

const mountHome = () => render(<AppProvider><Composer mode="home" /></AppProvider>);

const typeText = (t: string) => {
  const ta = document.querySelector('textarea')!;
  fireEvent.change(ta, { target: { value: t } });
};

const paste = (files: File[]) => {
  const ta = document.querySelector('textarea')!;
  const ev = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData?: unknown };
  Object.defineProperty(ev, 'clipboardData', { value: { files, getData: () => '' } });
  fireEvent(ta, ev);
  return ev;
};

describe('W1 输入框附件', () => {
  it('粘贴图片会触发上传并显示文件名', async () => {
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    typeText('看看这张图');
    paste([mkFile('shot.png', 1024, 'image/png')]);

    // 上传完成后能读到元数据，卡片上有文件名
    await waitFor(() => expect(screen.getByText('shot.png')).toBeTruthy(), { timeout: 3000 });
    expect(FakeXHR.last).toBeTruthy();
  }, 20000);

  it('粘贴纯文字不受影响（不拦截、不上传）', async () => {
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    const ev = paste([]);
    // 没有文件时不 preventDefault，保持浏览器默认粘贴行为
    expect(ev.defaultPrevented).toBe(false);
    expect(FakeXHR.last).toBeNull();
  }, 20000);

  it('超过大小限制：直接提示，不上传', async () => {
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    paste([mkFile('big.png', 6 * 1024 * 1024, 'image/png')]);
    // 6MB 图片超过 5MB：被前端拦下，既不上传也不产生卡片（提示走 toast，不在卡片里）
    await new Promise((r) => setTimeout(r, 150));
    expect(FakeXHR.last).toBeNull();
    expect(screen.queryByText('big.png')).toBeNull();
  }, 20000);

  it('主模型不能看图时：卡片标红并提示，发送被拒绝', async () => {
    supInput = ['text']; // 主模型只看文字
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    typeText('看图');
    paste([mkFile('pic.png', 1024, 'image/png')]);
    await waitFor(() => expect(screen.getByText(/当前主模型不支持看图/)).toBeTruthy(), { timeout: 3000 });

    // 点发送：不应发出 createTask
    const sendBtn = document.querySelector('button[title="发送"]') as HTMLButtonElement;
    fireEvent.click(sendBtn);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/tasks')).toBe(false);
  }, 20000);

  it('上传失败可以点重试', async () => {
    uploadStatus = 413;
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    paste([mkFile('a.txt', 100)]);
    await waitFor(() => expect(screen.getByText(/文件太大/)).toBeTruthy(), { timeout: 3000 });
    // 有「重试」按钮
    const retry = screen.getByLabelText(/重试 a\.txt/);
    uploadStatus = 201;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByText(/文件太大/)).toBeNull(), { timeout: 3000 });
  }, 20000);

  it('可以移除附件', async () => {
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    paste([mkFile('b.txt', 100)]);
    await waitFor(() => expect(screen.getByText('b.txt')).toBeTruthy(), { timeout: 3000 });
    fireEvent.click(screen.getByLabelText(/移除 b\.txt/));
    await waitFor(() => expect(screen.queryByText('b.txt')).toBeNull(), { timeout: 3000 });
  }, 20000);

  it('发送时请求里带 attachmentIds', async () => {
    mountHome();
    await waitFor(() => expect(document.querySelector('textarea')).toBeTruthy());
    typeText('带附件');
    paste([mkFile('c.txt', 100)]);
    await waitFor(() => expect(screen.getByText('c.txt')).toBeTruthy(), { timeout: 3000 });
    // 等上传完成（进度变 100 后卡片显示大小）
    await waitFor(() => expect(screen.getByText(/1 KB|0 KB/)).toBeTruthy(), { timeout: 3000 });

    // 填项目路径（首页必填）
    const pathInput = screen.getByPlaceholderText(/项目目录的完整路径/);
    fireEvent.change(pathInput, { target: { value: 'D:\\proj' } });

    fireEvent.click(document.querySelector('button[title="发送"]') as HTMLButtonElement);
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url === '/api/tasks');
      expect(post).toBeTruthy();
      expect((post!.body as { attachmentIds?: string[] }).attachmentIds).toEqual(['a_upload001']);
    }, { timeout: 3000 });
  }, 20000);
});

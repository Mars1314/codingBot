// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider } from '../src/store';
import { TaskView } from '../src/components/TaskView';
import { buildTimeline } from '../src/timeline';
import type { ModelInfo, Settings, StoredEvent, TaskRecord, UiEvent } from '../src/types';

/** W2：时间线里显示附件（图片缩略图 + 点击放大 + Esc 关闭；其它文件可下载） */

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
const MODELS: ModelInfo[] = [
  { provider: 'p1', providerName: '甲', id: 'sup', name: 'Sup', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
  { provider: 'p1', providerName: '甲', id: 'wrk', name: 'Wrk', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
];
const TASK: TaskRecord = {
  id: 't_aa000001',
  title: '看附件',
  projectPath: 'D:\\projA',
  workDir: 'D:\\projA',
  isolation: 'none',
  branch: null,
  status: 'idle',
  createdAt: 1,
  updatedAt: 2,
  models: { supervisor: ref('p1', 'sup'), worker: ref('p1', 'wrk') },
  cost: { supervisor: 0, worker: 0 },
  supervisorSessionFile: null,
  workerRuns: [],
  pinned: false,
  archived: false,
  titleEdited: false,
  unread: false,
  permissionMode: 'auto-edit',
  baseCommit: null,
  mergedAt: null,
  mergeCommit: null,
};

const ev = (seq: number, event: UiEvent): StoredEvent => ({ taskId: TASK.id, seq, ts: seq, event });

class FakeWS {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send() {}
  close() {}
}

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const u = String(url).split('?')[0];
    const routes: Record<string, unknown> = {
      'GET /api/settings': SETTINGS,
      'GET /api/models': MODELS,
      'GET /api/providers': [],
      'GET /api/projects': [],
      'GET /api/tasks': [TASK],
      [`GET /api/tasks/${TASK.id}`]: {
        task: TASK,
        events: [
          ev(1, {
            t: 'user',
            text: '看一下这两张',
            attachments: [
              { id: 'a_img00001', name: 'shot.png', mime: 'image/png', size: 2048, kind: 'image' },
              { id: 'a_txt00001', name: 'note.txt', mime: 'text/plain', size: 1024, kind: 'text' },
            ],
          }),
        ],
        pendingApprovals: [],
        context: null,
      },
    };
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
  location.hash = `#/task/${TASK.id}`;
});
afterEach(() => cleanup());

describe('W2 时间线附件', () => {
  it('timeline 把 user 事件的 attachments 带上；没有时不带这个字段', () => {
    const withAtt = buildTimeline([
      ev(1, { t: 'user', text: 'hi', attachments: [{ id: 'a_img00001', name: 'x.png', mime: 'image/png', size: 1, kind: 'image' }] }),
    ]).items;
    expect(withAtt[0]).toMatchObject({ kind: 'user', text: 'hi' });
    expect((withAtt[0] as { attachments?: unknown[] }).attachments).toHaveLength(1);

    const without = buildTimeline([ev(1, { t: 'user', text: 'hi' })]).items;
    expect((without[0] as { attachments?: unknown }).attachments).toBeUndefined();
  });

  it('用户消息下渲染图片缩略图和文件卡片；点图片放大，Esc 关闭', async () => {
    render(<AppProvider><TaskView /></AppProvider>);

    // 等消息出现
    await waitFor(() => expect(screen.getByText('看一下这两张')).toBeTruthy(), { timeout: 5000 });

    // 图片缩略图：img 的 src 指向下载接口
    const thumb = document.querySelector('img[alt="shot.png"]') as HTMLImageElement;
    expect(thumb).toBeTruthy();
    expect(thumb.getAttribute('src')).toBe(`/api/tasks/${TASK.id}/attachments/a_img00001`);

    // 文本文件渲染成下载链接
    const link = screen.getByTitle('下载 note.txt') as HTMLAnchorElement;
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(`/api/tasks/${TASK.id}/attachments/a_txt00001`);
    expect(link.getAttribute('download')).toBe('note.txt');

    // 点击缩略图 → 出现大图预览
    fireEvent.click(thumb.closest('button')!);
    await waitFor(() => expect(screen.getByRole('dialog', { name: '图片预览' })).toBeTruthy(), { timeout: 3000 });

    // Esc 关闭
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull(), { timeout: 3000 });
  }, 20000);
});

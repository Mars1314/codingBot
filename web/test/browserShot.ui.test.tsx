// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserShot } from '../src/components/BrowserShot';
import { ChangesPanel } from '../src/components/ChangesPanel';

/** W7：内置浏览器截图卡片 + 变更记录列表 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('W7 内置浏览器截图', () => {
  it('显示标题、网址和附件图片，点图片看大图', () => {
    render(
      <BrowserShot
        taskId="t_shot00001"
        url="http://127.0.0.1:5173/"
        title="首页"
        attachment={{ id: 'a_img0001', name: 'browser.png', mime: 'image/png', size: 1024, kind: 'image' }}
        text="正文摘要"
      />,
    );
    expect(screen.getByText('首页')).toBeTruthy();
    expect(screen.getByText('http://127.0.0.1:5173/')).toBeTruthy();
    expect(screen.getByText('正文摘要')).toBeTruthy();

    const img = screen.getByAltText('首页');
    expect(img.getAttribute('src')).toBe('/api/tasks/t_shot00001/attachments/a_img0001');

    fireEvent.click(screen.getByTitle('点击看大图'));
    // 大图模式下会多出一张图
    expect(screen.getAllByAltText('首页').length).toBe(2);
  });
});

describe('W7 变更记录', () => {
  const history = [
    { ts: 1732700000000, runId: 'w1', title: '改登录页', files: 2, additions: 5, deletions: 1, paths: ['src/a.ts', 'src/b.ts'] },
    { ts: 1732700100000, runId: 'w2', title: '加测试', files: 1, additions: 12, deletions: 0, paths: ['test/a.test.ts'] },
  ];

  it('列出历史记录，点一条展开改动文件', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ available: true, files: [], diff: '', truncated: false, history }), { status: 200 }),
    ) as unknown as typeof fetch;

    render(<ChangesPanel taskId="t_chg000001" onClose={() => undefined} />);
    expect(await screen.findByText('变更记录（每个工单一条，最新在上）')).toBeTruthy();
    // 最新在上
    const titles = screen.getAllByText(/改登录页|加测试/).map((n) => n.textContent);
    expect(titles).toEqual(['加测试', '改登录页']);

    fireEvent.click(screen.getByText('改登录页'));
    expect(screen.getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByText('src/b.ts')).toBeTruthy();
  });

  it('没有记录时不显示这一块', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ available: true, files: [], diff: '', truncated: false, history: [] }), { status: 200 }),
    ) as unknown as typeof fetch;

    render(<ChangesPanel taskId="t_chg000002" onClose={() => undefined} />);
    await screen.findByText('改动');
    expect(screen.queryByText('变更记录（每个工单一条，最新在上）')).toBeNull();
  });
});

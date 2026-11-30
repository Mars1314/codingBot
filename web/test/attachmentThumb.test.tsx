// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AttachmentStrip } from '../src/components/AttachmentStrip';
import type { PendingAttachment } from '../src/components/AttachmentStrip';

/**
 * 粘贴/选择的图片，缩略图必须真能显示。
 *
 * 用户反馈：「复制过来的图片展示不出来」。
 * 根因是页面 CSP 的 img-src 只放了 'self' data:，而缩略图是 URL.createObjectURL 出来的 blob:，
 * 被浏览器直接拦掉，于是每张图都是破图。
 *
 * 这里钉两件事：
 * 1) 面板里的缩略图确实用 blob: 地址渲染（配合 CSP 放行 blob: 才有效，CSP 有服务端测试兜着）；
 * 2) 万一还是加载不出来，退回占位，而不是浏览器那个破图图标。
 */

const img = (over: Partial<PendingAttachment> = {}): PendingAttachment => ({
  localId: 'local-1',
  name: 'image.png',
  // 上传完成的附件带 meta：组件靠它判断是不是图片，不给的话会去猜 file 类型
  meta: { id: 'a_img00001', name: 'image.png', mime: 'image/png', size: 2048, kind: 'image' },
  progress: 100,
  status: 'done',
  // 组件要求带原始 File（重试上传要用）
  file: new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' }),
  previewUrl: 'blob:http://127.0.0.1:1234/abc-123',
  ...over,
});

// 每个用例渲染独立的 DOM，否则上一条留下的 img 会被下一条的 querySelector 抓到
afterEach(cleanup);

describe('附件缩略图', () => {
  it('图片用 blob: 预览地址渲染，不是空的也不是文件名', () => {
    render(<AttachmentStrip items={[img()]} onRemove={() => {}} onRetry={() => {}} modelAcceptsImages />);
    const el = document.querySelector('img[alt="image.png"]') as HTMLImageElement;
    expect(el).toBeTruthy();
    expect(el.getAttribute('src')).toBe('blob:http://127.0.0.1:1234/abc-123');
  });

  it('加载失败时退回占位，不显示破图', async () => {
    render(<AttachmentStrip items={[img()]} onRemove={() => {}} onRetry={() => {}} modelAcceptsImages />);
    const el = document.querySelector('img[alt="image.png"]') as HTMLImageElement;
    fireEvent.error(el);
    await waitFor(() => expect(document.querySelector('img[alt="image.png"]')).toBeNull());
    // 退回占位图标（文件名那行也有 title，所以按内容判断，别用 getByTitle）
    expect(document.body.textContent).toContain('🖼️');
  });

  it('没有预览地址的图片走文件占位（不会渲染一个空 src）', () => {
    render(
      <AttachmentStrip items={[img({ previewUrl: undefined })]} onRemove={() => {}} onRetry={() => {}} modelAcceptsImages />,
    );
    expect(document.querySelector('img')).toBeNull();
  });
});

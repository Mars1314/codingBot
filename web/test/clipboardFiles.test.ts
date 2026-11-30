import { describe, expect, it } from 'vitest';
import { filesFromClipboard, hasUnreachableImage } from '../src/clipboardFiles';

/**
 * 粘贴取文件的回归测试。
 *
 * 用户反馈：「我是复制到输入框里面的，输入框里面没有回显」。
 * 根因：onPaste 只读 clipboardData.files，而 Windows 截图工具 / QQ / 微信 / 浏览器右键复制
 * 常常把图片放在 clipboardData.items 里（files 是空数组）→ 代码没接管、也没文本可插，输入框毫无反应。
 */

const png = (name = 'image.png', size = 2048) => new File([new Uint8Array(size)], name, { type: 'image/png' });

/** 造一个只提供 files / items 的最小剪贴板对象 */
const cd = (files: File[], items: Array<{ kind: string; getAsFile: () => File | null; type?: string }> = []) =>
  ({ files, items }) as unknown as Pick<DataTransfer, 'files' | 'items'>;

describe('filesFromClipboard', () => {
  it('files 里有图：直接取', () => {
    const f = png();
    expect(filesFromClipboard(cd([f]))).toHaveLength(1);
  });

  it('files 为空、图片只在 items 里：也能取到（这就是用户遇到的场景）', () => {
    const f = png();
    const got = filesFromClipboard(cd([], [{ kind: 'file', getAsFile: () => f, type: 'image/png' }]));
    expect(got).toHaveLength(1);
    expect(got[0].name).toBe('image.png');
  });

  it('两处给的是同一张图：去重，不会加两次', () => {
    const f = png();
    const got = filesFromClipboard(cd([f], [{ kind: 'file', getAsFile: () => f }]));
    expect(got).toHaveLength(1);
  });

  it('items 里是字符串（kind=string）：忽略，不炸', () => {
    const got = filesFromClipboard(cd([], [{ kind: 'string', getAsFile: () => null }]));
    expect(got).toEqual([]);
  });

  it('纯文本粘贴：返回空数组（保持原来的默认粘贴行为）', () => {
    expect(filesFromClipboard(cd([]))).toEqual([]);
    expect(filesFromClipboard(null)).toEqual([]);
  });

  it('两张不同的图：都留下', () => {
    const a = png('a.png', 100);
    const b = png('b.png', 200);
    const got = filesFromClipboard(cd([a], [{ kind: 'file', getAsFile: () => b }]));
    expect(got.map((f) => f.name)).toEqual(['a.png', 'b.png']);
  });
});

describe('hasUnreachableImage', () => {
  const htmlCd = (html: string | null) =>
    ({ types: html === null ? [] : ['text/html'], getData: () => html ?? '' }) as unknown as Pick<
      DataTransfer,
      'types' | 'getData'
    >;

  it('只有 <img> 富文本、没有图片数据：识别出来，好提示用户', () => {
    expect(hasUnreachableImage(htmlCd('<p>看图</p><img src="https://x/y.png">'))).toBe(true);
  });

  it('普通富文本（没有 img）：不算', () => {
    expect(hasUnreachableImage(htmlCd('<p>一段文字</p>'))).toBe(false);
  });

  it('没有 text/html：不算', () => {
    expect(hasUnreachableImage(htmlCd(null))).toBe(false);
    expect(hasUnreachableImage(null)).toBe(false);
  });
});

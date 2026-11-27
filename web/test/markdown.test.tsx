// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Markdown } from '../src/components/Markdown';

const html = (text: string) => {
  const { container } = render(<Markdown text={text} />);
  const out = container.innerHTML;
  cleanup();
  return out;
};

afterEach(() => cleanup());

describe('Markdown 安全与渲染（C1）', () => {
  it('标题、列表、表格、行内代码、代码块都能渲染', () => {
    const { container } = render(
      <Markdown text={'# 标题\n\n- 一\n- 二\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n行内 `code`\n\n```ts\nconst a = 1;\n```'} />,
    );
    expect(container.querySelector('h1')?.textContent).toBe('标题');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelector('code')).toBeTruthy();
    expect(container.querySelector('.codeblock')).toBeTruthy();
    expect(screen.getByText('复制')).toBeTruthy();
  });

  it('<script> 被当文字，不会生成 script 元素', () => {
    const out = html('<script>window.__pwned = 1</script>');
    expect(out.toLowerCase()).not.toContain('<script');
    expect((window as any).__pwned).toBeUndefined();
  });

  it('<img onerror> 不会生成 img，也不会触发 onerror', () => {
    const out = html('<img src=x onerror="window.__x=1">');
    expect(out).not.toContain('<img');
    expect((window as any).__x).toBeUndefined();
  });

  it('javascript: 链接不会被输出成可点击的 a', () => {
    const out = html('[点我](javascript:alert(1))');
    expect(out).not.toContain('href="javascript');
  });

  it('Markdown 图片不会真的发请求（只显示占位文字）', () => {
    const out = html('![截图](https://example.com/a.png)');
    expect(out).not.toContain('<img');
    expect(out).toContain('图片');
  });

  it('http 链接正常输出且带 noreferrer', () => {
    const out = html('[文档](https://example.com/doc)');
    expect(out).toContain('href="https://example.com/doc"');
    expect(out).toContain('noreferrer');
  });
});

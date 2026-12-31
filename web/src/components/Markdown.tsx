import { Children, isValidElement, memo, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { desktop } from '../platform';

import { tr, trx } from '../i18n';
function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

export function CopyButton({ text, label = tr('复制') }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded px-1.5 py-0.5 text-[calc(11px*var(--ui-scale,1))] text-fg-faint hover:bg-hover hover:text-fg"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? tr('已复制') : label}
    </button>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Children.toArray(children)[0];
  const className = isValidElement(child) ? ((child.props as { className?: string }).className ?? '') : '';
  const lang = /language-([\w+-]+)/.exec(className)?.[1] ?? '';
  const code = textOf(children).replace(/\n$/, '');
  return (
    <div className="codeblock">
      <div className="code-head">
        <span>{lang || tr('代码')}</span>
        <CopyButton text={code} />
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // 链接一律在系统浏览器里打开（桌面版拦截了页面内跳转），并且只允许 http(s)
  a: ({ href, children }) => {
    const ok = typeof href === 'string' && /^https?:\/\//i.test(href);
    return ok ? (
      <a href={href} target="_blank" rel="noreferrer noopener" onClick={() => void desktop()}>
        {children}
      </a>
    ) : (
      <span>{children}</span>
    );
  },
  // 不加载远程图片，避免模型输出的图片地址泄露信息或触发请求
  img: ({ alt }) => <span className="text-fg-faint">{trx('[图片：{p}]', { p: alt || tr('未命名') })}</span>,
};

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [[rehypeHighlight, { detect: false, ignoreMissing: true }] as [typeof rehypeHighlight, { detect: boolean; ignoreMissing: boolean }]];

/**
 * 不使用 rehype-raw，所以模型输出里的 <script>、<iframe>、onerror 等原始 HTML 只会被当成文字显示。
 * 语法高亮的语言找不到时静默忽略，不报错；流式输出阶段暂缓语法高亮，结束后再高亮以减少卡顿。
 */
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={streaming ? undefined : REHYPE_PLUGINS}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

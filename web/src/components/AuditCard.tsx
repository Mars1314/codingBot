import { useState } from 'react';
import type { AuditCounts, AuditIssue } from '../types';

const KIND_LABEL: Record<string, string> = {
  'h-overflow': '横向溢出',
  'out-of-view': '超出视口',
  'tiny-target': '点击区过小',
  overlap: '元素重叠',
  'image-broken': '图片失败',
  blank: '页面空白',
  'console-error': '控制台报错',
};

/**
 * 质量审查卡片：主模型（或打工模型自检）用 inspect_page 量过页面几何后贴出来的结论。
 * 通过就是一行 ✓；不通过直接列出问题，让用户一眼看到"哪里没做好"，而不是看模型自夸。
 */
export function AuditCard({
  url,
  title,
  ok,
  issues,
  counts,
  consoleErrors,
}: {
  url: string;
  title?: string;
  ok: boolean;
  issues: AuditIssue[];
  counts?: AuditCounts;
  consoleErrors?: number;
}) {
  const [open, setOpen] = useState(!ok);

  return (
    <div className={`my-2 rounded-xl border ${ok ? 'border-line' : 'border-err/40'} bg-surface`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-[12px]"
        title={url}
      >
        <span className={`shrink-0 rounded px-1.5 text-[11px] ${ok ? 'bg-card text-ok' : 'bg-err/15 text-err'}`}>审</span>
        <span className="shrink-0 text-fg-subtle">{ok ? '质量审查通过' : `质量审查 ${issues.length} 个问题`}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-faint">{title || url}</span>
        {consoleErrors ? <span className="shrink-0 text-[11px] text-warn">{consoleErrors} 条控制台错误</span> : null}
        <span className="shrink-0 text-[11px] text-fg-faint">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="border-t border-line/50 px-3 py-2 text-[11px]">
          <div className="mb-1 truncate text-fg-faint" title={url}>
            {url}
          </div>
          {counts && (
            <div className="mb-1 text-fg-faint">
              视口 {counts.viewport}px · {counts.elements} 个元素 · {counts.clickable} 个可点击 · 正文 {counts.textLen} 字
            </div>
          )}
          {ok ? (
            <div className="text-ok">没有横向溢出、超出视口、点击区过小或重叠、图片失败、空白页。</div>
          ) : (
            <ul className="space-y-1">
              {issues.slice(0, 12).map((it, i) => (
                <li key={i} className="flex min-w-0 gap-1.5">
                  <span className="shrink-0 rounded bg-card px-1 text-[10px] text-err">{KIND_LABEL[it.kind] ?? it.kind}</span>
                  <span className="min-w-0 flex-1 break-words text-fg-subtle">
                    {it.detail}
                    {it.selector && <span className="ml-1 text-fg-faint">（{it.selector}）</span>}
                  </span>
                </li>
              ))}
              {issues.length > 12 && <li className="text-fg-faint">…另有 {issues.length - 12} 条</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

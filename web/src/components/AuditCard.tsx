import { useState } from 'react';
import type { AuditCounts, AuditIssue } from '../types';

import { N, tr, trx } from '../i18n';
const KIND_LABEL: Record<string, string> = {
  'h-overflow': N('横向溢出'),
  'out-of-view': N('超出视口'),
  'tiny-target': N('点击区过小'),
  overlap: N('元素重叠'),
  occluded: N('被遮挡'),
  'image-broken': N('图片失败'),
  blank: N('页面空白'),
  'load-failed': N('打不开'),
  'not-ready': N('没渲染出来'),
  'audit-failed': N('审查失败'),
  'bad-viewport': N('视口异常'),
  clipped: N('被裁掉'),
  'text-clipped': N('文字被切'),
  penetrates: N('疑似穿模'),
  floating: N('疑似悬空'),
  sunken: N('疑似陷入'),
  asymmetric: N('不对称'),
  'degenerate-shape': N('图形异常'),
  'console-error': N('控制台报错'),
};

/** 老记录没有 level：当时所有问题都算必修 */
const isWarn = (i: AuditIssue) => i.level === 'warn';

function IssueList({ items, tone }: { items: AuditIssue[]; tone: 'err' | 'warn' }) {
  return (
    <ul className="space-y-1">
      {items.slice(0, 12).map((it, i) => (
        <li key={i} className="flex min-w-0 gap-1.5">
          <span className={`shrink-0 rounded bg-card px-1 text-[calc(10px*var(--ui-scale,1))] ${tone === 'err' ? 'text-err' : 'text-warn'}`}>{tr(KIND_LABEL[it.kind] ?? it.kind)}</span>
          <span className="min-w-0 flex-1 break-words text-fg-subtle">
            {it.detail}
            {it.selector && <span className="ml-1 text-fg-faint">{trx('（{selector}）', { selector: it.selector })}</span>}
          </span>
        </li>
      ))}
      {items.length > 12 && <li className="text-fg-faint">{trx('…另有 {p} 条', { p: items.length - 12 })}</li>}
    </ul>
  );
}

/**
 * 质量审查卡片：班头（或工人自检）用 inspect_page 量过页面几何后贴出来的结论。
 * 必修问题（白屏、打不开、横向溢出、坏图、可点元素重叠或被挡）有一条就不通过，直接列出来；
 * 「建议核对」是推测规则，常有误报，不挡收工，收在下面给用户和模型对照截图判断。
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
  const mustFix = issues.filter((i) => !isWarn(i));
  const warns = issues.filter(isWarn);
  const summary = ok
    ? warns.length
      ? tr('质量审查通过 · {n} 条建议核对', { n: warns.length })
      : tr('质量审查通过')
    : tr('质量审查 {p} 个必修问题', { p: mustFix.length || issues.length });

  return (
    <div className={`my-2 rounded-xl border ${ok ? 'border-line' : 'border-err/40'} bg-surface`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))]"
        title={url}
      >
        <span className={`shrink-0 rounded px-1.5 text-[calc(11px*var(--ui-scale,1))] ${ok ? 'bg-card text-ok' : 'bg-err/15 text-err'}`}>{tr('审')}</span>
        <span className="shrink-0 text-fg-subtle">{summary}</span>
        <span className="min-w-0 flex-1 truncate text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{title || url}</span>
        {consoleErrors ? <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-warn">{tr('{n} 条控制台错误', { n: consoleErrors })}</span> : null}
        <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{open ? tr('收起') : tr('展开')}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-line/50 px-3 py-2 text-[calc(11px*var(--ui-scale,1))]">
          <div>
            <div className="mb-1 truncate text-fg-faint" title={url}>
              {url}
            </div>
            {counts && (
              <div className="text-fg-faint">
                {trx('视口 {viewport}px · {elements} 个元素 · {clickable} 个可点击 · 正文 {textLen} 字', { viewport: counts.viewport, elements: counts.elements, clickable: counts.clickable, textLen: counts.textLen })}
              </div>
            )}
          </div>
          {mustFix.length > 0 ? (
            <IssueList items={mustFix} tone="err" />
          ) : (
            <div className="text-ok">{tr('没有横向溢出、白屏、打不开、坏图，可点元素没有重叠或被挡。')}</div>
          )}
          {warns.length > 0 && (
            <div>
              <div className="mb-1 text-fg-faint">{tr('建议核对（推测规则，常有误报，不挡收工）：')}</div>
              <IssueList items={warns} tone="warn" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

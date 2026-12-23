import { useState } from 'react';
import type { AuditCounts, AuditIssue } from '../types';

const KIND_LABEL: Record<string, string> = {
  'h-overflow': '横向溢出',
  'out-of-view': '超出视口',
  'tiny-target': '点击区过小',
  overlap: '元素重叠',
  occluded: '被遮挡',
  'image-broken': '图片失败',
  blank: '页面空白',
  'load-failed': '打不开',
  'not-ready': '没渲染出来',
  'audit-failed': '审查失败',
  'bad-viewport': '视口异常',
  clipped: '被裁掉',
  'text-clipped': '文字被切',
  penetrates: '疑似穿模',
  floating: '疑似悬空',
  sunken: '疑似陷入',
  asymmetric: '不对称',
  'degenerate-shape': '图形异常',
  'console-error': '控制台报错',
};

/** 老记录没有 level：当时所有问题都算必修 */
const isWarn = (i: AuditIssue) => i.level === 'warn';

function IssueList({ items, tone }: { items: AuditIssue[]; tone: 'err' | 'warn' }) {
  return (
    <ul className="space-y-1">
      {items.slice(0, 12).map((it, i) => (
        <li key={i} className="flex min-w-0 gap-1.5">
          <span className={`shrink-0 rounded bg-card px-1 text-[10px] ${tone === 'err' ? 'text-err' : 'text-warn'}`}>{KIND_LABEL[it.kind] ?? it.kind}</span>
          <span className="min-w-0 flex-1 break-words text-fg-subtle">
            {it.detail}
            {it.selector && <span className="ml-1 text-fg-faint">（{it.selector}）</span>}
          </span>
        </li>
      ))}
      {items.length > 12 && <li className="text-fg-faint">…另有 {items.length - 12} 条</li>}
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
      ? `质量审查通过 · ${warns.length} 条建议核对`
      : '质量审查通过'
    : `质量审查 ${mustFix.length || issues.length} 个必修问题`;

  return (
    <div className={`my-2 rounded-xl border ${ok ? 'border-line' : 'border-err/40'} bg-surface`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-[12px]"
        title={url}
      >
        <span className={`shrink-0 rounded px-1.5 text-[11px] ${ok ? 'bg-card text-ok' : 'bg-err/15 text-err'}`}>审</span>
        <span className="shrink-0 text-fg-subtle">{summary}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-faint">{title || url}</span>
        {consoleErrors ? <span className="shrink-0 text-[11px] text-warn">{consoleErrors} 条控制台错误</span> : null}
        <span className="shrink-0 text-[11px] text-fg-faint">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-line/50 px-3 py-2 text-[11px]">
          <div>
            <div className="mb-1 truncate text-fg-faint" title={url}>
              {url}
            </div>
            {counts && (
              <div className="text-fg-faint">
                视口 {counts.viewport}px · {counts.elements} 个元素 · {counts.clickable} 个可点击 · 正文 {counts.textLen} 字
              </div>
            )}
          </div>
          {mustFix.length > 0 ? (
            <IssueList items={mustFix} tone="err" />
          ) : (
            <div className="text-ok">没有横向溢出、白屏、打不开、坏图，可点元素没有重叠或被挡。</div>
          )}
          {warns.length > 0 && (
            <div>
              <div className="mb-1 text-fg-faint">建议核对（推测规则，常有误报，不挡收工）：</div>
              <IssueList items={warns} tone="warn" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import type { ApprovalDecision, ApprovalInfo } from '../types';

import { N, tr } from '../i18n';
const KIND_TEXT: Record<string, string> = { edit: N('修改文件'), bash: N('运行命令'), other: N('调用工具'), confirm: N('操控电脑') };
const DECISION_TEXT: Record<ApprovalDecision, string> = { allow: N('已允许'), allow_task: N('已允许（本任务内同类操作都允许）'), deny: N('已拒绝') };

/** 打工模型要执行需要批准的操作时，在会话里出现的卡片。 */
export function ApprovalCard(props: {
  approval: ApprovalInfo;
  runTitle?: string;
  decision: ApprovalDecision | null;
  feedback?: string;
  onResolve: (decision: ApprovalDecision, feedback?: string) => void;
}) {
  const { approval, decision, feedback, onResolve } = props;
  const [showDetail, setShowDetail] = useState(approval.kind === 'bash' || approval.kind === 'confirm');
  const [denying, setDenying] = useState(false);
  const [note, setNote] = useState('');
  const pending = decision === null;
  const kindLabel = tr(KIND_TEXT[approval.kind] ?? N('操作'));

  return (
    <div
      className={`anim-pop my-2 rounded-xl border ${pending ? 'border-warn/50 bg-warn/5' : 'border-line bg-surface'}`}
      role={pending ? 'alert' : undefined}
      id={`approval-${approval.id}`}
      tabIndex={-1}
      data-testid="approval-card"
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <span className={`rounded px-1.5 text-[calc(11px*var(--ui-scale,1))] ${pending ? 'bg-warn/20 text-warn' : 'bg-card text-fg-subtle'}`}>{pending ? tr('需要批准') : tr('审批')}</span>
        <span className="min-w-0 flex-1 truncate text-[calc(13px*var(--ui-scale,1))]" title={approval.summary}>
          {props.runTitle && <span className="font-medium">{props.runTitle} · </span>}
          <span className="text-fg-subtle">{kindLabel} · </span>
          {approval.summary}
        </span>
        {!pending && <span className={`shrink-0 text-[calc(12px*var(--ui-scale,1))] ${decision === 'deny' ? 'text-err' : 'text-ok'}`}>{tr(DECISION_TEXT[decision])}</span>}
      </div>

      {approval.detail && (
        <div className="px-3 pb-2">
          <button type="button" className="min-h-7 text-[calc(12px*var(--ui-scale,1))] text-fg-faint hover:text-fg-subtle" onClick={() => setShowDetail((v) => !v)}>
            {showDetail ? tr('收起详情') : tr('查看详情')}
          </button>
          <div className={`collapse ${showDetail ? 'open' : ''}`}>
            <div className="collapse-inner">
              <pre className="md-pre mt-1 max-h-[220px] overflow-auto rounded-lg bg-app p-2 font-mono text-[calc(12px*var(--code-scale,1))] leading-relaxed">{approval.detail}</pre>
            </div>
          </div>
        </div>
      )}

      {!pending && feedback && <div className="px-3 pb-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('你的反馈：')}{feedback}</div>}

      {pending && !denying && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
          <button type="button" className="rounded-lg bg-fg px-3 py-1 text-[calc(12px*var(--ui-scale,1))] font-medium text-app hover:opacity-90" onClick={() => onResolve('allow')}>
            {tr('允许')}
          </button>
          {/* 操控电脑里撤不回的一步每次都要点：不给「本任务内都允许」 */}
          {approval.kind !== 'confirm' && (
            <button type="button" className="rounded-lg border border-line-strong px-3 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={() => onResolve('allow_task')} title={tr('这个任务里同类操作不再询问')}>
              {tr('本任务内都允许')}
            </button>
          )}
          <button type="button" className="rounded-lg border border-line-strong px-3 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={() => setDenying(true)}>
            {tr('拒绝…')}
          </button>
        </div>
      )}
      {pending && denying && (
        <div className="anim-fade flex items-center gap-2 border-t border-line px-3 py-2">
          <input
            autoFocus
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && onResolve('deny', note)}
            placeholder={tr('告诉模型接下来该怎么做（可空）')}
            className="min-w-0 flex-1 rounded-lg border border-line bg-app px-2.5 py-1 text-[calc(12px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand"
          />
          <button type="button" className="rounded-lg bg-err/90 px-3 py-1 text-[calc(12px*var(--ui-scale,1))] font-medium text-white hover:bg-err" onClick={() => onResolve('deny', note)}>
            {tr('确认拒绝')}
          </button>
          <button type="button" className="rounded-lg px-2 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover" onClick={() => setDenying(false)}>
            {tr('返回')}
          </button>
        </div>
      )}
    </div>
  );
}

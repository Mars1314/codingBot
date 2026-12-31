import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { BrowserActionKind } from '../types';
import { Icon } from './Icon';

import { locale, tr } from '../i18n';
/** 浏览器面板操作记录里的一步（来自任务事件流里的 browser_action） */
export interface StepItem {
  seq: number;
  ts: number;
  kind: BrowserActionKind;
  detail: string;
  url: string;
  title?: string;
  actor?: string;
  sender?: 'agent' | 'user';
  ok?: boolean;
  /** 模型说的这一步要达到什么；有就当主文字，具体动作放在后面 */
  intent?: string;
}

const clock = (ts: number) => new Date(ts).toLocaleTimeString(locale(), { hour12: false });

function actorOf(s: StepItem): string {
  if (s.actor) return s.actor;
  return s.sender === 'user' ? tr('你') : tr('班头');
}

function toneOf(s: StepItem): string {
  if (s.ok === false || s.kind === 'error') return 'text-err';
  if (s.sender === 'user') return 'text-fg-subtle';
  return 'text-fg';
}

function Mark({ s }: { s: StepItem }) {
  if (s.ok === false || s.kind === 'error') return <span className="w-3 shrink-0 text-center text-err">✗</span>;
  if (s.kind === 'closed' || s.kind === 'tab' || s.kind === 'takeover') return <span className="w-3 shrink-0 text-center text-fg-faint">·</span>;
  return <span className="w-3 shrink-0 text-center text-ok">✓</span>;
}

/** 一步的文字：模型写了 intent 就先说要达到什么，再淡淡地带上具体动作 */
function StepText({ s }: { s: StepItem }) {
  if (!s.intent) return <span className={toneOf(s)}>{s.detail}</span>;
  return (
    <>
      <span className={toneOf(s)}>{s.intent}</span>
      <span className="ml-1.5 text-fg-faint">{s.detail}</span>
    </>
  );
}

/**
 * 浏览器面板底部的操作记录：班头、各个工人和你在这个会话浏览器里做的每一步。
 * 平时收成一行（只显示最近一步），展开后是一张从旧到新的列表，自动滚到最新。
 * controls 放在这一行的右边（接手 / 交还 / 中止）：这一行一直在，按钮出现、消失都不会挤动网页。
 */
export function BrowserSteps({
  steps,
  open,
  onToggle,
  controls,
  tone,
}: {
  steps: StepItem[];
  open: boolean;
  onToggle: () => void;
  controls?: ReactNode;
  /** warn：用户接手了浏览器 */
  tone?: 'warn';
}) {
  const list = useRef<HTMLOListElement>(null);
  const latest = steps[steps.length - 1];
  useEffect(() => {
    const el = list.current;
    if (el && open) el.scrollTop = el.scrollHeight;
  }, [steps.length, open]);

  return (
    <div className="shrink-0 border-t border-line bg-sidebar/60">
      {open && (
        <ol ref={list} aria-label={tr('浏览器操作记录')} className="max-h-[200px] overflow-y-auto px-2 py-1.5 text-[calc(12px*var(--ui-scale,1))]">
          {steps.length === 0 ? (
            <li className="px-1 py-1 text-fg-faint">{tr('还没有操作。班头或工人打开、点击、输入网页时，每一步都会记在这里。')}</li>
          ) : (
            steps.map((s) => (
              <li key={s.seq} className="flex min-h-[24px] items-center gap-2 rounded px-1 hover:bg-hover" title={s.url || s.detail}>
                <span className="shrink-0 font-mono text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{clock(s.ts)}</span>
                <Mark s={s} />
                <span
                  className={`max-w-[9em] shrink-0 truncate rounded px-1.5 py-px text-[calc(11px*var(--ui-scale,1))] ${s.sender === 'user' ? 'bg-hover text-fg-subtle' : 'bg-brand/10 text-brand-ink'}`}
                >
                  {actorOf(s)}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <StepText s={s} />
                </span>
              </li>
            ))
          )}
        </ol>
      )}
      <div className={`flex h-8 items-center ${tone === 'warn' ? 'bg-warn/10' : ''}`}>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover"
          title={open ? tr('收起操作记录') : tr('展开操作记录')}
        >
          <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] font-medium text-fg-faint">{tr('操作记录')}</span>
          {latest ? (
            <>
              <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[calc(10.5px*var(--ui-scale,1))] tabular-nums text-fg-faint">{steps.length}</span>
              <span className="min-w-0 flex-1 truncate">
                <span className={`mr-1.5 ${latest.sender === 'user' ? 'text-fg-subtle' : 'text-brand-ink'}`}>{actorOf(latest)}</span>
                <StepText s={latest} />
              </span>
              <span className="shrink-0 font-mono text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{clock(latest.ts)}</span>
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate text-fg-faint">{tr('还没有操作')}</span>
          )}
          <Icon name="chevronDown" size={14} className={`text-fg-faint transition-transform ${open ? '' : 'rotate-180'}`} />
        </button>
        {controls && <div className="flex shrink-0 items-center gap-1 pr-1.5">{controls}</div>}
      </div>
    </div>
  );
}

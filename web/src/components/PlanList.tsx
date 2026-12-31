import { useState } from 'react';
import { Icon } from './Icon';
import { useMediaQuery } from '../useMediaQuery';
import type { PlanItem } from '../types';

import { tr, trx } from '../i18n';
/**
 * 主模型维护的任务清单。放在输入框上方，一眼看出做到哪一步。
 * 点标题行可以收起/展开。
 * 没有 plan 事件时调用方不渲染本组件。
 *
 * variant='panel' 时给右侧信息栏用：面板本身就是容器，所以自己不带边框和背景，
 * 也不收起（清单要一直看得见），进度条撑满宽度。
 *
 * 关键区分：清单里所有步骤都打勾 ≠ 任务结束。主模型常常把一个阶段做完后
 * 继续开下一阶段，此时清单全绿但任务还在跑。所以「全部完成」只在任务真正
 * 结束（taskActive=false）时才显示；运行中全绿就写「阶段完成，班头继续推进」。
 */
export function PlanList({
  items,
  taskActive = false,
  variant = 'inline',
}: {
  items: PlanItem[];
  taskActive?: boolean;
  variant?: 'inline' | 'panel';
}) {
  const panel = variant === 'panel';
  const done = items.filter((i) => i.status === 'done').length;
  const stepsDone = items.length > 0 && done === items.length;
  // 只有「步骤全绿 + 任务确实结束」才算全部完成；任务还在跑就是阶段完成
  const allDone = stepsDone && !taskActive;
  const stageDone = stepsDone && taskActive;
  const underway = items.filter((i) => i.status === 'in_progress');
  const current = underway[0];
  const phone = useMediaQuery('(max-width: 599px)');
  const [open, setOpen] = useState(!stepsDone && !phone);
  const expanded = panel || open;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;

  const head = (
    <>
      {/* panel 模式下上面就是「任务清单」这一节的标题，别再说第二遍 */}
      {!panel && <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('任务清单')}</span>}
      <span className={`h-1 shrink-0 overflow-hidden rounded-full bg-card ${panel ? 'flex-1' : 'w-14'}`}>
        <span
          className={`block h-full rounded-full transition-all ${allDone ? 'bg-ok' : 'bg-brand'}`}
          style={{ width: `${pct}%` }}
        />
      </span>
      <span className={`shrink-0 text-[calc(11px*var(--ui-scale,1))] ${allDone ? 'text-ok' : 'text-fg-subtle'}`}>
        {done}{trx('/{n} 完成', { n: items.length })}
      </span>
      {!panel && (
        <>
          <span className="min-w-0 flex-1 truncate text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
            {!open && (underway.length > 1 ? tr('{n} 项并行中', { n: underway.length }) : current ? tr('进行中：{text}', { text: current.text }) : allDone ? tr('全部完成') : stageDone ? tr('阶段完成，班头继续推进') : '')}
          </span>
          <span className="shrink-0 text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{open ? '▾' : '▸'}</span>
        </>
      )}
    </>
  );

  return (
    <div className={panel ? undefined : 'mb-2 rounded-xl border border-line bg-surface'}>
      {panel ? (
        <div className="flex items-center gap-2 pb-1.5">{head}</div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left"
          title={open ? tr('收起任务清单') : tr('展开任务清单')}
          aria-expanded={open}
        >
          {head}
        </button>
      )}

      {expanded && (
        <div className={panel ? undefined : 'max-h-[20vh] overflow-y-auto px-3 pb-2'}>
          <ol className="space-y-1.5">
            {items.map((it, i) => {
              const running = it.status === 'in_progress';
              const finished = it.status === 'done';
              return (
                <li key={i} className={`flex items-start gap-2 leading-5 ${panel ? 'text-[calc(12.5px*var(--ui-scale,1))]' : 'text-[calc(12px*var(--ui-scale,1))]'}`}>
                  <span className={`mt-[3px] shrink-0 ${finished ? 'text-ok' : running ? 'text-brand-ink' : 'text-fg-faint'}`}>
                    {finished ? <Icon name="check" size={13} /> : <span className={`block size-3.5 rounded-full border-[1.5px] ${running ? 'animate-spin border-current border-r-transparent' : 'border-line-strong'}`} />}
                  </span>
                  <span
                    className={`min-w-0 flex-1 ${
                      finished ? 'text-fg-faint' : running ? 'font-medium text-fg' : 'text-fg-subtle'
                    }`}
                  >
                    {it.text}
                  </span>
                  {running && <span className="shrink-0 text-[calc(10px*var(--ui-scale,1))] text-brand-ink">{tr('进行中')}</span>}
                </li>
              );
            })}
          </ol>
          {!current && !allDone && (
            <div className="mt-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
              {stageDone ? tr('这一段已完成，班头正在推进下一阶段') : taskActive ? tr('等待班头安排下一步') : tr('仍有 {p} 项待办', { p: items.length - done })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

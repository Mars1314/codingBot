import { useApp } from '../store';
import type { Suggestion } from '../types';
import { tr } from '../i18n';

const acceptLabel = (s: Suggestion) => (s.action.kind === 'new_task' ? tr('交给码班做') : s.action.kind === 'open_task' ? tr('去看看') : tr('现在做'));

/**
 * 码班主动提的建议：用户回到电脑前时看了一眼（开着「主动帮忙」时）、定时任务要用户拿主意。
 * 点了才做；点「不用了」的同一件事一周内不再提。
 */
export function SuggestionCards() {
  const { state, actions } = useApp();
  if (state.suggestions.length === 0) return null;
  return (
    <section aria-label={tr('码班想帮你')} className="anim-rise mb-6 space-y-2">
      <div className="text-[calc(12px*var(--ui-scale,1))] font-medium text-fg-subtle">{tr('码班想帮你')}</div>
      {state.suggestions.map((s) => (
        <div key={s.id} className="flex flex-wrap items-start gap-3 rounded-xl border border-brand/40 bg-brand/5 px-3 py-2">
          <div className="min-w-0 flex-1">
            <div className="text-[calc(13.5px*var(--ui-scale,1))] font-medium">{s.title}</div>
            {s.detail && <div className="mt-0.5 text-[calc(12.5px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">{s.detail}</div>}
            {s.action.kind === 'new_task' && (
              <div className="mt-0.5 truncate text-[calc(12px*var(--ui-scale,1))] text-fg-faint" title={s.action.projectPath}>
                {tr('会在项目 {name} 里新建一个任务', { name: s.action.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? s.action.projectPath })}
              </div>
            )}
          </div>
          <div className="flex shrink-0 gap-2">
            {s.action.kind !== 'none' && (
              <button className="rounded-lg bg-fg px-3 py-1 text-[calc(12px*var(--ui-scale,1))] font-medium text-app" onClick={() => void actions.actOnSuggestion(s.id, 'accept')}>
                {acceptLabel(s)}
              </button>
            )}
            <button className="rounded-lg border border-line-strong px-3 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={() => void actions.actOnSuggestion(s.id, 'dismiss')}>
              {s.action.kind === 'none' ? tr('知道了') : tr('不用了')}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

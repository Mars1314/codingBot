import { useApp } from '../store';
import { Composer } from './Composer';
import { Icon } from './Icon';

import { tr } from '../i18n';
import { SuggestionCards } from './Suggestions';
/** 与桌面端同一枚安全帽。两条独立的工作线各自推进，再交给班头验收。 */
function CrewGraphic() {
  return (
    <svg viewBox="0 0 274 108" aria-hidden="true" className="crew-graphic hidden w-[230px] shrink-0 min-[930px]:block xl:w-[262px]">
      <defs>
        <pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r=".9" fill="currentColor" opacity=".15" />
        </pattern>
        <linearGradient id="wire">
          <stop stopColor="#50bea9" />
          <stop offset="1" stopColor="#80a4df" />
        </linearGradient>
        <linearGradient id="cap" x2="1" y2="1">
          <stop stopColor="#253f41" />
          <stop offset="1" stopColor="#14252b" />
        </linearGradient>
      </defs>
      <rect width="274" height="108" fill="url(#dots)" />
      <g fill="none" strokeWidth="1.65" stroke="url(#wire)">
        <path d="M54 54H70Q80 54 86 44L96 29Q100 23 108 23H178Q186 23 190 29L200 44Q206 54 216 54H228" />
        <path d="M54 54H70Q80 54 86 64L96 79Q100 85 108 85H178Q186 85 190 79L200 64Q206 54 216 54H228" />
      </g>
      <g stroke="var(--color-brand)" fill="url(#cap)" strokeWidth="1.2">
        <rect x="12" y="30" width="48" height="48" rx="15" />
        <rect x="124" y="6" width="34" height="34" rx="10" />
        <circle cx="76" cy="54" r="3" />
        <circle cx="210" cy="54" r="3" />
      </g>
      <image href="/icon.png" x="17" y="35" width="38" height="38" />
      <g className="crew-tile" strokeWidth="1.2">
        <rect x="124" y="68" width="34" height="34" rx="10" />
        <rect x="225" y="34" width="40" height="40" rx="12" />
      </g>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">
        <path d="m136 19-4 4 4 4m10-8 4 4-4 4m-3-11-4 14" stroke="var(--color-brand)" />
        <path className="crew-mark" d="m133 80 5 5-5 5m8 0h8" />
        <path d="m237 54 5 5 10-11" stroke="var(--color-brand)" strokeWidth="2.5" />
      </g>
    </svg>
  );
}

export function Home() {
  const { state, actions } = useApp();
  const noModel = state.settings && (!state.settings.supervisor || !state.settings.worker);
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-4 py-7 sm:px-8">
      <section className="m-auto w-full max-w-[800px] shrink-0">
        <SuggestionCards />
        <div className="anim-rise mb-6 flex items-center justify-between gap-6">
          <div>
            <h1 className="text-[calc(26px*var(--ui-scale,1))] font-semibold leading-tight tracking-tight sm:text-[calc(30px*var(--ui-scale,1))]">{tr('开始一项新任务')}</h1>
            <p className="mt-3 text-[calc(14px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
              {tr('选好项目，写下开发目标和验收标准。独立的工作可以并行推进。')}
            </p>
          </div>
          <CrewGraphic />
        </div>
        <Composer mode="home" />
        {noModel && (
          <div className="mt-6 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line pt-4 text-[calc(12.5px*var(--ui-scale,1))] text-fg-subtle">
            <Icon name="key" className="text-warn" />
            <span>{tr('首次使用，请在「密钥」中添加 API Key，再选择默认班头和工人。')}</span>
            <button className="ml-auto flex min-h-8 items-center gap-1 rounded-md px-2 text-brand-ink hover:bg-brand/10" onClick={() => actions.openSettings(true)}>
              {tr('配置模型')}<Icon name="arrowRight" size={14} />
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

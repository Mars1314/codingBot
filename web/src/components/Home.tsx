import { useApp } from '../store';
import { Composer } from './Composer';

function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了，注意休息';
  if (h < 12) return '早上好呀，今天也加油';
  if (h < 18) return '下午好呀，继续干活';
  return '晚上好呀，今天辛苦啦';
}

const HINTS: Array<{ d: string; title: string; desc: string }> = [
  // 用内联 SVG：避免中文字体把特殊符号渲染成方块
  { d: 'M2 4.5h3l1.2 1.5H13M2 11.5h3l1.2-1.5H13', title: '拆解与派工', desc: '主模型拆成工单' },
  { d: 'M6.5 5 3 8l3.5 3M10 5l3.5 3-3.5 3', title: '自动改代码', desc: '打工模型落地' },
  { d: 'M3 8s2-4 5.5-4S14 8 14 8s-2 4-5.5 4S3 8 3 8Zm5.5 1.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z', title: '当场验收', desc: '内置浏览器看效果' },
];

export function Home() {
  const { state, actions } = useApp();
  const noModel = !state.settings?.supervisor || !state.settings?.worker;
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6">
      <div className="anim-rise mb-9 flex flex-col items-center text-center">
        <div className="relative mb-6">
          <div
            className="absolute inset-0 -z-10 blur-2xl"
            style={{ background: 'radial-gradient(circle, rgba(14,165,233,0.45), transparent 70%)' }}
            aria-hidden
          />
          <div
            className="flex h-16 w-16 items-center justify-center rounded-[20px] text-[26px] font-semibold text-white shadow-[0_10px_30px_-8px_rgba(14,165,233,0.6)]"
            style={{ background: 'linear-gradient(145deg, #38bdf8 0%, #0ea5e9 45%, #6366f1 100%)' }}
          >
            C
          </div>
        </div>
        <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.01em]">{greeting()}</h1>
        <p className="mt-2.5 max-w-[420px] text-[13px] leading-relaxed text-fg-subtle">
          说清你要什么，主模型负责拆解、派工和审查，打工模型负责动手写代码
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {HINTS.map((h) => (
            <div
              key={h.title}
              className="flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-[11.5px]"
            >
              <svg width="13" height="16" viewBox="0 0 16 16" className="shrink-0 text-brand" aria-hidden>
                <path d={h.d} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="font-medium text-fg">{h.title}</span>
              <span className="text-fg-faint" aria-hidden>
                ·
              </span>
              <span className="text-fg-subtle">{h.desc}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="w-full max-w-[720px]">
        <Composer mode="home" />
        {noModel && (
          <div className="mt-3 text-center text-[12px] text-fg-subtle">
            还没有设置默认的主模型和打工模型。
            <button className="ml-1 text-brand underline" onClick={() => actions.openSettings(true)}>
              去设置
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

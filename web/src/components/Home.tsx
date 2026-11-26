import { useApp } from '../store';
import { Composer } from './Composer';

function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了，注意休息';
  if (h < 12) return '早上好呀，今天也加油';
  if (h < 18) return '下午好呀，继续干活';
  return '晚上好呀，今天辛苦啦';
}

export function Home() {
  const { state, actions } = useApp();
  const noModel = !state.settings?.supervisor || !state.settings?.worker;
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6">
      <div className="mb-8 text-center">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-surface text-2xl">C</div>
        <h1 className="text-[22px] font-medium">{greeting()}</h1>
        <p className="mt-2 text-[13px] text-fg-subtle">主模型负责拆解、派工和审查，打工模型负责具体编码</p>
      </div>
      <div className="w-full max-w-[680px]">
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

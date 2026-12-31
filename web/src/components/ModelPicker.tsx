import { useMemo, useRef, useState } from 'react';
import type { ModelInfo, ModelRef, ThinkingLevel } from '../types';
import { Popover } from './Popover';

import { N, tr, trx } from '../i18n';
export const LEVEL_LABEL: Record<string, string> = { off: N('关闭'), minimal: N('极低'), low: N('低'), medium: N('中'), high: N('高'), xhigh: N('超高'), max: N('最高') };

/**
 * 换模型时尽量保留原来的思考强度；不支持就用关闭，再不行取第一个。
 * 打工模型在**用户还没选过**（prev 为空）时默认 low：打工是执行具体改动，低成本模型开高档思考
 * 既慢又容易把 maxTokens 用光（HANDOFF 里那次 no displayable answer 就是这个原因）。
 * 主模型沿用原逻辑。用户已经保存过的选择永远不改。
 */
/** 单价在设置里填的是 0：花费没法估算。界面上标「未定价」，不显示误导人的 $0 */
export function unpricedInfo(m: Pick<ModelInfo, 'cost'>): boolean {
  return m.cost.input === 0 && m.cost.output === 0;
}

/** 按模型引用查是否未定价；模型不在列表里（例如供应商被删了）时算不出来，返回 false */
export function isUnpriced(models: ModelInfo[], ref: Pick<ModelRef, 'provider' | 'modelId'> | null | undefined): boolean {
  if (!ref) return false;
  const m = models.find((x) => x.provider === ref.provider && x.id === ref.modelId);
  return !!m && unpricedInfo(m);
}

export function pickLevel(m: ModelInfo, prev: string | undefined, role: 'supervisor' | 'worker' = 'supervisor'): ThinkingLevel {
  if (prev && m.thinkingLevels.includes(prev)) return prev as ThinkingLevel;
  if (role === 'worker' && !prev && m.thinkingLevels.includes('low')) return 'low';
  if (m.thinkingLevels.includes('off')) return 'off';
  return (m.thinkingLevels[0] ?? 'off') as ThinkingLevel;
}

const MAX_RENDER = 80;

export function ModelPicker(props: {
  /** 给班头还是工人选：决定按钮上的角标和默认思考档位 */
  role: 'supervisor' | 'worker';
  hint: string;
  value: ModelRef | null;
  models: ModelInfo[];
  onChange: (v: ModelRef) => void;
  onNeedKey?: () => void;
  disabled?: boolean;
}) {
  const { role, hint, value, models, onChange, onNeedKey, disabled } = props;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const btn = useRef<HTMLButtonElement>(null);

  const current = value ? models.find((m) => m.provider === value.provider && m.id === value.modelId) : undefined;
  const { groups, hidden, total } = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = s ? models.filter((m) => `${m.name} ${m.id} ${m.providerName}`.toLowerCase().includes(s)) : models.filter((m) => m.hasAuth);
    const hiddenCount = s ? 0 : models.filter((m) => !m.hasAuth).length;
    const shown = list.slice(0, MAX_RENDER);
    const map = new Map<string, ModelInfo[]>();
    for (const m of shown) map.set(m.providerName, [...(map.get(m.providerName) ?? []), m]);
    return { groups: [...map.entries()], hidden: hiddenCount, total: list.length };
  }, [models, q]);

  const levelText = current && current.thinkingLevels.length > 1 && value ? ` · ${tr(LEVEL_LABEL[value.thinkingLevel] ?? value.thinkingLevel)}` : '';

  return (
    <div className="relative">
      <button
        ref={btn}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        title={hint}
        className="flex max-w-[210px] items-center gap-1.5 rounded-lg px-2 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover disabled:opacity-50"
      >
        <span className="rounded bg-surface px-1 text-[calc(11px*var(--ui-scale,1))] font-medium text-fg">{role === 'worker' ? tr('工') : tr('班')}</span>
        <span className="truncate">{value ? `${current?.name ?? value.modelId}${levelText}` : tr('选择模型')}</span>
        <span className="text-[calc(10px*var(--ui-scale,1))]">▾</span>
      </button>
      {/* 浮层走 portal：输入卡片是 overflow-hidden，挂在卡片里的 absolute 会被裁掉 */}
      <Popover
        open={open}
        anchorRef={btn}
        onClose={() => setOpen(false)}
        align="right"
        maxWidth={340}
        className="rounded-xl border border-line-strong bg-card p-2 shadow-xl"
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="px-2 pb-1 pt-0.5 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{hint}</div>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tr('搜索模型或 provider')}
            className="mb-2 w-full shrink-0 rounded-lg border border-line bg-app px-2 py-1.5 text-[calc(12px*var(--ui-scale,1))] focus:border-brand"
          />
          <div className="min-h-0 max-h-[300px] flex-1 overflow-y-auto">
            {groups.length === 0 && (
              <div className="px-2 py-3 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
                {tr('还没有可用的模型。')}
                {onNeedKey && (
                  <button className="ml-1 text-brand-ink underline" onClick={() => { setOpen(false); onNeedKey(); }}>
                    {tr('去配置密钥')}
                  </button>
                )}
              </div>
            )}
            {groups.map(([provider, list]) => (
              <div key={provider} className="mb-1">
                <div className="px-2 py-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{provider}</div>
                {list.map((m) => {
                  const selected = value?.provider === m.provider && value.modelId === m.id;
                  return (
                    <button
                      key={`${m.provider}/${m.id}`}
                      type="button"
                      disabled={!m.hasAuth}
                      onClick={() => {
                        onChange({
                          provider: m.provider,
                          modelId: m.id,
                          thinkingLevel: pickLevel(m, value?.thinkingLevel, role),
                        });
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))] hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent ${selected ? 'bg-surface' : ''}`}
                    >
                      <span className="truncate">{m.name}</span>
                      <span className="ml-2 shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{m.hasAuth ? (selected ? '✓' : unpricedInfo(m) ? tr('未定价') : `${m.cost.input}/${m.cost.output}`) : tr('未配置密钥')}</span>
                    </button>
                  );
                })}
              </div>
            ))}
            {total > MAX_RENDER && <div className="px-2 py-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{trx('只显示前 {MAX_RENDER} 个，请继续搜索缩小范围', { MAX_RENDER })}</div>}
            {hidden > 0 && <div className="px-2 py-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{trx('另有 {hidden} 个模型未配置密钥，搜索可以看到', { hidden })}</div>}
          </div>
          {current && current.thinkingLevels.length > 1 && value && (
            <div className="mt-2 flex shrink-0 items-center justify-between border-t border-line px-2 pt-2 text-[calc(12px*var(--ui-scale,1))]">
              <span className="text-fg-subtle">{tr('思考强度')}</span>
              <select
                value={value.thinkingLevel}
                onChange={(e) => onChange({ ...value, thinkingLevel: e.target.value as ThinkingLevel })}
                className="rounded-md border border-line bg-app px-1.5 py-1"
              >
                {current.thinkingLevels.map((l) => (
                  <option key={l} value={l}>
                    {tr(LEVEL_LABEL[l] ?? l)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </Popover>
    </div>
  );
}

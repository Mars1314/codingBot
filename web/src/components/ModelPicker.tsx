import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelInfo, ModelRef, ThinkingLevel } from '../types';

export const LEVEL_LABEL: Record<string, string> = { off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };

/**
 * 换模型时尽量保留原来的思考强度；不支持就用关闭，再不行取第一个。
 * 打工模型在**用户还没选过**（prev 为空）时默认 low：打工是执行具体改动，低成本模型开高档思考
 * 既慢又容易把 maxTokens 用光（HANDOFF 里那次 no displayable answer 就是这个原因）。
 * 主模型沿用原逻辑。用户已经保存过的选择永远不改。
 */
export function pickLevel(m: ModelInfo, prev: string | undefined, role: 'supervisor' | 'worker' = 'supervisor'): ThinkingLevel {
  if (prev && m.thinkingLevels.includes(prev)) return prev as ThinkingLevel;
  if (role === 'worker' && !prev && m.thinkingLevels.includes('low')) return 'low';
  if (m.thinkingLevels.includes('off')) return 'off';
  return (m.thinkingLevels[0] ?? 'off') as ThinkingLevel;
}

const MAX_RENDER = 80;

export function ModelPicker(props: {
  label: '主' | '工';
  hint: string;
  value: ModelRef | null;
  models: ModelInfo[];
  onChange: (v: ModelRef) => void;
  onNeedKey?: () => void;
  disabled?: boolean;
}) {
  const { label, hint, value, models, onChange, onNeedKey, disabled } = props;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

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

  const levelText = current && current.thinkingLevels.length > 1 && value ? ` · ${LEVEL_LABEL[value.thinkingLevel] ?? value.thinkingLevel}` : '';

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        title={hint}
        className="flex max-w-[210px] items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] text-fg-subtle hover:bg-hover disabled:opacity-50"
      >
        <span className="rounded bg-surface px-1 text-[11px] font-medium text-fg">{label}</span>
        <span className="truncate">{value ? `${current?.name ?? value.modelId}${levelText}` : '选择模型'}</span>
        <span className="text-[10px]">▾</span>
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-30 mb-2 w-[340px] rounded-xl border border-line-strong bg-card p-2 shadow-xl">
          <div className="px-2 pb-1 pt-0.5 text-[11px] text-fg-faint">{hint}</div>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索模型或 provider"
            className="mb-2 w-full rounded-lg border border-line bg-app px-2 py-1.5 text-[12px] focus:border-brand"
          />
          <div className="max-h-[300px] overflow-y-auto">
            {groups.length === 0 && (
              <div className="px-2 py-3 text-[12px] text-fg-subtle">
                还没有可用的模型。
                {onNeedKey && (
                  <button className="ml-1 text-brand underline" onClick={() => { setOpen(false); onNeedKey(); }}>
                    去配置密钥
                  </button>
                )}
              </div>
            )}
            {groups.map(([provider, list]) => (
              <div key={provider} className="mb-1">
                <div className="px-2 py-1 text-[11px] text-fg-faint">{provider}</div>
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
                          thinkingLevel: pickLevel(m, value?.thinkingLevel, label === '工' ? 'worker' : 'supervisor'),
                        });
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent ${selected ? 'bg-surface' : ''}`}
                    >
                      <span className="truncate">{m.name}</span>
                      <span className="ml-2 shrink-0 text-[11px] text-fg-faint">{m.hasAuth ? (selected ? '✓' : `$${m.cost.input}/${m.cost.output}`) : '未配置密钥'}</span>
                    </button>
                  );
                })}
              </div>
            ))}
            {total > MAX_RENDER && <div className="px-2 py-1 text-[11px] text-fg-faint">只显示前 {MAX_RENDER} 个，请继续搜索缩小范围</div>}
            {hidden > 0 && <div className="px-2 py-1 text-[11px] text-fg-faint">另有 {hidden} 个模型未配置密钥，搜索可以看到</div>}
          </div>
          {current && current.thinkingLevels.length > 1 && value && (
            <div className="mt-2 flex items-center justify-between border-t border-line px-2 pt-2 text-[12px]">
              <span className="text-fg-subtle">思考强度</span>
              <select
                value={value.thinkingLevel}
                onChange={(e) => onChange({ ...value, thinkingLevel: e.target.value as ThinkingLevel })}
                className="rounded-md border border-line bg-app px-1.5 py-1"
              >
                {current.thinkingLevels.map((l) => (
                  <option key={l} value={l}>
                    {LEVEL_LABEL[l] ?? l}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

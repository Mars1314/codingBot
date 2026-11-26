import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api';
import { useApp } from '../store';
import type { CustomApiType, CustomModel, CustomProvider, ModelRef, ProviderInfo } from '../types';
import { ModelPicker } from './ModelPicker';

type Tab = 'models' | 'keys' | 'custom';
const TABS: Array<[Tab, string]> = [
  ['models', '模型'],
  ['keys', '密钥'],
  ['custom', '自定义 provider'],
];

const inputCls = 'w-full rounded-lg border border-line bg-app px-2.5 py-1.5 text-[13px] placeholder:text-fg-faint focus:border-brand';
const btnCls = 'rounded-lg border border-line-strong px-3 py-1.5 text-[12px] hover:bg-hover disabled:opacity-40';

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block py-2">
      <div className="mb-1 text-[12px] text-fg-subtle">{label}</div>
      {children}
      {hint && <div className="mt-1 text-[11px] text-fg-faint">{hint}</div>}
    </label>
  );
}

function ModelsTab() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const [sup, setSup] = useState<ModelRef | null>(s.supervisor);
  const [wrk, setWrk] = useState<ModelRef | null>(s.worker);
  const [conc, setConc] = useState(String(s.maxConcurrentTasks));
  const [runs, setRuns] = useState(String(s.maxWorkerRunsPerTask));
  const [cmd, setCmd] = useState(s.checkCommand ?? '');
  const [timeout, setTimeoutSec] = useState(String(s.checkTimeoutSec));
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setErr(null);
    setSaving(true);
    try {
      await api('PUT', '/api/settings', {
        ...s,
        supervisor: sup,
        worker: wrk,
        maxConcurrentTasks: Number(conc),
        maxWorkerRunsPerTask: Number(runs),
        checkCommand: cmd.trim() === '' ? null : cmd.trim(),
        checkTimeoutSec: Number(timeout),
      });
      await actions.reload();
      actions.toast('已保存');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <p className="mb-2 text-[12px] text-fg-subtle">这里设置的是新任务的默认模型。每个任务创建时会保存一份快照，之后改这里不会影响已有任务。</p>
      <div className="grid grid-cols-2 gap-4">
        <div className="rounded-xl border border-line p-3">
          <div className="mb-1 text-[13px] font-medium">主模型</div>
          <div className="mb-2 text-[11px] text-fg-faint">拆解需求、派工、审查。建议选能力强的前沿模型。</div>
          <div className="flex justify-start"><ModelPickerBox label="主" value={sup} onChange={setSup} /></div>
        </div>
        <div className="rounded-xl border border-line p-3">
          <div className="mb-1 text-[13px] font-medium">打工模型</div>
          <div className="mb-2 text-[11px] text-fg-faint">执行具体编码。建议选便宜、工具调用稳定的模型。</div>
          <div className="flex justify-start"><ModelPickerBox label="工" value={wrk} onChange={setWrk} /></div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-4">
        <Field label="同时运行的任务数（1-10）"><input className={inputCls} value={conc} onChange={(e) => setConc(e.target.value)} inputMode="numeric" /></Field>
        <Field label="每个任务最多派工次数（1-100）"><input className={inputCls} value={runs} onChange={(e) => setRuns(e.target.value)} inputMode="numeric" /></Field>
      </div>
      <Field label="检查命令（可空）" hint="主模型通过 run_check 工具让程序在任务目录里执行它，例如 npm test。以当前用户权限执行；主模型不能修改或传入命令。">
        <input className={`${inputCls} font-mono`} value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder="npm test" />
      </Field>
      <Field label="检查命令超时（秒，5-1800）"><input className={inputCls} value={timeout} onChange={(e) => setTimeoutSec(e.target.value)} inputMode="numeric" /></Field>
      {err && <div className="mb-2 rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[12px] text-err">{err}</div>}
      <button className={btnCls} disabled={saving} onClick={() => void save()}>
        {saving ? '保存中…' : '保存'}
      </button>
    </div>
  );
}

/** 设置页里的模型选择器：下拉向下展开更合适，这里用一个包裹层翻转位置。 */
function ModelPickerBox(props: { label: '主' | '工'; value: ModelRef | null; onChange: (v: ModelRef) => void }) {
  const { state } = useApp();
  return (
    <div className="[&_.absolute]:!bottom-auto [&_.absolute]:!top-full [&_.absolute]:!left-0 [&_.absolute]:!right-auto [&_.absolute]:!mb-0 [&_.absolute]:!mt-2">
      <ModelPicker label={props.label} hint="选择模型和思考强度" value={props.value} models={state.models} onChange={props.onChange} />
    </div>
  );
}

function KeyRow({ p, onDone }: { p: ProviderInfo; onDone: () => Promise<void> }) {
  const { actions } = useApp();
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      setVal('');
      await onDone();
      actions.toast(ok);
    } catch (e) {
      actions.toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2 border-b border-line py-2">
      <div className="w-[190px] shrink-0">
        <div className="truncate text-[13px]">{p.name}</div>
        <div className="truncate text-[11px] text-fg-faint">{p.id}{p.custom ? ' · 自定义' : ''}</div>
      </div>
      <div className="w-[96px] shrink-0 text-[12px]">{p.hasKey ? <span className="font-mono text-ok">{p.keyMask}</span> : <span className="text-fg-faint">未配置</span>}</div>
      <input
        type="password"
        autoComplete="off"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder={p.hasKey ? '输入新密钥以替换' : '粘贴 API Key'}
        className={`${inputCls} min-w-0 flex-1`}
      />
      <button className={btnCls} disabled={busy || !val.trim()} onClick={() => void run(() => api('PUT', `/api/providers/${p.id}/key`, { key: val.trim() }), '密钥已保存')}>
        保存
      </button>
      {p.hasKey && (
        <button className={btnCls} disabled={busy} onClick={() => void run(() => api('DELETE', `/api/providers/${p.id}/key`), '密钥已删除')}>
          删除
        </button>
      )}
    </div>
  );
}

function KeysTab() {
  const { state, actions } = useApp();
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return [...state.providers]
      .filter((p) => !s || `${p.name} ${p.id}`.toLowerCase().includes(s))
      .sort((a, b) => Number(b.hasKey) - Number(a.hasKey) || a.name.localeCompare(b.name));
  }, [state.providers, q]);
  return (
    <div>
      <div className="mb-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn">第一期密钥以明文保存在本机用户目录下的 secrets.json 里，页面只显示掩码。请勿在共用电脑上使用。</div>
      <input className={`${inputCls} mb-1`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索 provider" />
      <div className="max-h-[420px] overflow-y-auto">
        {list.map((p) => (
          <KeyRow key={p.id} p={p} onDone={actions.reload} />
        ))}
      </div>
    </div>
  );
}

interface ModelRow {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: string;
  maxTokens: string;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  compat: string;
}
const emptyRow = (): ModelRow => ({ id: '', name: '', reasoning: false, contextWindow: '128000', maxTokens: '8192', input: '', output: '', cacheRead: '0', cacheWrite: '0', compat: '' });

function CustomTab() {
  const { state, actions } = useApp();
  const customs = state.settings!.customProviders;
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiType, setApiType] = useState<CustomApiType>('openai-completions');
  const [rows, setRows] = useState<ModelRow[]>([emptyRow()]);
  const [err, setErr] = useState<string | null>(null);
  const setRow = (i: number, patch: Partial<ModelRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const submit = async () => {
    setErr(null);
    try {
      const models: CustomModel[] = rows.map((r, i) => {
        let compat: Record<string, unknown> | undefined;
        if (r.compat.trim()) {
          try {
            compat = JSON.parse(r.compat);
          } catch {
            throw new Error(`第 ${i + 1} 个模型的 compat 不是合法 JSON`);
          }
        }
        return {
          id: r.id.trim(),
          name: r.name.trim() || r.id.trim(),
          reasoning: r.reasoning,
          contextWindow: Number(r.contextWindow),
          maxTokens: Number(r.maxTokens),
          cost: { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead || 0), cacheWrite: Number(r.cacheWrite || 0) },
          ...(compat ? { compat } : {}),
        };
      });
      const body: CustomProvider = { id: id.trim(), name: name.trim() || id.trim(), baseUrl: baseUrl.trim(), api: apiType, models };
      await api('POST', '/api/custom-providers', body);
      await actions.reload();
      setId(''); setName(''); setBaseUrl(''); setRows([emptyRow()]);
      actions.toast('已添加，请到“密钥”页签为它填写 API Key');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <div className="mb-3 text-[12px] text-fg-subtle">用于接入目录里没有的 OpenAI / Anthropic 兼容端点（例如中转站）。单价用来估算费用，请按服务商实际价格填写（美元 / 百万 token）。</div>
      {customs.map((p) => (
        <div key={p.id} className="mb-2 flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-[13px]">
          <div className="min-w-0 flex-1">
            <div className="truncate">{p.name} <span className="text-[11px] text-fg-faint">{p.id}</span></div>
            <div className="truncate text-[11px] text-fg-faint">{p.baseUrl} · {p.api} · {p.models.map((m) => m.id).join(', ')}</div>
          </div>
          <button className={btnCls} onClick={() => confirm(`删除 ${p.name}？它的密钥也会一并删除。`) && void api('DELETE', `/api/custom-providers/${p.id}`).then(actions.reload).catch((e) => actions.toast(String(e.message ?? e)))}>
            删除
          </button>
        </div>
      ))}
      <div className="mt-3 rounded-xl border border-line p-3">
        <div className="mb-1 text-[13px] font-medium">添加自定义 provider</div>
        <div className="grid grid-cols-2 gap-x-3">
          <Field label="id（小写字母、数字、连字符）"><input className={inputCls} value={id} onChange={(e) => setId(e.target.value)} placeholder="my-relay" /></Field>
          <Field label="显示名称"><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="我的中转站" /></Field>
          <Field label="baseUrl" hint="OpenAI 协议通常以 /v1 结尾，Anthropic 协议通常不带 /v1"><input className={inputCls} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://example.com/v1" /></Field>
          <Field label="协议">
            <select className={inputCls} value={apiType} onChange={(e) => setApiType(e.target.value as CustomApiType)}>
              <option value="openai-completions">openai-completions</option>
              <option value="anthropic-messages">anthropic-messages</option>
              <option value="openai-responses">openai-responses</option>
            </select>
          </Field>
        </div>
        {rows.map((r, i) => (
          <div key={i} className="mt-2 rounded-lg bg-surface p-2.5">
            <div className="grid grid-cols-3 gap-2">
              <input className={inputCls} placeholder="模型 id" value={r.id} onChange={(e) => setRow(i, { id: e.target.value })} />
              <input className={inputCls} placeholder="显示名（可空）" value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} />
              <label className="flex items-center gap-2 text-[12px] text-fg-subtle"><input type="checkbox" checked={r.reasoning} onChange={(e) => setRow(i, { reasoning: e.target.checked })} />支持思考</label>
              <input className={inputCls} placeholder="上下文长度" value={r.contextWindow} onChange={(e) => setRow(i, { contextWindow: e.target.value })} />
              <input className={inputCls} placeholder="最大输出" value={r.maxTokens} onChange={(e) => setRow(i, { maxTokens: e.target.value })} />
              <span />
              <input className={inputCls} placeholder="输入单价 $/M" value={r.input} onChange={(e) => setRow(i, { input: e.target.value })} />
              <input className={inputCls} placeholder="输出单价 $/M" value={r.output} onChange={(e) => setRow(i, { output: e.target.value })} />
              <span />
              <input className={inputCls} placeholder="缓存读 $/M（可空）" value={r.cacheRead} onChange={(e) => setRow(i, { cacheRead: e.target.value })} />
              <input className={inputCls} placeholder="缓存写 $/M（可空）" value={r.cacheWrite} onChange={(e) => setRow(i, { cacheWrite: e.target.value })} />
              <span />
            </div>
            <input className={`${inputCls} mt-2 font-mono`} placeholder='compat（可空，JSON，例如 {"requiresReasoningContentOnAssistantMessages":true}）' value={r.compat} onChange={(e) => setRow(i, { compat: e.target.value })} />
            {rows.length > 1 && <button className="mt-1 text-[11px] text-fg-subtle underline" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>移除这个模型</button>}
          </div>
        ))}
        <button className="mt-2 text-[12px] text-brand underline" onClick={() => setRows((rs) => [...rs, emptyRow()])}>＋ 再加一个模型</button>
        {err && <div className="mt-2 rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[12px] text-err">{err}</div>}
        <div className="mt-3"><button className={btnCls} onClick={() => void submit()}>添加</button></div>
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const { state, actions } = useApp();
  const [tab, setTab] = useState<Tab>('models');
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-6" onMouseDown={(e) => e.target === e.currentTarget && actions.openSettings(false)}>
      <div className="flex max-h-full w-full max-w-[760px] flex-col rounded-2xl border border-line-strong bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <div className="text-[15px] font-medium">设置</div>
          <button className="rounded-md px-2 py-1 text-fg-subtle hover:bg-hover" onClick={() => actions.openSettings(false)}>✕</button>
        </div>
        <div className="flex gap-1 border-b border-line px-4 pt-2">
          {TABS.map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)} className={`rounded-t-lg px-3 py-1.5 text-[13px] ${tab === k ? 'border-b-2 border-brand text-fg' : 'text-fg-subtle hover:text-fg'}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {!state.settings ? <div className="text-fg-subtle">加载中…</div> : tab === 'models' ? <ModelsTab /> : tab === 'keys' ? <KeysTab /> : <CustomTab />}
        </div>
      </div>
    </div>
  );
}

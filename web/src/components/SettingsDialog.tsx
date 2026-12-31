import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api';
import { useApp } from '../store';
import type { AppearanceSettings, CustomApiType, CustomModel, CustomProvider, MemoryItem, ModelRef, PermissionMode, ProviderInfo, ProxyMode, ThemeMode } from '../types';
import { DEFAULT_APPEARANCE, MONO_FONT_SIZE_RANGE, UI_SCALE, applyAppearance, stepUiScalePx, uiScalePercent } from '../appearance';
import { ModelPicker } from './ModelPicker';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { Popover } from './Popover';
import { ProactiveTab } from './ProactiveTab';
import { ComputerTab } from './ComputerTab';

import { LANGUAGES, N, getLang, setLang, tr, trx, useLang } from '../i18n';
import type { Lang } from '../i18n';
import { desktop, isDesktop } from '../platform';
import { restartToUpdate, updateStatusText, useUpdateState } from '../update';
type Tab = 'models' | 'keys' | 'custom' | 'network' | 'appearance' | 'memory' | 'proactive' | 'computer' | 'about';
/** 设置左侧导航：分类、图标、标签。顺序就是导航里的顺序 */
const TABS: Array<[Tab, IconName, string]> = [
  ['models', 'crew', N('模型')],
  ['keys', 'key', N('密钥')],
  ['custom', 'link', N('自定义 provider')],
  ['network', 'globe', N('网络')],
  ['appearance', 'palette', N('外观')],
  ['memory', 'file', N('记忆')],
  ['proactive', 'clock', N('定时与主动')],
  ['computer', 'monitor', N('操控电脑')],
  ['about', 'shield', N('关于')],
];

const inputCls = 'w-full rounded-lg border border-line bg-app px-2.5 py-1.5 text-[calc(13px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand';
const btnCls = 'rounded-lg border border-line-strong px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover disabled:opacity-40';
const saveCls = 'rounded-lg bg-brand px-5 py-2 text-[calc(13px*var(--ui-scale,1))] font-medium text-brand-fg hover:brightness-110 disabled:opacity-40';

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block py-2">
      <div className="mb-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{label}</div>
      {children}
      {hint && <div className="mt-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{hint}</div>}
    </label>
  );
}

function ModelsTab() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const [sup, setSup] = useState<ModelRef | null>(s.supervisor);
  const [wrk, setWrk] = useState<ModelRef | null>(s.worker);
  const [conc, setConc] = useState(String(s.maxConcurrentTasks));
  const [parallel, setParallel] = useState(String(s.maxParallelWorkers ?? 6));
  const [total, setTotal] = useState(String(s.maxTotalWorkers ?? 12));
  const limits = [
    { label: tr('并发任务数'), value: conc, onChange: setConc, max: 16 },
    { label: tr('每个任务的工人数'), value: parallel, onChange: setParallel, max: 16 },
    { label: tr('全局工人数'), value: total, onChange: setTotal, max: 64 },
  ];
  const validLimit = (value: string, max: number) => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= max;
  const invalid = limits.find(({ value, max }) => !validLimit(value, max));
  const effective = Math.min(Number(total), Number(parallel) * Number(conc));
  const [cmd, setCmd] = useState(s.checkCommand ?? '');
  const [timeout, setTimeoutSec] = useState(String(s.checkTimeoutSec));
  const [perm, setPerm] = useState<PermissionMode>(s.permissionMode);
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
        maxParallelWorkers: Number(parallel),
        maxTotalWorkers: Number(total),
        checkCommand: cmd.trim() === '' ? null : cmd.trim(),
        checkTimeoutSec: Number(timeout),
        permissionMode: perm,
      });
      await actions.reload();
      actions.toast(tr('已保存'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <p className="mb-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('这里设置的是新任务的默认模型。每个任务创建时会保存一份快照，之后改这里不会影响已有任务。')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 rounded-xl border border-line p-3">
          <div className="mb-1 text-[calc(13px*var(--ui-scale,1))] font-medium">{tr('班头')}</div>
          <div className="mb-2 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('拆解需求、派工、审查。建议选能力强的前沿模型。')}</div>
          <div className="flex justify-start"><ModelPickerBox role="supervisor" value={sup} onChange={setSup} /></div>
        </div>
        <div className="min-w-0 rounded-xl border border-line p-3">
          <div className="mb-1 text-[calc(13px*var(--ui-scale,1))] font-medium">{tr('工人')}</div>
          <div className="mb-2 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('执行具体编码。建议选便宜、工具调用稳定的模型。')}</div>
          <div className="flex justify-start"><ModelPickerBox role="worker" value={wrk} onChange={setWrk} /></div>
        </div>
      </div>
      <section className="my-4 border-y border-line py-4" aria-label={tr('并发设置')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 font-medium">
            <Icon name="layers" className="text-brand-ink" />
            {tr('并发设置')}
          </h3>
          <span aria-live="polite" className="text-[calc(12px*var(--ui-scale,1))] font-medium text-brand-ink tabular-nums">
            {invalid
              ? <span className="text-warn">{invalid.label}{trx('需填 1 到 {max} 的整数', { max: invalid.max })}</span>
              : <>{trx('单任务最多 {Math} 名工人 · 全部任务最多 {effective} 名', { Math: Math.min(Number(total), Number(parallel)), effective })}</>}
          </span>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          {limits.map(({ label, value, onChange, max }) => (
            <label className="flex min-w-0 flex-col gap-1.5" key={label}>
              <span className="flex items-center justify-between gap-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
                {label}
                <span aria-hidden="true" className="font-mono text-[calc(11px*var(--ui-scale,1))] text-fg-faint">1–{max}</span>
              </span>
              <input
                className={`${inputCls} font-mono aria-invalid:border-warn`}
                type="number" inputMode="numeric" min={1} max={max}
                aria-label={label} aria-invalid={!validLimit(value, max)}
                value={value} onChange={(e) => onChange(e.target.value)}
              />
            </label>
          ))}
        </div>
        <p className="mt-3 text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
          {tr('工人名额由带队任务共享，班头单独计算。保存后新上限立即生效，已开工的工单会继续执行。 提高并发可能触发模型限流，也会加快费用消耗。')}
        </p>
      </section>
      <Field label={tr('默认检查命令（可空）')} hint={tr('班头通过 run_check 让程序在任务目录里执行它，例如 npm test。项目自己配了命令就用项目的（见下面）。以当前用户权限执行、不经审批；班头不能修改或传入命令。')}>
        <input className={`${inputCls} font-mono`} value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder="npm test" />
      </Field>
      <ProjectChecks />
      <Field label={tr('检查命令超时（秒，5-1800）')}><input className={inputCls} value={timeout} onChange={(e) => setTimeoutSec(e.target.value)} inputMode="numeric" /></Field>
      <Field label={tr('新任务默认权限模式')} hint={tr('每次询问：改文件、跑命令都要批准；自动编辑：改文件自动，跑命令要批准；完全访问：都不询问（创建任务时可再改，切到完全访问会二次确认）。')}>
        <select className={inputCls} value={perm} onChange={(e) => setPerm(e.target.value as PermissionMode)}>
          <option value="ask">{tr('每次询问')}</option>
          <option value="auto-edit">{tr('自动编辑')}</option>
          <option value="full">{tr('完全访问')}</option>
        </select>
      </Field>
      <div className="sticky -bottom-4 -mx-5 mt-3 flex items-center justify-end gap-3 border-t border-line bg-card px-5 py-3">
        {err && <div role="alert" className="min-w-0 flex-1 text-[calc(12px*var(--ui-scale,1))] break-words text-err">{err}</div>}
        <button className={saveCls} disabled={saving || !!invalid} onClick={() => void save()}>
          {saving ? tr('保存中…') : tr('保存')}
        </button>
      </div>
    </div>
  );
}

const PROXY_SOURCE: Record<string, string> = {
  custom: N('自定义代理'),
  env: N('环境变量 HTTPS_PROXY'),
  electron: N('系统代理'),
  windows: N('Windows 系统代理'),
  none: N('直连'),
};

interface NetTest {
  url: string;
  ok: boolean;
  status: number | null;
  ms: number;
  via: string;
  error: string | null;
}

/** 网络：模型请求走直连还是代理；主模型失败时要不要自动顶替 */
function NetworkTab() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const [mode, setMode] = useState<ProxyMode>(s.proxy?.mode ?? 'system');
  const [url, setUrl] = useState(s.proxy?.url ?? '');
  const [failover, setFailover] = useState(s.failover !== false);
  const [now, setNow] = useState<{ managed: boolean; source: string | null; via: string } | null>(null);
  const [test, setTest] = useState<NetTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const refresh = () => void api<{ managed: boolean; source: string | null; via: string }>('GET', '/api/network').then(setNow).catch(() => undefined);
  useEffect(refresh, []);
  const proxy = { mode, url: mode === 'custom' ? url.trim() : null };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    setErr(null);
    try {
      setTest(await api<NetTest>('POST', '/api/network/test', { proxy }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  };
  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      await api('PUT', '/api/settings', { ...s, proxy, failover });
      await actions.reload();
      refresh();
      actions.toast(tr('已保存，之后的模型请求按新设置走'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <Field
        label={tr('网络代理')}
        hint={tr('后端是 Node 程序，不会自己读系统代理。开着代理软件时选「跟随系统」；跟随系统会依次看 HTTPS_PROXY 环境变量、桌面版的系统代理、Windows 的 Internet 设置。本机地址（127.0.0.1）永远直连。')}
      >
        <select className={inputCls} value={mode} onChange={(e) => setMode(e.target.value as ProxyMode)}>
          <option value="system">{tr('跟随系统（推荐）')}</option>
          <option value="none">{tr('直连，不走代理')}</option>
          <option value="custom">{tr('自定义代理地址')}</option>
        </select>
      </Field>
      {mode === 'custom' && (
        <Field label={tr('代理地址')} hint={tr('只支持 http:// 或 https://（不支持 socks）。需要认证时写成 http://用户名:密码@主机:端口，密码不会在界面上回显。')}>
          <input className={`${inputCls} font-mono`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:7890" />
        </Field>
      )}
      {now && (
        <div className="py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
          {tr('现在模型请求：')}{now.managed ? `${now.via}${now.source && now.source !== 'none' ? tr('（{p}）', { p: tr(PROXY_SOURCE[now.source] ?? now.source) }) : ''}` : tr('未接管（开发自检模式）')}
        </div>
      )}
      <div className="flex items-center gap-2 py-2">
        <button className={btnCls} disabled={testing} onClick={() => void runTest()}>
          {testing ? tr('测试中…') : tr('测试连接')}
        </button>
        <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('用上面的设置（不用先保存）请求一次班头模型的接口地址')}</span>
      </div>
      {test && (
        <div className={`mb-2 rounded-lg border px-3 py-2 text-[calc(12px*var(--ui-scale,1))] ${test.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-err/40 bg-err/10 text-err'}`}>
          {test.ok ? tr('通了：{url} 返回 HTTP {status}，{ms} ms，经{via}', { url: test.url, status: test.status, ms: test.ms, via: test.via }) : tr('不通：{error}（{url}，经{via}，{ms} ms）', { error: test.error, url: test.url, via: test.via, ms: test.ms })}
        </div>
      )}
      <div className="my-3 border-t border-line" />
      <label className="flex items-start gap-2 py-2 text-[calc(13px*var(--ui-scale,1))]">
        <input type="checkbox" className="mt-0.5" checked={failover} onChange={(e) => setFailover(e.target.checked)} />
        <span>
          {tr('班头模型失败时，自动用工人模型顶替跑完这一轮')}
          <span className="mt-1 block text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('顶替时会把这一轮的对话和项目内容发给工人模型所在的供应商。关掉后，班头失败就直接给出诊断，等你处理。')}</span>
        </span>
      </label>
      {err && <div className="mb-2 rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
      <button className={btnCls} disabled={saving} onClick={() => void save()}>
        {saving ? tr('保存中…') : tr('保存')}
      </button>
    </div>
  );
}

/** 每个项目自己的检查命令：不同项目要跑的测试命令不一样（Node 是 npm test，Python 是 pytest……） */
function ProjectChecks() {
  const { state, actions } = useApp();
  const projects = state.projects.filter((p) => p.exists);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  if (projects.length === 0) return null;
  const save = async (path: string, value: string) => {
    setSaving(path);
    try {
      await actions.setProjectCheck(path, value.trim() || null);
      setDraft((d) => {
        const next = { ...d };
        delete next[path];
        return next;
      });
    } catch {
      /* 错误已由 store 弹出提示 */
    } finally {
      setSaving(null);
    }
  };
  return (
    <div className="py-2">
      <div className="mb-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('各项目自己的检查命令（空着就用上面的默认值）')}</div>
      <div className="space-y-1.5">
        {projects.map((p) => {
          const value = draft[p.path] ?? p.checkCommand ?? '';
          const changed = value.trim() !== (p.checkCommand ?? '');
          return (
            <div key={p.path} className="flex items-center gap-2">
              <span className="w-[140px] shrink-0 truncate text-[calc(12px*var(--ui-scale,1))]" title={p.path}>
                {p.name}
              </span>
              <input
                aria-label={tr('{name} 的检查命令', { name: p.name })}
                className={`${inputCls} font-mono`}
                value={value}
                placeholder={tr('跟随默认')}
                onChange={(e) => setDraft((d) => ({ ...d, [p.path]: e.target.value }))}
              />
              <button className={`${btnCls} shrink-0`} disabled={!changed || saving === p.path} onClick={() => void save(p.path, value)}>
                {saving === p.path ? tr('保存中…') : tr('保存')}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 设置页里的模型选择器：下拉向下展开更合适，这里用一个包裹层翻转位置。 */
function ModelPickerBox(props: { role: 'supervisor' | 'worker'; value: ModelRef | null; onChange: (v: ModelRef) => void }) {
  const { state } = useApp();
  return (
    <div className="[&_.absolute]:!bottom-auto [&_.absolute]:!top-full [&_.absolute]:!left-0 [&_.absolute]:!right-auto [&_.absolute]:!mb-0 [&_.absolute]:!mt-2">
      <ModelPicker role={props.role} hint={tr('选择模型和思考强度')} value={props.value} models={state.models} onChange={props.onChange} />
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
        <div className="truncate text-[calc(13px*var(--ui-scale,1))]">{p.name}</div>
        <div className="truncate text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{p.id}{p.custom ? tr(' · 自定义') : ''}</div>
      </div>
      <div className="w-[96px] shrink-0 text-[calc(12px*var(--ui-scale,1))]">{p.hasKey ? <span className="font-mono text-ok">{p.keyMask}</span> : <span className="text-fg-faint">{tr('未配置')}</span>}</div>
      <input
        type="password"
        autoComplete="off"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder={p.hasKey ? tr('输入新密钥以替换') : tr('粘贴 API Key')}
        className={`${inputCls} min-w-0 flex-1`}
      />
      <button className={btnCls} disabled={busy || !val.trim()} onClick={() => void run(() => api('PUT', `/api/providers/${p.id}/key`, { key: val.trim() }), tr('密钥已保存'))}>
        {tr('保存')}
      </button>
      {p.hasKey && (
        <button className={btnCls} disabled={busy} onClick={() => void run(() => api('DELETE', `/api/providers/${p.id}/key`), tr('密钥已删除'))}>
          {tr('删除')}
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
      <div className="mb-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-warn">{tr('第一期密钥以明文保存在本机用户目录下的 secrets.json 里，页面只显示掩码。请勿在共用电脑上使用。')}</div>
      <input className={`${inputCls} mb-1`} value={q} onChange={(e) => setQ(e.target.value)} placeholder={tr('搜索 provider')} />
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
  /** 勾选后会把图片发给该模型 */
  image: boolean;
  contextWindow: string;
  maxTokens: string;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  compat: string;
  /** 是否展开完整参数编辑卡片（手动单行默认展开，批量同步默认收起成紧凑行） */
  expanded?: boolean;
}

interface FetchedModelDto {
  id: string;
  name: string;
  reasoning: boolean;
  image: boolean;
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

function slugFromBaseUrl(raw: string): string {
  try {
    const host = new URL(raw.trim()).hostname.toLowerCase().replace(/^www\./, '').replace(/^api\./, '');
    const first = host.split('.')[0] || 'relay';
    const clean = first.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
    return /^[a-z0-9]/.test(clean) ? clean : `relay-${clean || '1'}`;
  } catch {
    return '';
  }
}

/**
 * 上下文长度预设：用户点一下就把「上下文长度」和「最大输出」一起填好。
 * 让用户自己算两个 token 数字是不现实的——填小了会自动压缩、填大了直接超限报错。
 * 最大输出按上下文的大约 1/8 给，并封顶 65536，避免把额度全留成输出。
 */
const CTX_PRESETS = [
  { key: '128k', label: '128K', contextWindow: 128000, maxTokens: 8192, reasoningMaxTokens: 32768 },
  { key: '256k', label: '256K', contextWindow: 256000, maxTokens: 16384, reasoningMaxTokens: 32768 },
  { key: '512k', label: '512K', contextWindow: 512000, maxTokens: 32768, reasoningMaxTokens: 32768 },
  { key: '1m', label: '1M', contextWindow: 1000000, maxTokens: 65536, reasoningMaxTokens: 65536 },
] as const;

/** 按 contextWindow 反推是哪个预设；对不上返回 'custom'。 */
const presetOf = (ctx: string): string => CTX_PRESETS.find((p) => String(p.contextWindow) === String(Number(ctx)))?.key ?? 'custom';

const emptyRow = (): ModelRow => ({
  id: '',
  name: '',
  reasoning: false,
  image: false,
  contextWindow: '128000',
  maxTokens: '8192',
  input: '',
  output: '',
  cacheRead: '0',
  cacheWrite: '0',
  compat: '',
  expanded: true,
});

function CustomTab() {
  const { state, actions } = useApp();
  const customs = state.settings!.customProviders;
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiType, setApiType] = useState<CustomApiType>('openai-completions');
  const [rows, setRows] = useState<ModelRow[]>([emptyRow()]);
  /** 和 baseUrl 一起填的 API Key；留空表示不改动已有密钥 */
  const [apiKey, setApiKey] = useState('');
  /** 正在编辑哪个已有的 provider（null = 新增） */
  const [editing, setEditing] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const setRow = (i: number, patch: Partial<ModelRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const removeRow = (i: number) => setRows((rs) => (rs.length <= 1 ? [emptyRow()] : rs.filter((_, j) => j !== i)));

  const providerKey = (pid: string) => state.providers.find((p) => p.id === pid);
  const reset = () => {
    setEditing(null);
    setId(''); setName(''); setBaseUrl(''); setApiType('openai-completions'); setRows([emptyRow()]); setApiKey(''); setModelFilter('');
  };
  /** 把已有 provider 载入表单，连同它的模型一起改 */
  const startEdit = (pid: string) => {
    const p = customs.find((x) => x.id === pid);
    if (!p) return;
    setEditing(p.id);
    setId(p.id);
    setName(p.name);
    setBaseUrl(p.baseUrl);
    setApiType(p.api);
    setModelFilter('');
    setRows(
      p.models.map((m) => ({
        id: m.id,
        name: m.name,
        reasoning: m.reasoning,
        image: (m.input ?? []).includes('image'),
        contextWindow: String(m.contextWindow),
        maxTokens: String(m.maxTokens),
        input: String(m.cost.input),
        output: String(m.cost.output),
        cacheRead: String(m.cost.cacheRead),
        cacheWrite: String(m.cost.cacheWrite),
        compat: m.compat ? JSON.stringify(m.compat) : '',
        expanded: p.models.length === 1,
      })),
    );
    setApiKey('');
    setErr(null);
  };

  const syncModels = async () => {
    const url = baseUrl.trim();
    if (!url) {
      setErr(tr('请先填写 baseUrl'));
      return;
    }
    setErr(null);
    setSyncing(true);
    try {
      const res = await api<{ models: FetchedModelDto[] }>('POST', '/api/custom-providers/fetch-models', {
        baseUrl: url,
        api: apiType,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(editing ? { providerId: editing } : {}),
      });
      const fetched = Array.isArray(res.models) ? res.models : [];
      if (!editing && !id.trim()) {
        const slug = slugFromBaseUrl(url);
        if (slug) {
          setId(slug);
          if (!name.trim()) setName(slug);
        }
      }
      const existingNonEmpty = rows.filter((r) => r.id.trim() !== '');
      const existingIds = new Set(existingNonEmpty.map((r) => r.id.trim()));
      const additions: ModelRow[] = fetched
        .filter((m) => !existingIds.has(m.id))
        .map((m) => ({
          id: m.id,
          name: m.name || m.id,
          reasoning: m.reasoning,
          image: m.image,
          contextWindow: String(m.contextWindow),
          maxTokens: String(m.maxTokens),
          input: String(m.cost?.input ?? 0),
          output: String(m.cost?.output ?? 0),
          cacheRead: String(m.cost?.cacheRead ?? 0),
          cacheWrite: String(m.cost?.cacheWrite ?? 0),
          compat: '',
          expanded: false,
        }));
      const merged = [...existingNonEmpty, ...additions];
      setRows(merged.length ? merged : [emptyRow()]);
      actions.toast(
        existingNonEmpty.length > 0
          ? tr('已同步 {total} 个模型（新增 {added} 个）', { total: fetched.length, added: additions.length })
          : tr('已同步 {total} 个模型', { total: fetched.length }),
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncing(false);
    }
  };

  const submit = async () => {
    setErr(null);
    try {
      const models: CustomModel[] = rows.map((r, i) => {
        let compat: Record<string, unknown> | undefined;
        if (r.compat.trim()) {
          try {
            compat = JSON.parse(r.compat);
          } catch {
            throw new Error(tr('第 {p} 个模型的 compat 不是合法 JSON', { p: i + 1 }));
          }
        }
        return {
          id: r.id.trim(),
          name: r.name.trim() || r.id.trim(),
          reasoning: r.reasoning,
          // 由勾选框决定，统一按 pi 的约定写成 ['text'] 或 ['text','image']
          input: (r.image ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
          contextWindow: Number(r.contextWindow),
          maxTokens: Number(r.maxTokens),
          cost: {
            input: Number(r.input || 0),
            output: Number(r.output || 0),
            cacheRead: Number(r.cacheRead || 0),
            cacheWrite: Number(r.cacheWrite || 0),
          },
          ...(compat ? { compat } : {}),
        };
      });
      const body: CustomProvider & { apiKey?: string } = {
        id: id.trim(),
        name: name.trim() || id.trim(),
        baseUrl: baseUrl.trim(),
        api: apiType,
        models,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      };
      await api('POST', '/api/custom-providers', body);
      await actions.reload();
      const wasEditing = editing !== null;
      reset();
      actions.toast(wasEditing ? tr('已保存') : tr('已添加'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const filterText = modelFilter.trim().toLowerCase();
  const visibleRows = rows
    .map((r, index) => ({ r, index }))
    .filter(({ r }) => !filterText || `${r.id} ${r.name}`.toLowerCase().includes(filterText));

  return (
    <div>
      <div className="mb-3 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
        {tr('用于接入目录里没有的 OpenAI / Anthropic 兼容端点（例如中转站）。单价用来估算费用，请按服务商实际价格填写（美元 / 百万 token）。')}
        <div className="mt-1">
          {trx('上下文长度直接点 {el}，会自动把上下文和最大输出填好；也可以手填。', { el: <b>128K / 256K / 512K / 1M</b> })}
          <span className="text-warn">{tr('必须按模型的真实上限选：选小了会频繁触发自动压缩，选大了会在超限时直接报错。')}</span>
        </div>
        <div className="mt-1">
          {tr('勾选')} <b>{tr('支持看图')}</b> {tr('后会把图片发给该模型；模型或中转站不支持时请求会报错，所以不确定就先别勾。')}
        </div>
      </div>
      {customs.map((p) => (
        <div key={p.id} className="mb-2 flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-[calc(13px*var(--ui-scale,1))]">
          <div className="min-w-0 flex-1">
            <div className="truncate">{p.name} <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{p.id}</span></div>
            <div className="truncate text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
              {p.baseUrl} · {p.api} · {tr('{n} 个模型', { n: p.models.length })}
            </div>
            <div className="truncate text-[calc(11px*var(--ui-scale,1))]">
              {providerKey(p.id)?.hasKey ? (
                <span className="font-mono text-ok">{providerKey(p.id)!.keyMask}</span>
              ) : (
                <span className="text-warn">{tr('未配置密钥')}</span>
              )}
            </div>
          </div>
          <button className={btnCls} onClick={() => startEdit(p.id)}>{tr('编辑')}</button>
          <button className={btnCls} onClick={() => confirm(tr('删除 {name}？它的密钥也会一并删除。', { name: p.name })) && void api('DELETE', `/api/custom-providers/${p.id}`).then(actions.reload).catch((e) => actions.toast(String(e.message ?? e)))}>
            {tr('删除')}
          </button>
        </div>
      ))}
      <div className="mt-3 rounded-xl border border-line p-3">
        <div className="mb-1 flex items-center justify-between">
          <div className="text-[calc(13px*var(--ui-scale,1))] font-medium">{editing ? tr('编辑 {editing}', { editing }) : tr('添加自定义 provider')}</div>
          {editing && (
            <button className="rounded-md px-2 py-1 text-[calc(11px*var(--ui-scale,1))] text-fg-subtle underline hover:bg-hover" onClick={reset}>
              {tr('取消编辑')}
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-x-3">
          <Field label={tr('id（小写字母、数字、连字符）')} hint={editing ? tr('id 是标识，创建后不能改；要换 id 请新建一个') : undefined}>
            <input className={inputCls} value={id} onChange={(e) => setId(e.target.value)} placeholder="my-relay" disabled={editing !== null} />
          </Field>
          <Field label={tr('显示名称')}><input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('我的中转站')} /></Field>
          <Field label="baseUrl" hint={tr('OpenAI 协议通常以 /v1 结尾，Anthropic 协议通常不带 /v1')}><input className={inputCls} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://example.com/v1" /></Field>
          <Field label={tr('协议')}>
            <select className={inputCls} value={apiType} onChange={(e) => setApiType(e.target.value as CustomApiType)}>
              <option value="openai-completions">openai-completions</option>
              <option value="anthropic-messages">anthropic-messages</option>
              <option value="openai-responses">openai-responses</option>
            </select>
          </Field>
          <div className="col-span-2 flex flex-wrap items-end gap-2 py-2">
            <label className="min-w-[220px] flex-1">
              <div className="mb-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('API Key（和 baseUrl 一起保存）')}</div>
              <input
                type="password"
                autoComplete="off"
                className={`${inputCls} font-mono`}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={editing && providerKey(id)?.hasKey ? tr('已配置 {keyMask}，留空不改', { keyMask: providerKey(id)!.keyMask }) : 'sk-…'}
              />
            </label>
            <button
              type="button"
              className={`${btnCls} h-[34px] shrink-0`}
              disabled={!baseUrl.trim() || syncing}
              onClick={() => void syncModels()}
            >
              {syncing ? tr('正在同步…') : tr('同步模型列表')}
            </button>
          </div>
          <div className="col-span-2 -mt-1 mb-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
            {editing
              ? tr('留空 = 不改动已有密钥。填新值会直接替换。')
              : tr('可以现在就填，也可以先留空、之后再回来改。')}
          </div>
        </div>

        {rows.length > 1 && (
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2.5">
            <span className="text-[calc(12px*var(--ui-scale,1))] font-medium text-fg-subtle">{tr('模型列表（{n}）', { n: rows.length })}</span>
            {rows.length > 4 && (
              <input
                className="w-[180px] rounded-md border border-line bg-app px-2 py-1 text-[calc(12px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand"
                placeholder={tr('搜索模型 id…')}
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
              />
            )}
            <button
              type="button"
              className="ml-auto rounded-md px-2 py-1 text-[calc(11.5px*var(--ui-scale,1))] text-err hover:bg-err/10"
              onClick={() => {
                setRows([emptyRow()]);
                setModelFilter('');
              }}
            >
              {tr('清空全部')}
            </button>
          </div>
        )}

        <div className={rows.length > 5 ? 'mt-2 max-h-[300px] space-y-1.5 overflow-y-auto pr-1' : 'mt-2 space-y-1.5'}>
          {visibleRows.map(({ r, index: i }) => {
            const expanded = r.expanded || rows.length === 1;
            if (!expanded) {
              const ctxK = Math.round(Number(r.contextWindow || 0) / 1000);
              return (
                <div key={`${r.id}-${i}`} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[calc(12.5px*var(--ui-scale,1))]">
                  <span className="min-w-0 flex-1 truncate font-mono text-fg" title={r.id}>{r.id}</span>
                  {r.reasoning && <span className="shrink-0 rounded bg-brand/15 px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale,1))] text-brand-ink">{tr('思考')}</span>}
                  {r.image && <span className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 text-[calc(10.5px*var(--ui-scale,1))] text-fg-subtle">{tr('看图')}</span>}
                  {ctxK > 0 && <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{ctxK}K</span>}
                  <button type="button" className="shrink-0 rounded px-1.5 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover hover:text-fg" onClick={() => setRow(i, { expanded: true })}>
                    {tr('展开')}
                  </button>
                  <button type="button" className="shrink-0 rounded px-1.5 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-err hover:bg-err/10" onClick={() => removeRow(i)}>
                    {tr('删除')}
                  </button>
                </div>
              );
            }
            return (
              <div key={i} className="rounded-lg border border-line bg-surface p-2.5">
                <div className="grid grid-cols-3 gap-2">
                  <input className={inputCls} placeholder={tr('模型 id')} value={r.id} onChange={(e) => setRow(i, { id: e.target.value })} />
                  <input className={inputCls} placeholder={tr('显示名（可空）')} value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} />
                  <div className="flex flex-col justify-center gap-1">
                    <label className="flex items-center gap-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
                      <input
                        type="checkbox"
                        checked={r.reasoning}
                        onChange={(e) => setRow(i, { reasoning: e.target.checked })}
                      />
                      {tr('支持思考')}
                    </label>
                    <label className="flex items-center gap-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
                      <input type="checkbox" checked={r.image} onChange={(e) => setRow(i, { image: e.target.checked })} />
                      {tr('支持看图')}
                    </label>
                  </div>
                  <div className="col-span-3">
                    <div className="mb-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('上下文长度（点一下自动填好上下文和最大输出）')}</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {CTX_PRESETS.map((p) => {
                        const active = presetOf(r.contextWindow) === p.key;
                        return (
                          <button
                            key={p.key}
                            type="button"
                            title={tr('上下文 {p}，最大输出 {p1}', { p: p.contextWindow.toLocaleString(), p1: (r.reasoning ? p.reasoningMaxTokens : p.maxTokens).toLocaleString() })}
                            className={
                              'rounded-md border px-2.5 py-1 text-[calc(12px*var(--ui-scale,1))] ' +
                              (active ? 'border-brand bg-brand/10 text-brand-ink' : 'border-line text-fg-subtle hover:bg-hover')
                            }
                            onClick={() =>
                              setRow(i, {
                                contextWindow: String(p.contextWindow),
                                maxTokens: String(r.reasoning ? p.reasoningMaxTokens : p.maxTokens),
                              })
                            }
                          >
                            {p.label}
                          </button>
                        );
                      })}
                      <span className={'text-[calc(11px*var(--ui-scale,1))] ' + (presetOf(r.contextWindow) === 'custom' ? 'text-warn' : 'text-fg-faint')}>
                        {presetOf(r.contextWindow) === 'custom' ? tr('自定义（可手填下面两个数字）') : ''}
                      </span>
                    </div>
                  </div>
                  <input
                    className={inputCls}
                    placeholder={tr('上下文长度')}
                    value={r.contextWindow}
                    onChange={(e) => setRow(i, { contextWindow: e.target.value })}
                    inputMode="numeric"
                  />
                  <input
                    className={inputCls}
                    placeholder={tr('最大输出')}
                    value={r.maxTokens}
                    onChange={(e) => setRow(i, { maxTokens: e.target.value })}
                    inputMode="numeric"
                  />
                  <span className="self-center text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
                    {r.reasoning && Number(r.maxTokens) <= 8192 ? tr('思考模型建议 ≥32768，否则容易被思考用光') : ''}
                  </span>
                  <input className={inputCls} placeholder={tr('输入单价 $/M')} value={r.input} onChange={(e) => setRow(i, { input: e.target.value })} />
                  <input className={inputCls} placeholder={tr('输出单价 $/M')} value={r.output} onChange={(e) => setRow(i, { output: e.target.value })} />
                  <span />
                  <input className={inputCls} placeholder={tr('缓存读 $/M（可空）')} value={r.cacheRead} onChange={(e) => setRow(i, { cacheRead: e.target.value })} />
                  <input className={inputCls} placeholder={tr('缓存写 $/M（可空）')} value={r.cacheWrite} onChange={(e) => setRow(i, { cacheWrite: e.target.value })} />
                  <span />
                </div>
                <input className={`${inputCls} mt-2 font-mono`} placeholder={tr('compat（可空，JSON，例如 {"requiresReasoningContentOnAssistantMessages":true}）')} value={r.compat} onChange={(e) => setRow(i, { compat: e.target.value })} />
                {rows.length > 1 && (
                  <div className="mt-1.5 flex items-center gap-2">
                    <button type="button" className="rounded-md px-1.5 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover hover:text-fg" onClick={() => setRow(i, { expanded: false })}>
                      {tr('收起')}
                    </button>
                    <button type="button" className="rounded-md px-1.5 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-err hover:bg-err/10" onClick={() => removeRow(i)}>
                      {tr('删除')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <button className="mt-2 inline-flex items-center rounded-md px-2 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-brand-ink underline hover:bg-hover" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
          {tr('＋ 再加一个模型')}
        </button>
        {err && <div className="mt-2 rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
        <div className="mt-3"><button className={btnCls} onClick={() => void submit()}>{editing ? tr('保存修改') : tr('添加')}</button></div>
      </div>
    </div>
  );
}

/** 项目记忆：每个项目一份，存在 ~/.codingbot/memory，新任务自动带上。 */
function MemoryTab() {
  const { state, actions } = useApp();
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [cur, setCur] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () => {
    setLoading(true);
    api<MemoryItem[]>('GET', '/api/memory')
      .then((r) => {
        setItems(r);
        setLoading(false);
      })
      .catch((e) => {
        setErr(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });
  };
  useEffect(load, []);

  const open = async (path: string) => {
    setErr(null);
    try {
      const r = await api<{ path: string; text: string }>('GET', `/api/memory?path=${encodeURIComponent(path)}`);
      setCur(path);
      setText(r.text);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const save = async () => {
    if (!cur) return;
    setSaving(true);
    setErr(null);
    try {
      await api('PUT', '/api/memory', { path: cur, text });
      actions.toast(tr('记忆已保存，新任务会自动带上'));
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <p className="mb-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
            {trx('每个项目一份记忆，新任务会自动带上。它存在本机 {el}，不会写进你的仓库。你也可以在任务里让班头提议“把这条记下来”，确认后才会写入。', { el: <span className="font-mono">~/.codingbot/memory</span> })}
      </p>
      {err && <div className="mb-2 rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
      {loading ? (
        <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{tr('加载中…')}</div>
      ) : items.length === 0 ? (
        <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{tr('还没有任何项目记忆。')}</div>
      ) : (
        <div className="flex gap-3">
          <div className="w-[220px] shrink-0 space-y-1">
            {items.map((m) => (
              <button
                key={m.path}
                onClick={() => void open(m.path)}
                className={`block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))] hover:bg-hover ${cur === m.path ? 'bg-surface' : ''}`}
                title={m.path}
              >
                {m.path}
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            {cur ? (
              <>
                <div className="mb-1 truncate font-mono text-[calc(11px*var(--ui-scale,1))] text-fg-faint" title={cur}>{cur}</div>
                <textarea
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  rows={14}
                  className="w-full rounded-lg border border-line bg-app px-3 py-2 font-mono text-[calc(12.5px*var(--ui-scale,1))] leading-relaxed focus:border-brand"
                  placeholder={tr('这个项目的长期约定、偏好、注意事项…')}
                />
                <button className={`${btnCls} mt-2`} disabled={saving} onClick={() => void save()}>
                  {saving ? tr('保存中…') : tr('保存')}
                </button>
              </>
            ) : (
              <div className="text-[calc(13px*var(--ui-scale,1))] text-fg-subtle">{tr('在左侧选择一个项目查看或编辑。')}</div>
            )}
          </div>
        </div>
      )}
      {state.projects.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <div className="mb-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('从最近项目新建记忆')}</div>
          <div className="flex flex-wrap gap-1.5">
            {state.projects.slice(0, 10).map((p) => (
              <button
                key={p.path}
                className="rounded-full border border-line px-2.5 py-1 text-[calc(11px*var(--ui-scale,1))] hover:bg-hover"
                onClick={() => void open(p.path)}
              >
                {tr('＋')} {p.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** 关于：版本和自动更新。新版本从 GitHub Release 后台下载，下载好后可以马上重启更新 */
function AboutTab() {
  const { actions } = useApp();
  const update = useUpdateState();
  const [checking, setChecking] = useState(false);
  if (!isDesktop()) return <p className="text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('网页版没有自动更新：桌面版会自动检查 GitHub 上的新版本。')}</p>;
  if (!update) return <p className="text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('这个版本的桌面端还不能自动更新，请到 GitHub 下载新版安装包。')}</p>;
  const check = async () => {
    setChecking(true);
    try {
      await desktop()?.checkForUpdates?.();
    } catch (e) {
      actions.toast(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };
  const busy = checking || update.status === 'checking';
  return (
    <div className="space-y-3">
      <div className="text-[calc(14px*var(--ui-scale,1))] font-medium">{tr('码班 {version}', { version: update.current })}</div>
      <p className={`text-[calc(12px*var(--ui-scale,1))] ${update.status === 'error' ? 'text-warn' : 'text-fg-subtle'}`} aria-live="polite">
        {updateStatusText(update)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {update.status === 'ready' ? (
          <button className={saveCls} onClick={() => void restartToUpdate(actions.toast)}>
            {tr('重启并更新')}
          </button>
        ) : (
          <button className={btnCls} disabled={update.status === 'disabled' || update.status === 'downloading' || busy} onClick={() => void check()}>
            {busy ? tr('正在检查…') : tr('检查更新')}
          </button>
        )}
        {update.releaseUrl && (
          <a className={btnCls} href={update.releaseUrl} target="_blank" rel="noreferrer">
            {tr('查看发布说明')}
          </a>
        )}
      </div>
      <p className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
        {tr('启动后和之后每隔几小时检查一次 GitHub 上的新版本，在后台下载。下载好后可以马上重启更新，也可以等下次退出时自动安装；有任务在跑时会先问你。')}
      </p>
    </div>
  );
}

/** 界面语言：选了立即生效，同时存进设置（下次启动、桌面版菜单都按它来） */
function LanguagePicker() {
  const { state, actions } = useApp();
  const lang = useLang();
  const [busy, setBusy] = useState(false);
  const change = async (next: Lang) => {
    const prev = getLang();
    setLang(next);
    setBusy(true);
    try {
      await api('PUT', '/api/settings', { ...state.settings, language: next });
      await actions.reload();
    } catch (e) {
      setLang(prev);
      actions.toast(tr('切换语言失败：{error}', { error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <label className="flex items-center gap-1.5 text-fg-subtle" title={tr('界面语言')}>
      <Icon name="globe" size={14} />
      <select
        aria-label={tr('界面语言')}
        value={lang}
        disabled={busy || !state.settings}
        onChange={(e) => void change(e.target.value as Lang)}
        className="rounded-md border border-line bg-app px-2 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg focus:border-brand disabled:opacity-60"
      >
        {LANGUAGES.map((l) => (
          <option key={l.value} value={l.value}>
            {l.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const THEME_LABELS: Record<ThemeMode, string> = {
  system: N('系统'),
  dark: N('深色'),
  light: N('浅色'),
};
/** 主题按钮顺序：系统 / 深色 / 浅色 */
const THEME_ORDER: ThemeMode[] = ['system', 'dark', 'light'];

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const roundHalf = (n: number) => Math.round(n * 2) / 2;

/** 设置里的一行：左边标签和说明，右边控件 */
function SettingRow({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-[180px]">
        <div className="text-[calc(13px*var(--ui-scale,1))] font-medium text-fg">{label}</div>
        {hint && <div className="mt-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{hint}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </div>
  );
}

/**
 * 字体下拉：列出本机已安装的字体（每项用该字体渲染自己的名字），带搜索和清除。
 * 拿不到字体列表时（系统不支持等）退回手填字体名。
 */
function FontCombo({
  label,
  value,
  fonts,
  placeholder,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  fonts: string[];
  placeholder: string;
  disabled?: boolean;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement>(null);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? fonts.filter((f) => f.toLowerCase().includes(q)) : fonts;
  }, [fonts, query]);
  const close = () => {
    setOpen(false);
    setQuery('');
  };
  const pick = (name: string) => {
    close();
    onChange(name);
  };
  if (fonts.length === 0) {
    return (
      <input
        aria-label={label}
        className={`${inputCls} h-9 w-[260px] max-w-full`}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  // 字体名里不能带引号/反斜杠，避免拼 style 时出问题
  const fontStyle = (name: string) => ({ fontFamily: `"${name.replace(/["'\\]/g, '')}", sans-serif` });
  return (
    <div ref={anchorRef} className="relative w-[260px] max-w-full">
      <div className="flex h-9 w-full items-center rounded-lg border border-line bg-app focus-within:border-brand">
        <button
          type="button"
          disabled={disabled}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
          className="flex h-full min-w-0 flex-1 items-center px-2.5 text-left text-[calc(13px*var(--ui-scale,1))] text-fg"
        >
          <span className="truncate" style={value ? fontStyle(value) : undefined}>
            {value || placeholder}
          </span>
        </button>
        {value && (
          <button
            type="button"
            disabled={disabled}
            aria-label={tr('使用默认字体')}
            title={tr('使用默认字体')}
            onClick={() => pick('')}
            className="rounded p-1 text-fg-faint hover:bg-hover hover:text-fg"
          >
            <Icon name="close" size={12} />
          </button>
        )}
        <button
          type="button"
          disabled={disabled}
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => (open ? close() : setOpen(true))}
          className="mr-1 rounded p-1 text-fg-faint hover:bg-hover hover:text-fg"
        >
          <Icon name="chevronDown" size={14} />
        </button>
      </div>
      <Popover open={open} anchorRef={anchorRef} onClose={close} align="right" side="bottom" maxWidth={300} className="rounded-xl border border-line-strong bg-card shadow-2xl">
        <div className="border-b border-line p-2">
          <input
            autoFocus
            aria-label={tr('搜索字体')}
            placeholder={tr('搜索字体')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full rounded-md border border-line bg-app px-2 py-1 text-[calc(12px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand"
          />
        </div>
        <div role="listbox" aria-label={label} className="min-h-0 flex-1 overflow-y-auto p-1">
          <button
            type="button"
            role="option"
            aria-selected={value === ''}
            onClick={() => pick('')}
            className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[calc(13px*var(--ui-scale,1))] ${value === '' ? 'bg-hover text-fg' : 'text-fg-subtle hover:bg-hover hover:text-fg'}`}
          >
            {placeholder}
            {value === '' && <Icon name="check" size={13} className="text-brand-ink" />}
          </button>
          {filtered.map((name) => (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={value === name}
              onClick={() => pick(name)}
              style={fontStyle(name)}
              className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[calc(13px*var(--ui-scale,1))] ${value === name ? 'bg-hover text-fg' : 'text-fg hover:bg-hover'}`}
            >
              <span className="truncate">{name}</span>
              {value === name && <Icon name="check" size={13} className="text-brand-ink" />}
            </button>
          ))}
          {filtered.length === 0 && <div className="px-2 py-3 text-center text-[calc(12px*var(--ui-scale,1))] text-fg-faint">{tr('没有匹配的字体')}</div>}
        </div>
      </Popover>
    </div>
  );
}

/** 外观：主题、界面缩放、界面/代码字体和代码字号，改了立即生效并保存 */
function AppearanceTab() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const cur: AppearanceSettings = { ...DEFAULT_APPEARANCE, ...(s.appearance ?? {}) };
  const [uiFont, setUiFont] = useState(cur.fontUi);
  const [monoFont, setMonoFont] = useState(cur.fontMono);
  const [uiSize, setUiSize] = useState(cur.fontUiSize);
  const [monoSize, setMonoSize] = useState(cur.fontMonoSize);
  /** 代码字号输入框里正在敲的文本（允许先敲到一半，失焦或合法时再生效） */
  const [monoDraft, setMonoDraft] = useState(String(cur.fontMonoSize));
  const [fonts, setFonts] = useState<string[]>([]);
  const debounce = useRef<number | null>(null);
  /** 本地最新的一份外观（预览和保存都以它为准，避免慢回来的 reload 把刚点的又盖回去） */
  const latest = useRef<AppearanceSettings>(cur);
  /** 还在路上（含 300ms 防抖等待）的保存次数；大于 0 时不拿服务端的旧值覆盖本地表单 */
  const pending = useRef(0);
  /** 防抖里还没发出去的那次保存（切换分类、卸载时立刻补发，避免刚点的改动丢掉） */
  const queued = useRef<{ body: Record<string, unknown>; next: AppearanceSettings; prev: AppearanceSettings } | null>(null);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // 本机字体列表（下拉用）；接口没有或失败时退回手填
  useEffect(() => {
    let alive = true;
    void api<{ fonts?: unknown }>('GET', '/api/fonts')
      .then((r) => {
        if (!alive) return;
        const list = r && Array.isArray(r.fonts) ? r.fonts.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
        setFonts(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** 把一份外观同步到表单控件上 */
  const syncLocal = (a: AppearanceSettings) => {
    setUiFont(a.fontUi);
    setMonoFont(a.fontMono);
    setUiSize(a.fontUiSize);
    setMonoSize(a.fontMonoSize);
    setMonoDraft(String(a.fontMonoSize));
  };

  // 同步表单（外部改回来时）；有保存还在路上，或者服务端的值就是本地刚存的那份时不重写表单，
  // 避免慢回来的 reload 把正在敲的字（比如代码字号输入到一半）盖掉
  useEffect(() => {
    if (pending.current > 0) return;
    const l = latest.current;
    if (
      cur.theme === l.theme &&
      cur.fontUi === l.fontUi &&
      cur.fontMono === l.fontMono &&
      cur.fontUiSize === l.fontUiSize &&
      cur.fontMonoSize === l.fontMonoSize
    ) {
      return;
    }
    latest.current = cur;
    syncLocal(cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur.fontUi, cur.fontMono, cur.fontUiSize, cur.fontMonoSize, cur.theme]);

  /** 取消还没触发的防抖保存 */
  const clearDebounce = () => {
    if (debounce.current !== null) {
      window.clearTimeout(debounce.current);
      debounce.current = null;
      pending.current = Math.max(0, pending.current - 1);
    }
    queued.current = null;
  };

  /** 保存失败：回到保存前的那份（只在没有更新的修改时回滚） */
  const rollback = (next: AppearanceSettings, prev: AppearanceSettings, e: unknown) => {
    if (latest.current === next) {
      latest.current = prev;
      applyAppearance(prev);
      syncLocal(prev);
    }
    actions.toast(tr('保存外观设置失败：{error}', { error: e instanceof Error ? e.message : String(e) }));
  };

  /** 保存一份外观（立即 PUT；失败回滚并 toast） */
  const save = async (next: AppearanceSettings) => {
    clearDebounce();
    const prev = latest.current;
    latest.current = next;
    syncLocal(next);
    applyAppearance(next);
    pending.current += 1;
    try {
      await api('PUT', '/api/settings', { ...s, appearance: next });
      await actions.reload();
    } catch (e) {
      rollback(next, prev, e);
    } finally {
      pending.current = Math.max(0, pending.current - 1);
    }
  };

  const setTheme = (theme: ThemeMode) => void save({ ...latest.current, theme });

  /** 本地先预览，停止操作 300ms 后保存 */
  const preview = (patch: Partial<AppearanceSettings>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    applyAppearance(next);
  };
  const commitLater = (patch: Partial<AppearanceSettings>) => {
    clearDebounce();
    const prev = latest.current;
    const next = { ...prev, ...patch };
    latest.current = next;
    applyAppearance(next);
    pending.current += 1;
    const body = { ...s, appearance: next };
    queued.current = { body, next, prev };
    debounce.current = window.setTimeout(() => {
      debounce.current = null;
      queued.current = null;
      void api('PUT', '/api/settings', body)
        .then(() => actions.reload())
        .catch((e: unknown) => rollback(next, prev, e))
        .finally(() => {
          pending.current = Math.max(0, pending.current - 1);
        });
    }, 300);
  };

  const changeFont = (key: 'fontUi' | 'fontMono', raw: string) => {
    if (key === 'fontUi') setUiFont(raw);
    else setMonoFont(raw);
    preview(key === 'fontUi' ? { fontUi: raw } : { fontMono: raw });
    commitLater(key === 'fontUi' ? { fontUi: raw.trim() } : { fontMono: raw.trim() });
  };

  const uiPercent = uiScalePercent(uiSize);
  /** 按百分比设置界面缩放（夹在 80%–140%） */
  const setUiScalePercent = (pct: number) => {
    const p = clamp(pct, UI_SCALE.minPct, UI_SCALE.maxPct);
    const px = Math.round(((UI_SCALE.base * p) / 100) * 100) / 100;
    if (px === uiSize) return;
    setUiSize(px);
    preview({ fontUiSize: px });
    commitLater({ fontUiSize: px });
  };
  const stepUiScale = (dir: 1 | -1) => {
    const next = stepUiScalePx(uiSize, dir);
    if (next === uiSize) return;
    setUiSize(next);
    preview({ fontUiSize: next });
    commitLater({ fontUiSize: next });
  };

  /** 应用一个代码字号（预览 + 防抖保存），不动输入框里正在敲的文字 */
  const commitMonoSize = (v: number) => {
    if (v === monoSize) return;
    setMonoSize(v);
    preview({ fontMonoSize: v });
    commitLater({ fontMonoSize: v });
  };
  /** 按钮/失焦用：夹在 10–18px，按 0.5 取整，并把输入框文字改成取整后的值 */
  const setMonoSizeValue = (value: number) => {
    const v = clamp(roundHalf(value), MONO_FONT_SIZE_RANGE.min, MONO_FONT_SIZE_RANGE.max);
    setMonoDraft(String(v));
    commitMonoSize(v);
  };

  const reset = () => {
    void save({ ...DEFAULT_APPEARANCE });
  };

  // 离开面板（切换分类、关设置）时：把防抖里还没发出去的保存立刻补发，别把刚点的改动弄丢
  useEffect(
    () => () => {
      if (debounce.current === null) return;
      window.clearTimeout(debounce.current);
      debounce.current = null;
      const q = queued.current;
      queued.current = null;
      if (q) {
        void api('PUT', '/api/settings', q.body)
          .then(() => actionsRef.current.reload())
          .catch(() => undefined);
      }
    },
    [],
  );

  const zoomBtnCls = 'flex h-8 w-8 items-center justify-center rounded-lg border border-line text-fg-subtle hover:bg-hover hover:text-fg disabled:opacity-40';
  const kbdCls = 'rounded border border-line bg-surface px-1 py-px text-[calc(10px*var(--ui-scale,1))] text-fg-subtle';

  return (
    <div className="space-y-5">
      <section>
        <h3 className="mb-2 text-[calc(13px*var(--ui-scale,1))] font-semibold text-fg">{tr('界面')}</h3>
        <div className="divide-y divide-line rounded-xl border border-line-strong bg-card">
          <SettingRow label={tr('主题')} hint={tr('跟随系统会随电脑的深浅色自动切换。')}>
            <div role="group" aria-label={tr('主题')} className="inline-flex rounded-lg border border-line bg-surface p-0.5">
              {THEME_ORDER.map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={cur.theme === m}
                  onClick={() => setTheme(m)}
                  className={`rounded-md px-3 py-1 text-[calc(12.5px*var(--ui-scale,1))] transition-colors ${cur.theme === m ? 'bg-card font-medium text-fg shadow-sm' : 'text-fg-subtle hover:text-fg'}`}
                >
                  {tr(THEME_LABELS[m])}
                </button>
              ))}
            </div>
          </SettingRow>

          <SettingRow
            label={tr('用户界面缩放')}
            hint={
              <span className="inline-flex flex-wrap items-center gap-1">
                <kbd className={kbdCls}>Ctrl</kbd>+<kbd className={kbdCls}>=</kbd> / <kbd className={kbdCls}>Ctrl</kbd>+<kbd className={kbdCls}>-</kbd>
                <span className="ml-1">{tr('调整界面缩放（焦点在输入框时不触发）')}</span>
              </span>
            }
          >
            <button type="button" aria-label={tr('缩小界面')} title={tr('缩小界面')} disabled={uiPercent <= UI_SCALE.minPct} onClick={() => stepUiScale(-1)} className={zoomBtnCls}>
              <span className="text-[calc(15px*var(--ui-scale,1))] leading-none">−</span>
            </button>
            <span className="w-12 text-center text-[calc(13px*var(--ui-scale,1))] tabular-nums text-fg" aria-live="polite">
              {uiPercent}%
            </span>
            <button type="button" aria-label={tr('放大界面')} title={tr('放大界面')} disabled={uiPercent >= UI_SCALE.maxPct} onClick={() => stepUiScale(1)} className={zoomBtnCls}>
              <span className="text-[calc(15px*var(--ui-scale,1))] leading-none">+</span>
            </button>
            <button type="button" className={`${btnCls} ml-1`} onClick={() => setUiScalePercent(100)}>
              {tr('重置')}
            </button>
          </SettingRow>

          <SettingRow label={tr('界面字体')} hint={tr('留空使用默认字体。')}>
            <FontCombo label={tr('界面字体')} value={uiFont} fonts={fonts} placeholder={tr('默认（系统字体）')} onChange={(v) => changeFont('fontUi', v)} />
          </SettingRow>

          <SettingRow label={tr('代码字体')} hint={tr('代码块、命令输出等使用。留空使用默认等宽字体。')}>
            <FontCombo label={tr('代码字体')} value={monoFont} fonts={fonts} placeholder={tr('默认（Consolas 等）')} onChange={(v) => changeFont('fontMono', v)} />
          </SettingRow>

          <SettingRow label={tr('代码字号')} hint={tr('代码块、命令输出和 diff 的字号。')}>
            <button
              type="button"
              aria-label={tr('减小代码字号')}
              title={tr('减小代码字号')}
              disabled={monoSize <= MONO_FONT_SIZE_RANGE.min}
              onClick={() => setMonoSizeValue(monoSize - 0.5)}
              className={zoomBtnCls}
            >
              <span className="text-[calc(15px*var(--ui-scale,1))] leading-none">−</span>
            </button>
            <input
              type="text"
              inputMode="decimal"
              aria-label={tr('代码字号')}
              value={monoDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setMonoDraft(raw);
                const v = Number(raw);
                // 敲到一半（空、越界、不是数字）先不生效，等输入完整或失焦；输入里的原文保留，方便继续敲小数
                if (raw.trim() !== '' && /^\d+(\.\d+)?$/.test(raw.trim()) && v >= MONO_FONT_SIZE_RANGE.min && v <= MONO_FONT_SIZE_RANGE.max) commitMonoSize(v);
              }}
              onBlur={() => {
                const v = Number(monoDraft);
                if (monoDraft.trim() === '' || !Number.isFinite(v)) setMonoDraft(String(monoSize));
                else {
                  const c = clamp(v, MONO_FONT_SIZE_RANGE.min, MONO_FONT_SIZE_RANGE.max);
                  setMonoDraft(String(c));
                  commitMonoSize(c);
                }
              }}
              className="h-8 w-[76px] rounded-lg border border-line bg-app text-center text-[calc(13px*var(--ui-scale,1))] tabular-nums text-fg focus:border-brand"
            />
            <button
              type="button"
              aria-label={tr('增大代码字号')}
              title={tr('增大代码字号')}
              disabled={monoSize >= MONO_FONT_SIZE_RANGE.max}
              onClick={() => setMonoSizeValue(monoSize + 0.5)}
              className={zoomBtnCls}
            >
              <span className="text-[calc(15px*var(--ui-scale,1))] leading-none">+</span>
            </button>
            <span className="text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('像素')}</span>
          </SettingRow>
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-[calc(13px*var(--ui-scale,1))] font-semibold text-fg">{tr('预览')}</h3>
        <div className="rounded-xl border border-line-strong bg-card p-4">
          <div className="text-[calc(14px*var(--ui-scale,1))] text-fg">{tr('你好，这是界面字体预览。Hello, this is a font preview.')}</div>
          <div className="mt-2 rounded-lg border border-line bg-sidebar p-3">
            <pre className="m-0 overflow-x-auto font-mono text-[calc(12.5px*var(--code-scale,1))] leading-relaxed text-fg">
              {'const greet = (name: string) => `Hello, ${name}!`;\nconsole.log(greet("Maban"));'}
            </pre>
          </div>
        </div>
      </section>

      <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
        <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('修改立即生效，并保存到设置。')}</span>
        <button type="button" className={btnCls} onClick={reset}>
          {tr('恢复默认')}
        </button>
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const { state, actions } = useApp();
  const [tab, setTab] = useState<Tab>('models');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[data-popover]')) actions.openSettings(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions]);
  const current = TABS.find(([k]) => k === tab);
  return (
    <div className="modal-backdrop fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-2 sm:p-6" onMouseDown={(e) => e.target === e.currentTarget && actions.openSettings(false)}>
      <div role="dialog" aria-modal="true" aria-label={tr('设置')} className="flex h-[min(700px,90vh)] w-full max-w-[980px] overflow-hidden rounded-2xl border border-line-strong bg-card shadow-2xl">
        {/* 左侧分类导航：窄屏只留图标 */}
        <aside className="flex w-[56px] shrink-0 flex-col border-r border-line bg-sidebar sm:w-[190px]">
          <div className="hidden px-4 pt-4 pb-2 text-[calc(15px*var(--ui-scale,1))] font-semibold text-fg sm:block">{tr('设置')}</div>
          <nav aria-label={tr('设置分类')} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pt-2 pb-3 sm:px-2 sm:pt-0">
            {TABS.map(([k, icon, label]) => (
              <button
                key={k}
                type="button"
                data-tab={k}
                aria-pressed={tab === k}
                title={tr(label)}
                onClick={() => setTab(k)}
                className={`flex w-full items-center justify-center gap-2.5 rounded-lg px-2 py-2 text-left text-[calc(13px*var(--ui-scale,1))] transition-colors sm:justify-start sm:px-2.5 ${tab === k ? 'bg-hover font-medium text-fg' : 'text-fg-subtle hover:bg-hover hover:text-fg'}`}
              >
                <Icon name={icon} size={16} />
                <span className="hidden truncate sm:inline">{tr(label)}</span>
              </button>
            ))}
          </nav>
        </aside>
        {/* 右侧内容 */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3">
            <div className="flex min-w-0 items-center gap-1.5 text-[calc(14px*var(--ui-scale,1))]">
              <span className="text-fg-faint">{tr('设置')}</span>
              <Icon name="chevronRight" size={13} className="text-fg-faint" />
              <span className="truncate font-medium text-fg">{current ? tr(current[2]) : ''}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <LanguagePicker />
              <button aria-label={tr('关闭设置')} className="rounded-md p-1.5 text-fg-subtle hover:bg-hover" onClick={() => actions.openSettings(false)}><Icon name="close" /></button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {!state.settings ? (
              <div className="text-fg-subtle">{tr('加载中…')}</div>
            ) : tab === 'models' ? (
              <ModelsTab />
            ) : tab === 'keys' ? (
              <KeysTab />
            ) : tab === 'custom' ? (
              <CustomTab />
            ) : tab === 'network' ? (
              <NetworkTab />
            ) : tab === 'appearance' ? (
              <AppearanceTab />
            ) : tab === 'computer' ? (
              <ComputerTab />
            ) : tab === 'proactive' ? (
              <ProactiveTab />
            ) : tab === 'about' ? (
              <AboutTab />
            ) : (
              <MemoryTab />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

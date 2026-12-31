import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api';
import { useApp } from '../store';
import { desktop } from '../platform';
import { tr } from '../i18n';
import type { JobEventKind, JobRecord, ProactiveSettings } from '../types';
import { DAY_LABELS, DECISION_LABELS, EVENT_LABELS, RUN_LABELS, eventsText, jobStatusText, leadText, scheduleText, when } from '../jobs';

const inputCls = 'w-full rounded-lg border border-line bg-app px-2.5 py-1.5 text-[calc(13px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand';
const btnCls = 'shrink-0 rounded-lg border border-line-strong px-2.5 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover disabled:opacity-40';
const saveCls = 'rounded-lg bg-brand px-5 py-2 text-[calc(13px*var(--ui-scale,1))] font-medium text-brand-fg hover:brightness-110 disabled:opacity-40';
const DEFAULT: ProactiveSettings = { watch: false, screenshot: true, awayMinutes: 15, quietMinutes: 120 };
const EVENTS: JobEventKind[] = ['git', 'task', 'back', 'wake'];
const errOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <div className="mb-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{label}</div>
      {children}
    </label>
  );
}

/** 只在离开输入框时保存的数字（不用每敲一个字就存一次） */
function MinutesInput({ value, min, max, disabled, onSave, label }: { value: number; min: number; max: number; disabled?: boolean; onSave: (v: number) => void; label: string }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  return (
    <input
      type="number"
      aria-label={label}
      min={min}
      max={max}
      disabled={disabled}
      className="w-20 rounded-lg border border-line bg-app px-2 py-1 text-[calc(13px*var(--ui-scale,1))] focus:border-brand disabled:opacity-50"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        const n = Math.round(Number(v));
        if (Number.isFinite(n) && n >= min && n <= max && n !== value) onSave(n);
        else setV(String(value));
      }}
    />
  );
}

/** 主动帮忙的总开关和节奏；开机自启动（桌面版装好的才有） */
function ProactiveSection() {
  const { state, actions } = useApp();
  const s = state.settings!;
  const p: ProactiveSettings = { ...DEFAULT, ...(s.proactive ?? {}) };
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [auto, setAuto] = useState<{ supported: boolean; on: boolean } | null>(null);
  useEffect(() => {
    void desktop()
      ?.getAutoStart?.()
      .then(setAuto)
      .catch(() => undefined);
  }, []);
  const save = async (patch: Partial<ProactiveSettings>) => {
    setBusy(true);
    setErr('');
    try {
      await api('PUT', '/api/settings', { ...s, proactive: { ...p, ...patch } });
      await actions.reload();
      void desktop()?.proactiveChanged?.()?.catch(() => undefined);
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy(false);
    }
  };
  const setAutoStart = async (on: boolean) => {
    setErr('');
    const r = await desktop()?.setAutoStart?.(on);
    if (r?.ok) setAuto({ supported: true, on: r.on === true });
    else if (r?.error) setErr(r.error);
  };
  return (
    <section aria-label={tr('主动帮忙')}>
      <h3 className="text-[calc(14px*var(--ui-scale,1))] font-medium">{tr('主动帮忙')}</h3>
      <label className="mt-2 flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={p.watch} disabled={busy} onChange={(e) => void save({ watch: e.target.checked })} />
        <span>
          <span className="text-[calc(13px*var(--ui-scale,1))]">{tr('看我在做什么，主动帮忙')}</span>
          <span className="mt-0.5 block text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
            {p.watch
              ? tr('开着：你离开 {n} 分钟以上再回到电脑前时，码班看一眼你离开期间发生了什么、快到时间的定时任务和项目里的情况{shot}，有值得说的就在首页提一两条建议（你没在看码班时发系统通知），你点了才做。随时可以在这里或托盘菜单里关掉。', {
                  n: p.awayMinutes,
                  shot: p.screenshot ? tr('，还有你正在用的窗口标题和屏幕截图（发给模型服务商，不存盘）') : '',
                })
              : tr('关着：不截屏、不读窗口标题，你回来时也不提建议。定时任务不受影响，照常按时看、按时做。')}
          </span>
        </span>
      </label>
      <div className={`ml-6 mt-2 space-y-2 ${p.watch ? '' : 'opacity-50'}`}>
        <label className="flex items-center gap-2 text-[calc(13px*var(--ui-scale,1))]">
          <input type="checkbox" checked={p.screenshot} disabled={busy || !p.watch} onChange={(e) => void save({ screenshot: e.target.checked })} />
          {tr('附上屏幕截图和当前窗口的标题')}
        </label>
        <div className="flex flex-wrap items-center gap-2 text-[calc(13px*var(--ui-scale,1))]">
          {tr('离开多久算离开')}
          <MinutesInput label={tr('离开多久算离开')} value={p.awayMinutes} min={1} max={240} disabled={busy || !p.watch} onSave={(v) => void save({ awayMinutes: v })} />
          {tr('分钟')}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[calc(13px*var(--ui-scale,1))]">
          {tr('两次主动建议至少隔')}
          <MinutesInput label={tr('两次主动建议至少隔')} value={p.quietMinutes} min={10} max={1440} disabled={busy || !p.watch} onSave={(v) => void save({ quietMinutes: v })} />
          {tr('分钟')}
        </div>
      </div>
      {auto?.supported && (
        <label className="mt-3 flex items-center gap-2 text-[calc(13px*var(--ui-scale,1))]">
          <input type="checkbox" checked={auto.on} onChange={(e) => void setAutoStart(e.target.checked)} />
          {tr('开机自动启动（只进托盘，定时任务照常跑）')}
        </label>
      )}
      {err && <div className="mt-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
    </section>
  );
}

function JobDetail({ j }: { j: JobRecord }) {
  return (
    <div className="ml-6 mt-2 space-y-1.5 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
      <div className="md-pre text-[calc(12.5px*var(--ui-scale,1))] text-fg">{j.instructions}</div>
      <div>
        {leadText(j.leadMinutes)}
        {j.events.length > 0 && ` · ${eventsText(j.events)}`}
      </div>
      {j.lastRun && (
        <div>
          {tr('上一次：{at} {status}', { at: when(j.lastRun.at), status: tr(RUN_LABELS[j.lastRun.status]) })}
          {j.lastRun.summary && ` · ${j.lastRun.summary}`}
        </div>
      )}
      {j.checks.length > 0 && (
        <div>
          <div>{tr('最近几次看一眼：')}</div>
          <ul className="mt-0.5 space-y-0.5">
            {j.checks
              .slice(-6)
              .reverse()
              .map((c) => (
                <li key={`${c.at}-${c.decision}`}>
                  {when(c.at)} · {tr(DECISION_LABELS[c.decision])} · {c.reason || c.trigger}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface FormState {
  title: string;
  instructions: string;
  projectPath: string;
  repeat: 'daily' | 'weekly' | 'interval' | 'once';
  time: string;
  days: number[];
  hours: string;
  at: string;
  leadMinutes: string;
  events: JobEventKind[];
}

function JobForm({ onDone }: { onDone: () => void }) {
  const { state } = useApp();
  const projects = state.projects.filter((p) => p.exists);
  const [f, setF] = useState<FormState>({
    title: '',
    instructions: '',
    projectPath: projects[0]?.path ?? '',
    repeat: 'daily',
    time: '09:00',
    days: [1],
    hours: '6',
    at: '',
    leadMinutes: '',
    events: [],
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<FormState>) => setF((x) => ({ ...x, ...patch }));
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const submit = async () => {
    setBusy(true);
    setErr('');
    try {
      await api('POST', '/api/jobs', {
        title: f.title,
        instructions: f.instructions,
        projectPath: f.projectPath,
        repeat: f.repeat,
        time: f.time,
        days: f.days,
        hours: Number(f.hours),
        at: f.at,
        events: f.events,
        ...(f.leadMinutes.trim() ? { leadMinutes: Number(f.leadMinutes) } : {}),
      });
      onDone();
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy(false);
    }
  };
  if (projects.length === 0) return <div className="my-3 text-[calc(12.5px*var(--ui-scale,1))] text-fg-subtle">{tr('还没有项目。先在首页选好项目建一个任务。')}</div>;
  return (
    <div className="my-3 space-y-3 rounded-xl border border-line p-3">
      <Field label={tr('名字')}>
        <input className={inputCls} value={f.title} placeholder={tr('例如：每天的提交小结')} onChange={(e) => set({ title: e.target.value })} />
      </Field>
      <Field label={tr('项目')}>
        <select className={inputCls} value={f.projectPath} onChange={(e) => set({ projectPath: e.target.value })}>
          {projects.map((p) => (
            <option key={p.path} value={p.path}>
              {p.name} — {p.path}
            </option>
          ))}
        </select>
      </Field>
      <Field label={tr('每次要做什么')}>
        <textarea className={inputCls} rows={3} value={f.instructions} placeholder={tr('写清楚要做什么、做到什么程度、结果放在哪')} onChange={(e) => set({ instructions: e.target.value })} />
      </Field>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={tr('多久一次')}>
          <select className={inputCls} value={f.repeat} onChange={(e) => set({ repeat: e.target.value as FormState['repeat'] })}>
            <option value="daily">{tr('每天')}</option>
            <option value="weekly">{tr('每周')}</option>
            <option value="interval">{tr('每隔几小时')}</option>
            <option value="once">{tr('只做一次')}</option>
          </select>
        </Field>
        {(f.repeat === 'daily' || f.repeat === 'weekly') && (
          <Field label={tr('最晚几点要好')}>
            <input type="time" className={inputCls} value={f.time} onChange={(e) => set({ time: e.target.value })} />
          </Field>
        )}
        {f.repeat === 'interval' && (
          <Field label={tr('每隔几小时')}>
            <input type="number" min={0.25} step={0.25} className={inputCls} value={f.hours} onChange={(e) => set({ hours: e.target.value })} />
          </Field>
        )}
        {f.repeat === 'once' && (
          <Field label={tr('最晚什么时候要好')}>
            <input type="datetime-local" className={inputCls} value={f.at} onChange={(e) => set({ at: e.target.value })} />
          </Field>
        )}
        <Field label={tr('最早提前多少分钟（不填用默认）')}>
          <input type="number" min={0} className={inputCls} value={f.leadMinutes} onChange={(e) => set({ leadMinutes: e.target.value })} />
        </Field>
      </div>
      {f.repeat === 'weekly' && (
        <div className="flex flex-wrap gap-3 text-[calc(13px*var(--ui-scale,1))]">
          {DAY_LABELS.map((d, i) => (
            <label key={d} className="flex items-center gap-1">
              <input type="checkbox" checked={f.days.includes(i)} onChange={() => set({ days: toggle(f.days, i) })} />
              {tr(d)}
            </label>
          ))}
        </div>
      )}
      <div className="text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
        {tr('这些事发生时也想起它、看看要不要做：')}
        <div className="mt-1 flex flex-wrap gap-3 text-[calc(13px*var(--ui-scale,1))] text-fg">
          {EVENTS.map((k) => (
            <label key={k} className="flex items-center gap-1">
              <input type="checkbox" checked={f.events.includes(k)} onChange={() => set({ events: toggle(f.events, k) })} />
              {tr(EVENT_LABELS[k])}
            </label>
          ))}
        </div>
      </div>
      {err && <div className="text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
      <div className="flex justify-end">
        <button className={saveCls} disabled={busy} onClick={() => void submit()}>
          {tr('建好')}
        </button>
      </div>
    </div>
  );
}

function JobsSection() {
  const { actions } = useApp();
  const [jobs, setJobs] = useState<JobRecord[] | null>(null);
  const [err, setErr] = useState('');
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(
    () =>
      api<JobRecord[]>('GET', '/api/jobs')
        .then(setJobs)
        .catch((e) => setErr(errOf(e))),
    [],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);
  const act = async (fn: () => Promise<unknown>) => {
    setErr('');
    try {
      await fn();
      await load();
    } catch (e) {
      setErr(errOf(e));
    }
  };
  return (
    <section aria-label={tr('定时任务')}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[calc(14px*var(--ui-scale,1))] font-medium">{tr('定时任务')}</h3>
        <button className={btnCls} onClick={() => setAdding((x) => !x)}>
          {adding ? tr('取消') : tr('新建定时任务')}
        </button>
      </div>
      <p className="mt-1 text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
        {tr('每件事写清楚最晚什么时候要好。码班在可以提前做的时间段里自己看要不要做、能不能提前做完，有相关的事发生时（比如项目有新提交）也会想起来看一眼；做的时候用完全访问权限，每次都在这件事自己的会话里接着做。码班没开着时错过的，下次启动补做一次。')}
      </p>
      {adding && (
        <JobForm
          onDone={() => {
            setAdding(false);
            void load();
          }}
        />
      )}
      {jobs === null ? (
        <div className="mt-3 text-[calc(12.5px*var(--ui-scale,1))] text-fg-subtle">{tr('加载中…')}</div>
      ) : jobs.length === 0 ? (
        <div className="mt-3 text-[calc(12.5px*var(--ui-scale,1))] text-fg-faint">{tr('还没有定时任务。可以在这里新建，也可以在对话里跟班头说「以后每天…」，它会提议建一个。')}</div>
      ) : (
        <ul className="mt-3 divide-y divide-line border-y border-line">
          {jobs.map((j) => (
            <li key={j.id} className="py-2">
              <div className="flex items-center gap-2">
                <input type="checkbox" aria-label={tr('启用')} title={tr('启用')} checked={j.enabled} onChange={(e) => void act(() => api('PATCH', `/api/jobs/${j.id}`, { enabled: e.target.checked }))} />
                <button className="min-w-0 flex-1 text-left" aria-expanded={open === j.id} onClick={() => setOpen(open === j.id ? null : j.id)}>
                  <div className="truncate text-[calc(13px*var(--ui-scale,1))] font-medium">{j.title}</div>
                  <div className="truncate text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
                    {scheduleText(j.schedule)} · {jobStatusText(j)} · {nameOf(j.projectPath)}
                  </div>
                </button>
                <button className={btnCls} disabled={j.state === 'running'} onClick={() => void act(() => api('POST', `/api/jobs/${j.id}/run`))}>
                  {tr('现在做')}
                </button>
                {j.taskId && (
                  <button
                    className={btnCls}
                    onClick={() => {
                      actions.openSettings(false);
                      void actions.select(j.taskId!);
                    }}
                  >
                    {tr('打开会话')}
                  </button>
                )}
                <button className={btnCls} onClick={() => confirm(tr('删除定时任务「{title}」？它的会话会留着。', { title: j.title })) && void act(() => api('DELETE', `/api/jobs/${j.id}`))}>
                  {tr('删除')}
                </button>
              </div>
              {open === j.id && <JobDetail j={j} />}
            </li>
          ))}
        </ul>
      )}
      {err && <div className="mt-2 text-[calc(12px*var(--ui-scale,1))] text-err">{err}</div>}
    </section>
  );
}

/** 设置里的「定时与主动」：主动帮忙的开关、定时任务的列表 */
export function ProactiveTab() {
  return (
    <div className="space-y-8">
      <ProactiveSection />
      <JobsSection />
    </div>
  );
}

import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { setSplitCapable, useCoversBrowser } from '../browserScene';
import { isDesktop } from '../platform';
import { browserToolText } from '../runPhase';
import { useApp } from '../store';
import { buildTimeline, latestPlan, pendingApprovals, supervisorRetry } from '../timeline';
import type { RunDetail, TimelineItem } from '../timeline';
import type { AttachmentMeta } from '../types';
import { ApprovalCard } from './ApprovalCard';
import { Composer } from './Composer';
import { CopyButton, Markdown } from './Markdown';
import { PlanList } from './PlanList';
import { BrowserShot } from './BrowserShot';
import { AuditCard } from './AuditCard';
import { ContinueBar, RetryBanner } from './RetryBanner';
import { STATUS_TEXT, StatusDot, money } from './Sidebar';
import { isUnpriced } from './ModelPicker';

/** 单价为 0 的模型：花了多少没法估算，标「未定价」而不是显示 $0 */
export const costLabel = (usd: number, unpriced: boolean) => (unpriced ? (usd > 0 ? tr('{p}+未定价', { p: money(usd) }) : tr('未定价')) : money(usd));
import { ThinkingBlock, ThinkingIndicator } from './Thinking';
import { humanSecs } from '../runPhase';
import { Icon } from './Icon';
import { RunNavigation } from './RunNavigation';
import { TaskSidePanel } from './TaskSidePanel';
import { WorkerRunCard } from './WorkerRunCard';
import { BrowserPane, useBrowserState } from './BrowserPane';
import { BatchBoard } from './BatchBoard';
import { useMediaQuery } from '../useMediaQuery';
import { eventsText, leadText, scheduleText } from '../jobs';

import { N, tr, trx } from '../i18n';
const ChangesPanel = lazy(() => import('./ChangesPanel').then((m) => ({ default: m.ChangesPanel })));

/**
 * 一条用户消息下面的附件。图片显示缩略图（点开大图，Esc 关闭），其它文件显示卡片（点击下载）。
 * attachments 为空时这里什么都不渲染，和以前完全一样。
 */
function MessageAttachments({ attachments }: { attachments: AttachmentMeta[] }) {
  const { state } = useApp();
  const taskId = state.currentId;
  const [zoom, setZoom] = useState<{ url: string; name: string } | null>(null);
  useCoversBrowser(zoom !== null);

  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoom(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [zoom]);

  if (attachments.length === 0) return null;
  const url = (id: string) => `/api/tasks/${taskId}/attachments/${id}`;

  return (
    <>
      <div className="flex max-w-[85%] flex-wrap justify-end gap-2">
        {attachments.map((a) =>
          a.kind === 'image' ? (
            <button
              key={a.id}
              type="button"
              onClick={() => setZoom({ url: url(a.id), name: a.name })}
              title={tr('{name}（点击放大）', { name: a.name })}
              className="h-[76px] w-[76px] overflow-hidden rounded-lg border border-line"
            >
              <img src={url(a.id)} alt={a.name} className="h-full w-full object-cover" />
            </button>
          ) : (
            <a
              key={a.id}
              href={url(a.id)}
              download={a.name}
              title={tr('下载 {name}', { name: a.name })}
              className="flex max-w-[200px] items-center gap-2 rounded-lg border border-line bg-surface px-2 py-1.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover"
            >
              <Icon name="file" />
              <span className="min-w-0">
                <span className="block truncate">{a.name}</span>
                <span className="block text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{Math.max(1, Math.round(a.size / 1024))} KB</span>
              </span>
            </a>
          ),
        )}
      </div>
      {zoom && (
        <div
          className="modal-backdrop fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-8"
          onClick={() => setZoom(null)}
          role="dialog"
          aria-label={tr('图片预览')}
        >
          <img src={zoom.url} alt={zoom.name} className="max-h-full max-w-full rounded-lg" />
          <button
            type="button"
            aria-label={tr('关闭预览')}
            onClick={() => setZoom(null)}
            className="absolute right-6 top-5 rounded-lg bg-white/15 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-white hover:bg-white/25"
          >
            {tr('关闭（Esc）')}
          </button>
        </div>
      )}
    </>
  );
}

function CheckCard({ it }: { it: Extract<TimelineItem, { kind: 'check' }> }) {
  const [open, setOpen] = useState(false);
  const ok = it.exitCode === 0 && !it.timedOut;
  return (
    <div className="my-2 rounded-xl border border-line bg-surface">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[calc(13px*var(--ui-scale,1))]">
        <span className="rounded bg-card px-1.5 text-[calc(11px*var(--ui-scale,1))]">{tr('检查')}</span>
        <span className={ok ? 'text-ok' : 'text-err'}>{it.timedOut ? tr('超时') : tr('退出码 {p}', { p: it.exitCode ?? tr('未知') })}</span>
                <span className="flex-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
                  {it.durationMs >= 60_000 ? humanSecs(it.durationMs / 1000) : `${(it.durationMs / 1000).toFixed(1)}s`}
                </span>
        <span className="text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>
      <div className={`collapse ${open ? 'open' : ''}`}>
        <div className="collapse-inner">
          <pre className="md-pre max-h-[260px] overflow-auto border-t border-line px-3 py-2 font-mono text-[calc(12px*var(--code-scale,1))]">{it.output || tr('（无输出）')}</pre>
        </div>
      </div>
    </div>
  );
}

/** Windows 下路径不分大小写、斜杠方向也可能不同：比较前统一一下 */
const samePath = (a: string, b: string) => {
  const n = (p: string) => p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return n(a) === n(b);
};

/**
 * 班头想跑检查，但这个项目没配检查命令：提示用户配一条。
 * 建议命令只是按项目文件猜的，用户点了才保存，绝不自动执行（run_check 跑的命令不经审批）。
 */
export function CheckMissingCard({ it }: { it: Extract<TimelineItem, { kind: 'check_missing' }> }) {
  const { state, actions } = useApp();
  const configured = state.projects.find((p) => samePath(p.path, it.projectPath))?.checkCommand ?? null;
  const [editing, setEditing] = useState(!it.suggested);
  const [cmd, setCmd] = useState(it.suggested ?? '');
  const [saving, setSaving] = useState(false);
  const save = async (c: string) => {
    if (!c.trim()) return;
    setSaving(true);
    try {
      await actions.setProjectCheck(it.projectPath, c.trim());
    } catch {
      /* 错误已由 store 弹出提示 */
    } finally {
      setSaving(false);
    }
  };
  if (configured) {
    return (
      <div className="my-2 rounded-xl border border-ok/40 bg-ok/10 px-3 py-2 text-[calc(12px*var(--ui-scale,1))] text-ok">
        {trx('这个项目的检查命令已配置：{el}。之后班头调用 run_check 就会真的跑它。', { el: <code className="font-mono">{configured}</code> })}
      </div>
    );
  }
  const btn = 'min-h-[26px] rounded-lg border border-line-strong px-2.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover disabled:opacity-40';
  return (
    <div className="my-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-[calc(13px*var(--ui-scale,1))]" role="group" aria-label={tr('配置检查命令')}>
      <div className="font-medium text-warn">{tr('这个项目还没配检查命令')}</div>
      <div className="mt-1 text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
        {tr('班头这一轮没法自己跑测试来验收，只能看 diff 和工人实际跑过的命令。配一条检查命令（跑测试或构建），之后每次验收都会真的跑一遍。命令以你的用户权限运行、不经审批，只填你信得过的命令。')}
      </div>
      {!editing && it.suggested ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('按项目文件猜的：')}</span>
          <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[calc(12px*var(--code-scale,1))]">{it.suggested}</code>
          <button className={btn} disabled={saving} onClick={() => void save(it.suggested!)}>
            {tr('用这条')}
          </button>
          <button className={btn} onClick={() => setEditing(true)}>
            {tr('自己填')}
          </button>
        </div>
      ) : (
        <div className="mt-2 flex items-center gap-2">
          <input
            aria-label={tr('检查命令')}
            className="min-w-0 flex-1 rounded-lg border border-line bg-app px-2.5 py-1 font-mono text-[calc(12px*var(--ui-scale,1))] placeholder:text-fg-faint focus:border-brand"
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            placeholder={tr('例如 npm test')}
          />
          <button className={btn} disabled={saving || !cmd.trim()} onClick={() => void save(cmd)}>
            {tr('保存')}
          </button>
        </div>
      )}
    </div>
  );
}

const TOOL_LABEL: Record<string, string> = {
  read: N('读取'),
  grep: N('搜索'),
  find: N('查找'),
  ls: N('列目录'),
  file_info: N('看文件信息'),
  edit: N('修改'),
  write: N('写入'),
  bash: N('运行命令'),
  browser: N('浏览器'),
};

function briefArgs(args: unknown, name?: string): string {
  if (!args || typeof args !== 'object') return '';
  if (name === 'browser') return browserToolText(args);
  const a = args as Record<string, unknown>;
  const v = a.path ?? a.pattern ?? a.command ?? Object.values(a)[0];
  const s = typeof v === 'string' ? v : '';
  return s.length > 90 ? `${s.slice(0, 90)}…` : s;
}

/**
 * 班头连着调的工具收成一组：只有一条时直接一行，多条折成一行人话摘要（读取 3 · 搜索 2），点开展开逐行。
 * 左边 pl-9 和思考行对齐，整组只占一行高度，不再一步一行把时间线堆满。
 */
function ToolGroup({ tools }: { tools: Array<{ name: string; args: unknown; done: boolean; isError: boolean }> }) {
  const [open, setOpen] = useState(false);
  const running = tools.some((t) => !t.done);
  const failed = tools.some((t) => t.isError);
  const mark = failed ? '✗' : running ? '…' : '✓';
  const markCls = failed ? 'text-err' : running ? 'text-brand-ink' : 'text-ok';

  // 一条工具就这么一项，直接显示，不必折叠
  if (tools.length === 1) {
    const t = tools[0];
    const arg = briefArgs(t.args, t.name);
    return (
      <div className="my-1 flex min-h-[24px] items-center gap-1.5 pl-9 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle" title={arg || undefined}>
        <span className={`shrink-0 ${markCls}`}>{mark}</span>
        <span className="shrink-0">{tr(TOOL_LABEL[t.name] ?? t.name)}</span>
        <span className="min-w-0 truncate font-mono text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">{arg}</span>
      </div>
    );
  }

  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  const summary = [...counts.entries()].map(([n, c]) => `${tr(TOOL_LABEL[n] ?? n)} ${c}`).join(' · ');
  const lastArg = briefArgs(tools[tools.length - 1].args, tools[tools.length - 1].name);
  return (
    <div className="my-1 pl-9 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={open ? tr('收起每一步') : tr('展开每一步')}
        className="flex min-h-[24px] w-full items-center gap-1.5 rounded px-1 text-left hover:bg-hover"
      >
        <span className={`shrink-0 ${markCls}`}>{mark}</span>
        <span className="max-w-[70%] shrink truncate">{summary}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">{lastArg}</span>
        <span className="shrink-0 text-[calc(10px*var(--ui-scale,1))] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>
      <div className={`collapse ${open ? 'open' : ''}`}>
        <div className="collapse-inner">
          {tools.map((t, i) => {
            const arg = briefArgs(t.args, t.name);
            return (
              <div key={i} className="flex min-h-[24px] items-center gap-1.5 px-1" title={arg || undefined}>
                <span className={`shrink-0 ${t.isError ? 'text-err' : t.done ? 'text-ok' : 'text-brand-ink'}`}>
                  {t.isError ? '✗' : t.done ? '✓' : '…'}
                </span>
                <span className="shrink-0 text-fg">{tr(TOOL_LABEL[t.name] ?? t.name)}</span>
                <span className="min-w-0 truncate font-mono text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">{arg}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function RunBlock({ d }: { d: RunDetail }) {
  return (
    // id 让右侧「工单」列表能滚到这张卡
    <div id={`run-${d.run.id}`} className="anim-msg">
      <WorkerRunCard d={d} />
    </div>
  );
}

/**
 * 交付审查卡片：主模型收工时必须回答「该不该这么做、位置对不对」，
 * 结论摆在时间线上给用户看，而不是埋在模型的一段话里。
 */
export function ReviewCard({ it }: { it: Extract<TimelineItem, { kind: 'review' }> }) {
  const [open, setOpen] = useState(false);
  const items = it.items ?? [];
  const bad = items.filter((x) => !x.ok);
  const tone = it.verdict === 'pass' ? 'border-ok/40' : it.verdict === 'rework' ? 'border-warn/50' : 'border-line';
  const badge = it.verdict === 'pass' ? tr('审查通过') : it.verdict === 'rework' ? tr('要返工') : tr('未做审查');
  const badgeTone = it.verdict === 'pass' ? 'text-ok' : it.verdict === 'rework' ? 'text-warn' : 'text-fg-faint';
  return (
    <div className={`my-2 rounded-xl border ${tone} bg-surface`}>
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[calc(13px*var(--ui-scale,1))]">
        <span className="rounded bg-card px-1.5 text-[calc(11px*var(--ui-scale,1))]">{tr('交付审查')}</span>
        <span className={badgeTone}>{badge}</span>
        {items.length > 0 && (
          <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
            {tr('{n} 项位置/关系 ·', { n: items.length })} {bad.length === 0 ? tr('全部对上') : tr('{n} 项不对', { n: bad.length })}
          </span>
        )}
        <span className="ml-auto text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{open ? tr('收起') : tr('展开')}</span>
      </button>
      {!open && it.demand && <div className="px-3 pb-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{tr('要的是：')}{it.demand}</div>}
      {open && (
        <div className="space-y-2 border-t border-line px-3 py-2 text-[calc(12px*var(--ui-scale,1))]">
          {it.demand && (
            <div>
              <span className="text-fg-faint">{tr('要的是什么：')}</span>
              {it.demand}
            </div>
          )}
          {items.length > 0 && (
            <div className="space-y-1">
              <div className="text-fg-faint">{tr('逐项核对（位置 / 比例 / 关系）：')}</div>
              {items.map((x, i) => (
                <div key={`${x.name}-${i}`} className="flex gap-1.5">
                  <span className={x.ok ? 'text-ok' : 'text-err'}>{x.ok ? '✓' : '✗'}</span>
                  <span className="flex-1">
                    <span className="text-fg">{x.name}</span>
                    <span className="text-fg-faint"> — {x.where}</span>
                    {x.note && <span className="text-err">{trx('（差在：{note}）', { note: x.note })}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
          {it.placement && (
            <div>
              <span className="text-fg-faint">{tr('位置与关系：')}</span>
              {it.placement}
            </div>
          )}
          {it.rationale && (
            <div>
              <span className="text-fg-faint">{tr('该不该这么做：')}</span>
              {it.rationale}
            </div>
          )}
          {it.extras && (
            <div>
              <span className="text-fg-faint">{tr('多做 / 漏做：')}</span>
              {it.extras}
            </div>
          )}
          {it.rework && <div className="text-warn">{tr('返工要求：')}{it.rework}</div>}
          {it.message && <div className="text-fg-subtle">{it.message}</div>}
        </div>
      )}
    </div>
  );
}

function CompactionNote({ it }: { it: Extract<TimelineItem, { kind: 'compaction' }> }) {
  if (!it.done) return <div className="anim-fade my-2 text-[calc(12px*var(--ui-scale,1))] text-brand-ink">{tr('正在压缩上下文…')}</div>;
  if (it.ok === false) return <div className="my-2 text-[calc(12px*var(--ui-scale,1))] text-err">{tr('压缩上下文失败：')}{it.error ?? tr('未知错误')}</div>;
  if (it.reason === 'trim') {
    const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.max(0, Math.round(n))));
    const t = it.trim;
    return (
      <div
        className="anim-fade my-2 text-[calc(12px*var(--ui-scale,1))] text-fg-faint"
        title={tr('上下文超过模型窗口的 30% 时，旧的读文件、搜索结果和旧派工结果里程序附上的 diff 换成一句说明，需要时班头会重新读取。对话、思考、计划和工人汇报都原样保留。')}
      >
        {t
          ? tr('上下文瘦身：清掉 {count} 条能重新读取的旧内容（约 {saved} token；清之前约 {before} / {window}），对话、计划和工人汇报都保留', {
              count: t.count,
              saved: k(t.savedTokens),
              before: k(t.before),
              window: k(t.contextWindow),
            })
          : tr('上下文瘦身：清掉了能重新读取的旧内容，对话、计划和工人汇报都保留')}
      </div>
    );
  }
  const why = it.reason === 'manual' ? tr('手动') : it.reason === 'threshold' ? tr('接近上限自动') : tr('超出上限');
  return <div className="anim-fade my-2 text-[calc(12px*var(--ui-scale,1))] text-fg-faint">{trx('上下文已压缩（{why}）', { why })}</div>;
}

const COORD_LABEL: Record<Extract<TimelineItem, { kind: 'coord' }>['coordKind'], string> = {
  wait: N('排队改文件'),
  acquired: N('轮到了'),
  blocked: N('已拦下'),
  stale: N('要求重读'),
  overlap: N('可能冲突'),
  'busy-read': N('对方在改'),
  takeover: N('接手'),
};

/** 多任务改到同一个文件时的协调提示：一行小字，不抢主对话的视觉 */
function CoordNote({ it }: { it: Extract<TimelineItem, { kind: 'coord' }> }) {
  const tone = it.coordKind === 'blocked' || it.coordKind === 'stale' ? 'text-warn' : it.coordKind === 'overlap' ? 'text-fg-subtle' : 'text-fg-faint';
  return (
    <div className={`anim-fade my-2 flex items-start gap-1.5 text-[calc(12px*var(--ui-scale,1))] ${tone}`} title={it.text}>
      <span aria-hidden="true" className="shrink-0">
        ⇆
      </span>
      <span className="min-w-0 break-words">
        <span className="mr-1.5 opacity-80">{tr(COORD_LABEL[it.coordKind])}</span>
        {it.text}
      </span>
    </div>
  );
}

function MemoryCard({ it }: { it: Extract<TimelineItem, { kind: 'memory' }> }) {
  const { state, actions } = useApp();
  return (
    <div className="anim-pop my-2 rounded-xl border border-brand/40 bg-brand/5 px-3 py-2">
      <div className="mb-1 text-[calc(11px*var(--ui-scale,1))] text-brand-ink">{tr('想记住这条')}</div>
      <div className="md-pre text-[calc(13px*var(--ui-scale,1))]">{it.text}</div>
      {it.accepted === null ? (
        <div className="mt-2 flex gap-2">
          <button className="rounded-lg bg-fg px-3 py-1 text-[calc(12px*var(--ui-scale,1))] font-medium text-app" onClick={() => void actions.resolveMemory(state.currentId, it.id, true)}>
            {tr('记住')}
          </button>
          <button className="rounded-lg border border-line-strong px-3 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={() => void actions.resolveMemory(state.currentId, it.id, false)}>
            {tr('不用了')}
          </button>
        </div>
      ) : (
        <div className={`mt-1 text-[calc(12px*var(--ui-scale,1))] ${it.accepted ? 'text-ok' : 'text-fg-faint'}`}>{it.accepted ? tr('已写入项目记忆') : tr('已忽略')}</div>
      )}
    </div>
  );
}

/** 班头提议的定时任务：用户点「建好」才真的建 */
function JobProposalCard({ it }: { it: Extract<TimelineItem, { kind: 'job' }> }) {
  const { state, actions } = useApp();
  const j = it.job;
  return (
    <div className="anim-pop my-2 rounded-xl border border-brand/40 bg-brand/5 px-3 py-2">
      <div className="mb-1 text-[calc(11px*var(--ui-scale,1))] text-brand-ink">{tr('想建一个定时任务')}</div>
      <div className="text-[calc(13px*var(--ui-scale,1))] font-medium">{j.title}</div>
      <div className="mt-0.5 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
        {scheduleText(j.schedule)} · {leadText(j.leadMinutes)}
      </div>
      <div className="md-pre mt-1 text-[calc(13px*var(--ui-scale,1))]">{j.instructions}</div>
      {j.events.length > 0 && <div className="mt-1 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">{eventsText(j.events)}</div>}
      {it.accepted === null ? (
        <div className="mt-2 flex gap-2">
          <button className="rounded-lg bg-fg px-3 py-1 text-[calc(12px*var(--ui-scale,1))] font-medium text-app" onClick={() => void actions.resolveJobProposal(state.currentId, it.id, true)}>
            {tr('建好')}
          </button>
          <button className="rounded-lg border border-line-strong px-3 py-1 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover" onClick={() => void actions.resolveJobProposal(state.currentId, it.id, false)}>
            {tr('不用了')}
          </button>
        </div>
      ) : (
        <div className={`mt-1 text-[calc(12px*var(--ui-scale,1))] ${it.accepted ? 'text-ok' : 'text-fg-faint'}`}>{it.accepted ? tr('已建好，在「设置 → 定时与主动」里能改') : tr('已忽略')}</div>
      )}
    </div>
  );
}

export function TaskView() {
  const { state, actions } = useApp();
  const task = state.tasks.find((t) => t.id === state.currentId);
  const events = state.events[state.currentId];
  const { items, runs } = useMemo(() => buildTimeline(events ?? []), [events]);
  // 清单与主模型重试都直接从事件流里取，不引入额外状态，刷新/重连后仍然一致
  const plan = useMemo(() => latestPlan(events ?? []), [events]);
  const retry = useMemo(() => supervisorRetry(events ?? []), [events]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [showChanges, setShowChanges] = useState(false);
  const [showPanel, setShowPanel] = useState(true);
  // ≥1280px 时把清单、工单、花费、工作区收进右侧信息栏；窄屏仍是单列
  const wide = useMediaQuery('(min-width: 1280px)');
  // 浏览器面板：和对话左右并排（参考 Antigravity）；任务页太窄放不下两栏时盖在对话上
  const desktopEnv = isDesktop();
  const paneOpen = desktopEnv && state.browserPanes[state.currentId] === true;
  // 用回调 ref：任务还没加载完时这一层不渲染，元素出现后才开始量
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const rootW = useWidth(root);
  const canSplit = rootW >= SPLIT_MIN_WIDTH;
  const split = paneOpen && canSplit;
  const [ratio, setRatio] = useState(readSplitRatio);
  const [dragging, setDragging] = useState(false);
  const chatW = chatWidthFor(rootW, ratio);
  // 浏览器面板打开时信息栏让位，清单回到输入框上方
  const panel = wide && showPanel && !paneOpen;
  const approvals = pendingApprovals(items);
  const working = Object.values(runs).some((d) => d.run.status === 'running');

  useEffect(() => {
    if (rootW > 0) setSplitCapable(canSplit);
  }, [rootW, canSplit]);

  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    setShowChanges(false);
  }, [state.currentId]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  if (!task) return <div className="flex flex-1 items-center justify-center text-fg-subtle">{tr('加载中…')}</div>;
  const active = task.status === 'running' || task.status === 'queued' || task.status === 'waiting';
  const supUnpriced = isUnpriced(state.models, task.models.supervisor);
  const wrkUnpriced = isUnpriced(state.models, task.models.worker);
  const anyUnpriced = supUnpriced || wrkUnpriced;

  return (
    <RunNavigation key={task.id}>
    <div ref={setRoot} className="relative flex min-w-0 flex-1">
    <div
      className="flex min-w-0 flex-col"
      style={split ? { width: chatW, flex: 'none' } : { flex: '1 1 0%' }}
      inert={paneOpen && !split}
    >
      <header className="flex h-[54px] shrink-0 items-center gap-2 border-b border-line px-3 sm:px-5">
        <StatusDot status={task.status} />
        <div className="min-w-0 flex-1" title={task.projectPath}>
          <h1 className="truncate text-[calc(14px*var(--ui-scale,1))] font-semibold leading-5">{task.title}</h1>
          <div className="mt-0.5 flex items-center gap-1.5 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
            <span className="shrink-0">{tr(STATUS_TEXT[task.status])}</span>
            <Icon name={task.isolation === 'worktree' ? 'branch' : 'folder'} size={12} />
            <span className="truncate">{task.isolation === 'worktree' ? (task.branch ?? tr('独立 worktree')) : task.projectPath.split(/[\\/]/).filter(Boolean).pop() || tr('原目录')}</span>
          </div>
        </div>
        {!panel && !split && (
          <div
            className="hidden shrink-0 flex-col items-end whitespace-nowrap text-[calc(12px*var(--ui-scale,1))] tabular-nums text-fg-subtle min-[650px]:flex"
            title={anyUnpriced ? tr('有模型未定价，合计只包含已定价的模型') : tr('按模型返回的用量和模型目录单价估算')}
          >
            <span>{money(task.cost.supervisor + task.cost.worker)}{anyUnpriced ? '+' : ''}</span>
            <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">
              {trx('主 {p} · 工', { p: costLabel(task.cost.supervisor, supUnpriced) })} {costLabel(task.cost.worker, wrkUnpriced)}
            </span>
          </div>
        )}
        {!panel && !split && <button
          type="button"
          onClick={() => void actions.openInExplorer(task.workDir)}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-subtle hover:bg-hover hover:text-fg"
          title={tr('打开目录')} aria-label={tr('打开目录')}
        >
          <Icon name="folder" />
        </button>}
        {desktopEnv && (
          <BrowserToggle
            taskId={task.id}
            open={paneOpen}
            attention={state.browserAttention[task.id] === true}
            onToggle={() => actions.setBrowserPane(task.id, !paneOpen)}
          />
        )}
        <button
          type="button" onClick={() => setShowChanges(true)}
          className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover hover:text-fg"
        >
          <Icon name="branch" size={15} />{tr('改动')}
        </button>
        {task.isolation === 'worktree' && !task.mergedAt && (
          <button
            type="button" disabled={active}
            onClick={() => {
              if (confirm(tr('把任务分支合并到原项目的当前分支？\n要求原项目目录没有未提交改动；冲突会自动回滚。'))) void actions.merge();
            }}
            className="min-h-8 shrink-0 rounded-lg border border-line px-2.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover disabled:opacity-40"
          >
            {tr('合并')}
          </button>
        )}
        {task.mergedAt && <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-ok">{tr('已合并')}</span>}
        {task.status === 'queued' && (
          <button type="button" onClick={() => void actions.abort()}
            className="min-h-8 shrink-0 rounded-lg px-2.5 text-[calc(12px*var(--ui-scale,1))] text-err hover:bg-err/10"
          >
            {tr('中止')}
          </button>
        )}
        {wide && !paneOpen && <button type="button" aria-expanded={panel} title={panel ? tr('收起任务详情') : tr('展开任务详情')}
          className="grid size-8 place-items-center rounded-lg text-fg-subtle hover:bg-hover hover:text-fg"
          onClick={() => setShowPanel((v) => !v)}>
          <Icon name="panel" className="rotate-180" />
        </button>}
      </header>

      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="relative min-h-0 flex-1">
            <div
              ref={scroller}
              onScroll={(e) => {
                const el = e.currentTarget;
                const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                stick.current = near;
                setAtBottom(near);
              }}
              className="h-full overflow-y-auto px-3 py-4 sm:px-6"
            >
              <div className="mx-auto max-w-[920px]">
                {items.map((it) => {
                  switch (it.kind) {
                    case 'user':
                      return (
                        <div key={it.seq} className="anim-msg my-3 flex flex-col items-end gap-1.5">
                          <div className="md-pre max-w-[85%] rounded-2xl rounded-br-md bg-bubble px-4 py-2.5 leading-relaxed">{it.text}</div>
                          {it.attachments && it.attachments.length > 0 && <MessageAttachments attachments={it.attachments} />}
                        </div>
                      );
                    case 'sup':
                      return (
                        <div key={it.seq} className="anim-msg group my-3.5 flex gap-3">
                          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand-ink" title={tr('班头')}><Icon name="terminal" size={16} /></span>
                          <div className="min-w-0 flex-1">
                            <Markdown text={it.text} streaming={!it.done} />
                            {!it.done && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-fg-subtle align-middle" />}
                            {it.done && it.text.trim() && (
                              <div className="mt-0.5 h-4 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                                <CopyButton text={it.text} />
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    case 'thinking':
                      return <div key={it.seq} className="pl-9"><ThinkingBlock text={it.text} done={it.done} durationMs={it.durationMs} /></div>;
                    case 'tools':
                      return <ToolGroup key={it.seq} tools={it.tools} />;
                    case 'run':
                      return runs[it.runId] ? <RunBlock key={it.runId} d={runs[it.runId]} /> : null;
                    case 'batch':
                      return (
                        <BatchBoard
                          key={it.batchId}
                          batchId={it.batchId}
                          title={it.title}
                          runIds={it.runIds}
                          runs={runs}
                          done={it.done}
                          taskActive={active}
                        />
                      );
                    case 'approval':
                      return (
                        <ApprovalCard
                          key={it.seq}
                          approval={it.approval}
                          runTitle={runs[it.approval.runId]?.run.title}
                          decision={it.decision}
                          feedback={it.feedback}
                          onResolve={(decision, feedback) => void actions.resolveApproval(task.id, it.approval.id, decision, feedback)}
                        />
                      );
                    case 'compaction':
                      return <CompactionNote key={it.seq} it={it} />;
                    case 'coord':
                      return <CoordNote key={it.seq} it={it} />;
                    case 'review':
                      return <ReviewCard key={it.seq} it={it} />;
                    case 'memory':
                      return <MemoryCard key={it.seq} it={it} />;
                    case 'job':
                      return <JobProposalCard key={it.seq} it={it} />;
                    case 'merged':
                      return <div key={it.seq} className="my-2 rounded-xl border border-ok/40 bg-ok/10 px-3 py-2 text-[calc(13px*var(--ui-scale,1))] text-ok">{trx('已合并到 {into}（{p}）', { into: it.into, p: it.commit.slice(0, 7) })}</div>;
                    case 'check':
                      return <CheckCard key={it.seq} it={it} />;
                    case 'check_missing':
                      return <CheckMissingCard key={it.seq} it={it} />;
                    case 'audit':
                      return (
                        <div key={it.seq} className="pl-9">
                          <AuditCard
                            url={it.url}
                            {...(it.title ? { title: it.title } : {})}
                            ok={it.ok}
                            issues={it.issues}
                            {...(it.counts ? { counts: it.counts } : {})}
                            {...(it.consoleErrors ? { consoleErrors: it.consoleErrors } : {})}
                          />
                        </div>
                      );
                    case 'browser_shot':
                      return (
                        <BrowserShot
                          key={it.seq}
                          taskId={task.id}
                          url={it.url}
                          title={it.title}
                          attachment={it.attachment}
                          {...(it.text ? { text: it.text } : {})}
                        />
                      );
                    case 'error':
                      return (
                        <div key={it.seq} className="anim-pop my-3 rounded-xl border border-err/40 bg-err/10 px-3 py-2 text-[calc(13px*var(--ui-scale,1))] text-err">
                          {it.message}
                        </div>
                      );
                    case 'failover': {
                      const short = (s: string) => (s.length > 26 ? `${s.slice(0, 26)}…` : s);
                      return (
                        <div
                          key={it.seq}
                          className="anim-pop my-2 flex items-start gap-2 rounded-xl border border-warn/30 bg-warn/[0.07] px-3 py-2"
                        >
                          <span className="mt-[1px] text-[calc(13px*var(--ui-scale,1))] text-warn" aria-hidden>
                            ⇄
                          </span>
                          <div className="min-w-0 text-[calc(12.5px*var(--ui-scale,1))]">
                            <div className="text-fg">
                              {it.ok ? tr('已自动换模型接力完成') : tr('这个模型调不通，正在换另一个模型顶上')}
                              <span className="ml-1.5 font-mono text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">
                                {short(it.from)} → {short(it.to)}
                              </span>
                            </div>
                            {it.reason && (
                              <div className="mt-0.5 truncate text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint" title={it.reason}>
                                {it.reason}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    }
                    case 'diagnosis':
                      return (
                        <div key={it.seq} className="anim-pop my-3 overflow-hidden rounded-2xl border border-err/35 bg-err/[0.06]">
                          <div className="flex items-start gap-2.5 px-3.5 py-3">
                            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-err/15 text-[calc(12px*var(--ui-scale,1))] font-semibold text-err">
                              !
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="text-[calc(13.5px*var(--ui-scale,1))] font-medium text-fg">{it.title}</div>
                              {it.detail && (
                                <div className="mt-1 break-words font-mono text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-fg-faint">{it.detail}</div>
                              )}
                            </div>
                          </div>
                          {(it.actions.length > 0 || it.advice.length > 0) && (
                            <div className="space-y-2.5 border-t border-line bg-surface px-3.5 py-2.5 text-[calc(12.5px*var(--code-scale,1))]">
                              {it.actions.length > 0 && (
                                <div>
                                  <div className="mb-1 text-[calc(10.5px*var(--ui-scale,1))] font-medium tracking-wider text-fg-faint">{tr('已经自动做的')}</div>
                                  <ul className="space-y-1 text-fg-subtle">
                                    {it.actions.map((a, i) => (
                                      <li key={i} className="flex gap-1.5">
                                        <span className="text-fg-faint">·</span>
                                        <span className="min-w-0">{a}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                              {it.advice.length > 0 && (
                                <div>
                                  <div className="mb-1 text-[calc(10.5px*var(--ui-scale,1))] font-medium tracking-wider text-fg-faint">{tr('你可以这样做')}</div>
                                  <ul className="space-y-1 text-fg-subtle">
                                    {it.advice.map((a, i) => (
                                      <li key={i} className="flex gap-1.5">
                                        <span className="text-brand-ink">→</span>
                                        <span className="min-w-0">{a}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                  }
                })}
                {task.status === 'queued' && <div className="my-3 text-[calc(12px*var(--ui-scale,1))] text-warn">{tr('已达到并发上限，排队等待中…')}</div>}
                {task.status === 'running' && !working && !items.some((i) => i.kind === 'sup' && !i.done) && <div className="my-2 pl-9"><ThinkingIndicator label={tr('班头正在思考')} /></div>}
              </div>
            </div>
            {!atBottom && (
              <button
                onClick={() => {
                  stick.current = true;
                  setAtBottom(true);
                  const el = scroller.current;
                  if (el) el.scrollTop = el.scrollHeight;
                }}
                className="anim-fade absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-line-strong bg-card px-3 py-1 text-[calc(12px*var(--ui-scale,1))] shadow-lg hover:bg-hover"
              >
                {tr('↓ 回到最新')}
              </button>
            )}
          </div>

          <div className="shrink-0 px-3 pb-3 sm:px-6">
            <div className="mx-auto max-w-[920px]">
              {retry && <RetryBanner retry={retry} onContinue={() => void actions.resume()} />}
              {!retry && (task.status === 'error' || task.status === 'aborted') && (
                <ContinueBar
                  reason={task.status}
                  where={task.progress?.orderTitle ?? null}
                  onContinue={() => void actions.resume()}
                />
              )}
              {/* 清单只在一边渲染：宽屏在右侧信息栏里，否则在输入框上方 */}
              {approvals.length > 0 && (
                <button type="button" className="mb-2 flex min-h-9 w-full items-center gap-2 rounded-lg border border-warn/30 bg-warn/5 px-3 text-[calc(12px*var(--ui-scale,1))] text-warn hover:bg-warn/10"
                  onClick={() => {
                    stick.current = false;
                    const target = document.getElementById(`approval-${approvals[0].approval.id}`);
                    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                    target?.focus({ preventScroll: true });
                  }}>
                  <Icon name="alert" size={15} />
                  <span className="truncate">{tr('{n} 项待确认 ·', { n: approvals.length })} {runs[approvals[0].approval.runId]?.run.title ?? approvals[0].approval.summary}</span>
                  <span className="ml-auto shrink-0">{tr('查看请求')}</span><Icon name="arrowRight" size={14} />
                </button>
              )}
              {!panel && plan && plan.length > 0 && <PlanList items={plan} taskActive={active} />}
              <Composer key={task.id} mode="task" />
            </div>
          </div>
        </div>
        {panel && <TaskSidePanel task={task} plan={plan} runs={runs} active={active} onOpenChanges={() => setShowChanges(true)} />}
      </div>
    </div>
    {split && (
      <PaneSplitter
        root={root}
        onDragging={setDragging}
        onRatio={setRatio}
        onReset={() => setRatio(saveSplitRatio(DEFAULT_SPLIT_RATIO))}
      />
    )}
    {paneOpen && (
      <BrowserPane
        taskId={task.id}
        mode={split ? 'split' : 'overlay'}
        dragging={dragging}
        {...(split ? { width: Math.max(0, rootW - chatW - SPLITTER_WIDTH) } : {})}
        onClose={() => actions.setBrowserPane(task.id, false)}
      />
    )}
    </div>
      {showChanges && (
        <Suspense fallback={null}>
          <ChangesPanel taskId={task.id} onClose={() => setShowChanges(false)} />
        </Suspense>
      )}
    </RunNavigation>
  );
}

// ------------------------------------------------------------------ 对话 / 浏览器分栏

/** 两栏的最小宽度：对话不窄于 360，浏览器不窄于 420，再加分隔条 */
const CHAT_MIN_WIDTH = 360;
const BROWSER_MIN_WIDTH = 420;
const SPLITTER_WIDTH = 6;
export const SPLIT_MIN_WIDTH = CHAT_MIN_WIDTH + BROWSER_MIN_WIDTH + SPLITTER_WIDTH;
/** 默认对话占四成，浏览器占六成（和 Antigravity 的比例接近） */
const DEFAULT_SPLIT_RATIO = 0.4;
const SPLIT_KEY = 'maban.browserSplit';

function readSplitRatio(): number {
  try {
    const v = Number(localStorage.getItem(SPLIT_KEY));
    return Number.isFinite(v) && v >= 0.15 && v <= 0.85 ? v : DEFAULT_SPLIT_RATIO;
  } catch {
    return DEFAULT_SPLIT_RATIO;
  }
}

function saveSplitRatio(v: number): number {
  const r = Math.min(0.85, Math.max(0.15, v));
  try {
    localStorage.setItem(SPLIT_KEY, String(Math.round(r * 1000) / 1000));
  } catch {
    /* 存不了就只在这次会话里生效 */
  }
  return r;
}

/** 对话栏宽度：按比例算，再夹到两边的最小宽度之间 */
export function chatWidthFor(total: number, ratio: number): number {
  const max = Math.max(CHAT_MIN_WIDTH, total - BROWSER_MIN_WIDTH - SPLITTER_WIDTH);
  return Math.round(Math.min(max, Math.max(CHAT_MIN_WIDTH, total * ratio)));
}

/** 元素的实时宽度（jsdom 里没有 ResizeObserver，就只量一次） */
function useWidth(el: HTMLElement | null): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return w;
}

/**
 * 对话和浏览器之间的分隔条：拖动调宽度（记住比例），双击恢复默认。
 * 拖动期间浏览器面板换成静态画面，原生网页不会把鼠标事件吃掉。
 */
function PaneSplitter({
  root,
  onDragging,
  onRatio,
  onReset,
}: {
  root: HTMLElement | null;
  onDragging: (v: boolean) => void;
  onRatio: (v: number) => void;
  onReset: () => void;
}) {
  const start = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!root || e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 拿不到指针捕获也没关系：下面在 window 上收事件 */
    }
    onDragging(true);
    const rect = root.getBoundingClientRect();
    let last = readSplitRatio();
    let frame = 0;
    const move = (ev: PointerEvent) => {
      const x = Math.min(rect.width - BROWSER_MIN_WIDTH - SPLITTER_WIDTH, Math.max(CHAT_MIN_WIDTH, ev.clientX - rect.left));
      last = x / rect.width;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        onRatio(last);
      });
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (frame) cancelAnimationFrame(frame);
      onRatio(saveSplitRatio(last));
      onDragging(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };
  const nudge = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    onRatio(saveSplitRatio(readSplitRatio() + (e.key === 'ArrowLeft' ? -0.03 : 0.03)));
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={tr('拖动调整对话和浏览器的宽度，双击恢复默认')}
      tabIndex={0}
      onPointerDown={start}
      onDoubleClick={onReset}
      onKeyDown={nudge}
      className="group relative z-10 w-[6px] shrink-0 cursor-col-resize touch-none bg-sidebar"
      title={tr('拖动调整宽度，双击恢复默认')}
    >
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-line transition-colors group-hover:bg-brand/70 group-focus-visible:bg-brand" />
    </div>
  );
}

/** 任务标题栏上的「浏览器」开关：有加载 / 模型在操作时转圈，面板收着时模型打开了网页就亮个点 */
function BrowserToggle({ taskId, open, attention, onToggle }: { taskId: string; open: boolean; attention: boolean; onToggle: () => void }) {
  const bs = useBrowserState(taskId);
  const busy = bs.loading || bs.agent !== null;
  return (
    <button
      type="button"
      data-browser-toggle=""
      aria-pressed={open}
      aria-controls="browser-pane"
      onClick={onToggle}
      title={open ? tr('收起浏览器（Ctrl+2）') : tr('打开浏览器（Ctrl+2）')}
      className={`relative flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover ${open ? 'bg-brand/10 text-brand-ink' : 'text-fg-subtle hover:text-fg'}`}
    >
      <Icon name="browser" size={15} />
      <span className="hidden min-[900px]:inline">{tr('浏览器')}</span>
      {busy ? (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand" aria-label={tr('浏览器正在加载或被操作')} />
      ) : attention && !open ? (
        <span className="h-1.5 w-1.5 rounded-full bg-warn" aria-label={tr('模型打开了网页')} />
      ) : null}
    </button>
  );
}

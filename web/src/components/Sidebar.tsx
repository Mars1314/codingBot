import { useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import { desktop } from '../platform';
import { supervisorRetry } from '../timeline';
import type { TaskRecord, TaskStatus } from '../types';
import { Icon } from './Icon';
import { Popover } from './Popover';

import { N, tr } from '../i18n';
import { restartToUpdate, useUpdateState } from '../update';
export const STATUS_TEXT: Record<TaskStatus, string> = { queued: N('排队中'), running: N('运行中'), waiting: N('等待确认'), idle: N('已完成'), done: N('已完成'), error: N('出错'), aborted: N('已中止') };
const DOT: Record<TaskStatus, string> = { queued: 'bg-warn', running: 'bg-brand animate-pulse', waiting: 'bg-warn animate-pulse', idle: 'bg-ok', done: 'bg-ok', error: 'bg-err', aborted: 'bg-fg-faint' };

/** 小额保留 4 位小数，避免 $0.0131 被显示成 $0.01 */
export const money = (n: number) => (n === 0 ? '$0' : n < 0.1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return tr('刚刚');
  if (s < 3600) return tr('{Math}分钟', { Math: Math.floor(s / 60) });
  if (s < 86400) return tr('{Math}小时', { Math: Math.floor(s / 3600) });
  return tr('{Math}天', { Math: Math.floor(s / 86400) });
}

export function StatusDot({ status }: { status: TaskStatus }) {
  return <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${DOT[status]}`} title={tr(STATUS_TEXT[status])} />;
}

function projectName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function Row({ t, onOpen }: { t: TaskRecord; onOpen: (id: string) => void }) {
  const { state, actions } = useApp();
  const active = state.currentId === t.id;
  const events = state.events[t.id];
  const reconnecting = useMemo(
    () => t.status === 'running' && events && supervisorRetry(events)?.phase === 'wait',
    [events, t.status],
  );
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(t.title);
  const trigger = useRef<HTMLButtonElement>(null);

  const commit = () => {
    const v = draft.trim();
    setRenaming(false);
    if (v && v !== t.title) void actions.updateTask(t.id, { title: v });
  };

  const item = 'flex w-full items-center gap-2 px-3 py-2 text-left text-[calc(12px*var(--ui-scale,1))] hover:bg-hover';
  const needsAttention = reconnecting || t.status === 'waiting' || t.status === 'queued' || t.status === 'error';
  const live = t.status === 'running' ? t.workerRuns.filter((r) => r.status === 'running' && !r.waitingFor).length : 0;

  return (
    <div
      className={`group relative my-0.5 flex items-center rounded-lg pl-2 transition-colors ${active ? 'bg-brand/10' : 'hover:bg-hover'}`}
      onContextMenu={(e) => {
        if (renaming) return;
        e.preventDefault();
        setMenu(true);
      }}
    >
      {renaming ? (
        <input
          autoFocus
          aria-label={tr('任务名称')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') setRenaming(false);
          }}
          className="my-1 min-w-0 flex-1 rounded border border-brand bg-app p-1 text-[calc(13px*var(--ui-scale,1))]"
        />
      ) : (
        <button
          type="button"
          onClick={() => onOpen(t.id)}
          aria-current={active ? 'page' : undefined}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-2 pl-1 text-left"
        >
          {t.status === 'done' || t.status === 'idle' ? (
            <Icon name="check" size={13} className="text-fg-faint" />
          ) : (
            <span className="grid w-[13px] shrink-0 place-items-center"><StatusDot status={t.status} /></span>
          )}
          <span className={`min-w-0 flex-1 truncate text-[calc(13px*var(--ui-scale,1))] ${active ? 'text-brand-ink' : t.unread ? 'font-medium text-fg' : 'text-fg-subtle'}`} title={t.title}>
            {t.title}
          </span>
          {t.unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" title={tr('有未读更新')} />}
          {needsAttention ? (
            <span className={`shrink-0 text-[calc(11px*var(--ui-scale,1))] ${t.status === 'error' ? 'text-err' : 'text-warn'}`}>
              {reconnecting ? tr('重连中') : tr(STATUS_TEXT[t.status])}
            </span>
          ) : live > 0 ? (
            <span className="inline-flex items-center gap-1 text-[calc(11px*var(--ui-scale,1))] tabular-nums text-brand-ink" title={tr('{live} 名工人执行中', { live })}>
              <Icon name="crew" size={13} />{live}
            </span>
          ) : (
            <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{t.status === 'running' ? tr('运行中') : ago(t.updatedAt)}</span>
          )}
        </button>
      )}
      <button
        ref={trigger}
        type="button"
        onClick={() => setMenu((v) => !v)}
        title={tr('任务操作')}
        aria-label={tr('{title}的操作', { title: t.title })}
        aria-expanded={menu}
        className={`mx-0.5 grid size-7 shrink-0 place-items-center rounded-md text-fg-faint hover:bg-hover hover:text-fg ${menu ? '' : 'pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}
      >
        <Icon name="more" />
      </button>
      {menu && <Popover
        open
        anchorRef={trigger}
        onClose={() => {
          setMenu(false);
          trigger.current?.focus({ preventScroll: true });
        }}
        maxWidth={186}
        gap={3}
        className="rounded-xl border border-line-strong bg-card py-1 shadow-xl"
      >
        <div className="overflow-y-auto" onClick={() => setMenu(false)}>
          <button
            autoFocus
            className={item}
            onClick={() => {
              setDraft(t.title);
              setRenaming(true);
            }}
          >
            <Icon name="edit" size={14} />{tr('重命名')}
          </button>
          <button className={item} onClick={() => void actions.updateTask(t.id, { pinned: !t.pinned })}>
            <Icon name="pin" size={14} />{t.pinned ? tr('取消置顶') : tr('置顶')}
          </button>
          <button className={item} onClick={() => void actions.updateTask(t.id, { archived: !t.archived })}>
            <Icon name="archive" size={14} />{t.archived ? tr('取消归档') : tr('归档')}
          </button>
          <button className={item} onClick={() => void actions.openInExplorer(t.projectPath)}>
            <Icon name="folder" size={14} />{tr('在资源管理器中打开')}
          </button>
          <button
            className={`${item} border-t border-line text-err`}
            onClick={() => {
              const wt = t.isolation === 'worktree' && confirm(tr('同时删除这个任务的 worktree 目录吗？（分支会保留）'));
              if (confirm(tr('确定删除这个任务的记录吗？'))) void actions.removeTask(t.id, wt);
            }}
          >
            <Icon name="trash" size={14} />{tr('删除')}
          </button>
        </div>
      </Popover>}
    </div>
  );
}

function Group({ path, tasks, onOpen }: { path: string; tasks: TaskRecord[]; onOpen: (id: string) => void }) {
  const { state } = useApp();
  const [more, setMore] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  // 有进行中的任务或当前任务时，不能被默认展示上限藏掉。
  const shown = more ? tasks : tasks.filter((t, i) => i < 5 || t.id === state.currentId || isActive(t));
  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover"
        title={path}
      >
        <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={13} className="text-fg-faint" />
        <Icon name="folder" size={15} />
        <span className="min-w-0 flex-1 truncate text-left font-medium">{projectName(path) || tr('无项目')}</span>
        <span className="text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{tasks.length}</span>
      </button>
      {!collapsed && (
        <>
          {shown.map((t) => <Row key={t.id} t={t} onOpen={onOpen} />)}
          {(more || tasks.length > shown.length) && (
            <button
              className="inline-flex min-h-7 items-center px-8 py-1 text-[calc(11px*var(--ui-scale,1))] text-fg-faint hover:text-fg"
              onClick={() => setMore((v) => !v)}
            >
              {more ? tr('收起') : tr('显示更多（{p}）', { p: tasks.length - shown.length })}
            </button>
          )}
        </>
      )}
    </div>
  );
}

const isActive = (t: TaskRecord) => t.status === 'running' || t.status === 'queued' || t.status === 'waiting';
const FILTERS = [
  { key: 'all', title: N('全部'), test: () => true },
  { key: 'active', title: N('进行中'), test: isActive },
  { key: 'waiting', title: N('待确认'), test: (t: TaskRecord) => t.status === 'waiting' },
] as const;

export function Sidebar({ onNavigate }: { onNavigate: () => void }) {
  const { state, actions } = useApp();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('all');
  const update = useUpdateState();
  const [showArchived, setShowArchived] = useState(false);
  const open = (id: string) => {
    void actions.select(id);
    onNavigate();
  };

  const archivedCount = useMemo(() => state.tasks.filter((t) => t.archived).length, [state.tasks]);
  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    return state.tasks.filter(
      (t) => (showArchived ? t.archived : !t.archived) &&
        (!s || t.title.toLowerCase().includes(s) || t.projectPath?.toLowerCase().includes(s)),
    );
  }, [state.tasks, q, showArchived]);

  const { pinned, groups } = useMemo(() => {
    const visible = FILTERS.find((f) => f.key === filter)!;
    const pinned: TaskRecord[] = [];
    const map = new Map<string, TaskRecord[]>();
    for (const t of matches) {
      if (!visible.test(t)) continue;
      if (t.pinned) pinned.push(t);
      else {
        const key = t.projectPath || '';
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push(t);
      }
    }
    const groups = [...map].map(([path, tasks]) => ({
      path,
      tasks,
      recent: tasks.reduce((ts, t) => Math.max(ts, t.updatedAt), 0),
    }));
    return { pinned, groups: groups.sort((a, b) => b.recent - a.recent) };
  }, [filter, matches]);
  const hasTasks = showArchived || state.tasks.length > archivedCount;
  const empty = !hasTasks ? tr('还没有任务') : q ? tr('没有匹配的任务')
    : filter === 'waiting' ? tr('没有待确认的任务') : filter === 'active' ? tr('没有进行中的任务') : tr('没有已归档任务');

  return (
    <aside aria-label={tr('项目任务')} className="flex h-full w-(--sidebar-width) max-w-[90vw] flex-col border-r border-line bg-sidebar">
      <div className="px-3.5 pt-4">
        <button
          type="button"
          onClick={() => open('new')}
          className="flex min-h-[38px] w-full items-center gap-2 rounded-lg border border-brand/20 bg-brand/10 px-3 text-[calc(13px*var(--ui-scale,1))] font-medium text-brand-ink transition-colors hover:bg-brand/15"
        >
          <Icon name="plus" size={17} />
          {tr('新建任务')}
          {desktop() && (
            <kbd className="ml-auto text-[calc(11px*var(--ui-scale,1))] font-normal text-brand-ink/80" aria-hidden>
              {desktop()?.platform === 'darwin' ? '⌘ N' : 'Ctrl N'}
            </kbd>
          )}
        </button>
        <label className="mt-3 flex min-h-[34px] items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-fg-faint focus-within:border-brand/60">
          <Icon name="search" size={15} />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tr('搜索任务')}
            aria-label={tr('搜索任务或项目')}
            className="min-w-0 flex-1 bg-transparent text-[calc(12px*var(--ui-scale,1))] text-fg placeholder:text-fg-faint"
          />
        </label>
        {hasTasks && (
          <div role="group" aria-label={tr('筛选任务')} className="mt-4 flex flex-wrap items-center justify-between gap-1">
            {FILTERS.map((f) => {
              const count = matches.filter(f.test).length;
              return (
                <button
                  type="button"
                  key={f.key}
                  onClick={() => setFilter(f.key)}
                  aria-pressed={filter === f.key}
                  className={`inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover ${filter === f.key ? 'bg-surface text-fg' : 'text-fg-faint'}`}
                >
                  {tr(f.title)}
                  <span className={`text-[calc(11px*var(--ui-scale,1))] tabular-nums ${f.key === 'waiting' && count ? 'text-warn' : ''}`}>{count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        {!pinned.length && !groups.length && (
          <div className="flex flex-col items-center gap-2 px-2 py-8 text-center text-[calc(12px*var(--ui-scale,1))] text-fg-faint">
            <Icon name="folder" size={25} className="mb-1 opacity-70" />
            <span className="text-fg-subtle">{empty}</span>
            {!hasTasks && <span>{tr('新任务会按项目分组显示')}</span>}
          </div>
        )}
        {pinned.length > 0 && (
          <div className="mb-3">
            <div className="flex items-center gap-2 px-2 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-faint"><Icon name="pin" size={14} />{tr('置顶')}</div>
            {pinned.map((t) => <Row key={t.id} t={t} onOpen={open} />)}
          </div>
        )}
        {groups.map(({ path, tasks }) => (
          <Group key={`${path}:${filter}:${!!q}`} path={path} tasks={tasks} onOpen={open} />
        ))}
      </div>
      {(archivedCount > 0 || showArchived) && (
        <button
          type="button"
          onClick={() => {
            setFilter('all');
            setShowArchived((v) => !v);
          }}
          className="mx-3 mb-2 flex min-h-8 items-center gap-2 rounded-md px-2 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover"
        >
          <Icon name="archive" size={15} />
          {showArchived ? tr('返回活跃任务') : tr('查看已归档（{archivedCount}）', { archivedCount })}
        </button>
      )}
      {update?.status === 'ready' && (
        <button
          type="button"
          onClick={() => void restartToUpdate(actions.toast)}
          title={tr('新版本 {version} 已下载好：现在重启就能用上，不重启的话下次退出时自动安装', { version: update.latest ?? '' })}
          className="mx-3 mb-2 flex min-h-9 items-center gap-2 rounded-md border border-brand/40 bg-brand/10 px-2.5 text-left text-[calc(12px*var(--ui-scale,1))] text-brand-ink hover:bg-brand/15"
        >
          <Icon name="refresh" size={14} />
          <span className="min-w-0 flex-1 truncate">{tr('重启并更新到 {version}', { version: update.latest ?? '' })}</span>
        </button>
      )}
      <div className="flex items-center justify-between border-t border-line px-3 py-3 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle">
        <button onClick={() => actions.openSettings(true)} className="flex min-h-8 items-center gap-2 rounded-md px-2 text-[calc(13px*var(--ui-scale,1))] hover:bg-hover" title={tr('设置')}>
          <Icon name="settings" />{tr('设置')}
        </button>
        <span className="mr-2 flex items-center gap-2" title={state.online ? tr('实时连接正常') : tr('实时连接断开，正在重连')}>
          <span className={`h-[7px] w-[7px] rounded-full ${state.online ? 'bg-brand' : 'bg-err'}`} />
          {state.online ? tr('已连接') : tr('重连中')}
        </span>
      </div>
    </aside>
  );
}

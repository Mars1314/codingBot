import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import { supervisorRetry } from '../timeline';
import type { TaskRecord, TaskStatus } from '../types';

export const STATUS_TEXT: Record<TaskStatus, string> = { queued: '排队中', running: '运行中', waiting: '等待确认', idle: '已完成', done: '已完成', error: '出错', aborted: '已中止' };
const DOT: Record<TaskStatus, string> = { queued: 'bg-warn', running: 'bg-brand animate-pulse', waiting: 'bg-warn animate-pulse', idle: 'bg-ok', done: 'bg-ok', error: 'bg-err', aborted: 'bg-fg-faint' };

/** 小额保留 4 位小数，避免 $0.0131 被显示成 $0.01 */
export const money = (n: number) => (n === 0 ? '$0' : n < 0.1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)}分钟`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时`;
  return `${Math.floor(s / 86400)}天`;
}

export function StatusDot({ status }: { status: TaskStatus }) {
  return <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${DOT[status]}`} title={STATUS_TEXT[status]} />;
}

function projectName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function Row({ t, active, onOpen }: { t: TaskRecord; active: boolean; onOpen: () => void }) {
  const { state, actions } = useApp();
  // 重试等待中的任务在状态点旁加「重连中」；状态值本身不变。
  // 注意：只有已经加载过事件的任务才知道是否在重试，没打开过的任务这里不显示。
  const reconnecting = useMemo(() => {
    const ev = state.events[t.id];
    if (!ev || t.status !== 'running') return false;
    const r = supervisorRetry(ev);
    return r?.phase === 'wait';
  }, [state.events, t.id, t.status]);
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(t.title);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);

  const commit = () => {
    const v = draft.trim();
    setRenaming(false);
    if (v && v !== t.title) void actions.updateTask(t.id, { title: v });
    else setDraft(t.title);
  };

  const item = 'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] hover:bg-hover';

  return (
    <div
      ref={box}
      className={`group relative mb-0.5 rounded-xl transition-colors duration-150 ${
        active ? 'bg-surface' : 'hover:bg-hover'
      }`}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      {active && (
        <span className="absolute left-0 top-1/2 h-3.5 w-[2px] -translate-y-1/2 rounded-full bg-brand" aria-hidden />
      )}
      <div className="flex items-center gap-1">
        <button onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left">
          <StatusDot status={t.status} />
          {reconnecting && (
            <span className="shrink-0 rounded bg-warn/15 px-1 text-[10px] text-warn" title="正在重连模型服务">
              重连中
            </span>
          )}
          {renaming ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') {
                  setDraft(t.title);
                  setRenaming(false);
                }
              }}
              className="min-w-0 flex-1 rounded border border-brand bg-app px-1 text-[13px]"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate text-[13px]" title={t.title}>
              {t.title}
            </span>
          )}
          {t.unread && !renaming && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" title="有未读更新" />}
          {!renaming && <span className="shrink-0 text-[11px] text-fg-faint">{ago(t.updatedAt)}</span>}
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            setMenu((v) => !v);
          }}
          title="任务操作"
          className="mr-1 hidden min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded text-fg-subtle hover:bg-hover group-hover:flex"
        >
          ⋯
        </button>
      </div>
      {menu && (
        <div className="absolute right-1 top-8 z-30 w-[180px] overflow-hidden rounded-lg border border-line-strong bg-card py-1 shadow-xl">
          <button
            className={item}
            onClick={() => {
              setMenu(false);
              setDraft(t.title);
              setRenaming(true);
            }}
          >
            重命名
          </button>
          <button
            className={item}
            onClick={() => {
              setMenu(false);
              void actions.updateTask(t.id, { pinned: !t.pinned });
            }}
          >
            {t.pinned ? '取消置顶' : '置顶'}
          </button>
          <button
            className={item}
            onClick={() => {
              setMenu(false);
              void actions.updateTask(t.id, { archived: !t.archived });
            }}
          >
            {t.archived ? '取消归档' : '归档'}
          </button>
          <button
            className={item}
            onClick={() => {
              setMenu(false);
              void actions.openInExplorer(t.projectPath);
            }}
          >
            在资源管理器中打开
          </button>
          <button
            className={`${item} text-err`}
            onClick={() => {
              setMenu(false);
              const wt = t.isolation === 'worktree' && confirm('同时删除这个任务的 worktree 目录吗？（分支会保留）');
              if (confirm('确定删除这个任务的记录吗？')) void actions.removeTask(t.id, wt);
            }}
          >
            删除
          </button>
        </div>
      )}
    </div>
  );
}

function Group({ title, tasks, defaultShow }: { title: string; tasks: TaskRecord[]; defaultShow: number }) {
  const { state, actions } = useApp();
  const [more, setMore] = useState(false);
  const shown = more ? tasks : tasks.slice(0, defaultShow);
  if (tasks.length === 0) return null;
  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center gap-1.5 px-3 pb-1 pt-2">
        <svg width="11" height="11" viewBox="0 0 16 16" className="shrink-0 text-fg-faint" aria-hidden>
          <path
            d="M1.75 4.5h4l1.2 1.5h6.3a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z"
            fill="currentColor"
            opacity=".6"
          />
        </svg>
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium tracking-wide text-fg-subtle" title={title}>
          {title}
        </span>
        <span className="shrink-0 rounded-full bg-surface px-1.5 py-[1px] text-[10px] tabular-nums text-fg-faint">
          {tasks.length}
        </span>
      </div>
      {shown.map((t) => (
        <Row key={t.id} t={t} active={state.currentId === t.id} onOpen={() => void actions.select(t.id)} />
      ))}
      {tasks.length > defaultShow && (
        <button
          className="inline-flex min-h-[24px] items-center px-2.5 py-1 text-[11px] text-fg-subtle hover:text-fg"
          onClick={() => setMore((v) => !v)}
        >
          {more ? '收起' : `显示更多（${tasks.length - defaultShow}）`}
        </button>
      )}
    </div>
  );
}

export function Sidebar() {
  const { state, actions } = useApp();
  const [q, setQ] = useState('');
  const [showArchived, setShowArchived] = useState(false);

  const archivedCount = useMemo(() => state.tasks.filter((t) => t.archived).length, [state.tasks]);
  const visible = useMemo(() => {
    const s = q.trim().toLowerCase();
    return state.tasks.filter(
      (t) =>
        (showArchived ? t.archived : !t.archived) &&
        (!s || t.title.toLowerCase().includes(s) || projectName(t.projectPath || '').toLowerCase().includes(s)),
    );
  }, [state.tasks, q, showArchived]);

  const pinned = visible.filter((t) => t.pinned);
  const rest = visible.filter((t) => !t.pinned);
  const groups = useMemo(() => {
    const map = new Map<string, TaskRecord[]>();
    for (const t of rest) {
      const key = t.projectPath || '';
      map.set(key, [...(map.get(key) ?? []), t]);
    }
    return [...map.entries()].sort((a, b) => Math.max(...b[1].map((t) => t.updatedAt)) - Math.max(...a[1].map((t) => t.updatedAt)));
  }, [rest]);

  return (
    <aside className="flex h-full w-[268px] shrink-0 flex-col bg-sidebar">
      <div className="px-3 pb-2 pt-3">
        <div className="mb-2 flex items-center gap-2 px-1.5 text-[15px] font-semibold">
          <img src="/icon.png" alt="" className="h-6 w-6 shrink-0 rounded-[6px]" />
          码班
        </div>
        <button onClick={() => void actions.select('new')} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] hover:bg-hover ${state.currentId === 'new' ? 'bg-surface' : ''}`}>
          <span>＋</span>
          <span>新建任务</span>
        </button>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索任务"
          className="mt-2 w-full rounded-lg border border-line bg-app px-2.5 py-1.5 text-[12px] placeholder:text-fg-faint focus:border-brand"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {visible.length === 0 && <div className="px-2 py-3 text-[12px] text-fg-faint">{q ? '没有匹配的任务' : '还没有任务'}</div>}
        {pinned.length > 0 && (
          <div className="mb-2">
            <div className="px-2 py-1 text-[11px] text-fg-faint">置顶</div>
            {pinned.map((t) => (
              <Row key={t.id} t={t} active={state.currentId === t.id} onOpen={() => void actions.select(t.id)} />
            ))}
          </div>
        )}
        {groups.map(([path, tasks]) => (
          <Group key={path || '(none)'} title={path ? projectName(path) : '无项目'} tasks={tasks} defaultShow={5} />
        ))}
      </div>
      <div className="flex items-center justify-between border-t border-line px-4 py-3 text-[12px] text-fg-subtle">
        <span className="flex items-center gap-1.5" title={state.online ? '实时连接正常' : '实时连接断开，正在重连'}>
          <span className={`h-1.5 w-1.5 rounded-full ${state.online ? 'bg-ok' : 'bg-err'}`} />
          {state.online ? '已连接' : '重连中'}
        </span>
        <button onClick={() => actions.openSettings(true)} className="rounded-md px-2 py-1 hover:bg-hover" title="设置">
          ⚙ 设置
        </button>
      </div>
      {(archivedCount > 0 || showArchived) && (
        <div className="border-t border-line/60 px-4 py-1.5 text-[11px] text-fg-faint">
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="hover:text-fg"
          >
            {showArchived ? '← 返回活跃任务' : `查看已归档（${archivedCount}）`}
          </button>
        </div>
      )}
    </aside>
  );
}

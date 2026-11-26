import { useApp } from '../store';
import type { TaskRecord, TaskStatus } from '../types';

export const STATUS_TEXT: Record<TaskStatus, string> = { queued: '排队中', running: '运行中', idle: '已完成', done: '已完成', error: '出错', aborted: '已中止' };
const DOT: Record<TaskStatus, string> = { queued: 'bg-warn', running: 'bg-brand animate-pulse', idle: 'bg-ok', done: 'bg-ok', error: 'bg-err', aborted: 'bg-fg-faint' };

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

function Row({ t, active, onClick }: { t: TaskRecord; active: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover ${active ? 'bg-surface' : ''}`}>
      <StatusDot status={t.status} />
      <span className="min-w-0 flex-1 truncate text-[13px]">{t.title}</span>
      <span className="shrink-0 text-[11px] text-fg-faint">{ago(t.updatedAt)}</span>
    </button>
  );
}

export function Sidebar() {
  const { state, actions } = useApp();
  return (
    <aside className="flex h-full w-[260px] shrink-0 flex-col bg-sidebar">
      <div className="px-3 pb-2 pt-4">
        <div className="mb-3 flex items-center gap-2 px-1.5 text-[15px] font-semibold">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-fg text-[13px] text-app">C</span>
          codingBot
        </div>
        <button onClick={() => void actions.select('new')} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] hover:bg-hover ${state.currentId === 'new' ? 'bg-surface' : ''}`}>
          <span>＋</span>
          <span>新建任务</span>
        </button>
      </div>
      <div className="px-4 pb-1 pt-3 text-[11px] text-fg-faint">任务列表</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2">
        {state.tasks.length === 0 && <div className="px-2 py-3 text-[12px] text-fg-faint">还没有任务</div>}
        {state.tasks.map((t) => (
          <Row key={t.id} t={t} active={state.currentId === t.id} onClick={() => void actions.select(t.id)} />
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
    </aside>
  );
}

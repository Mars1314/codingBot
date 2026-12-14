import { useEffect, useState } from 'react';
import { useApp } from '../store';
import { desktop } from '../platform';

/**
 * 顶部标签栏：对话 / 内置浏览器（等），右边留出窗口的最小化、最大化、关闭按钮。
 *
 * 为什么要放在顶部：浏览器要「嵌在程序里」，就必须有一块稳定的内容区。
 * 放在顶部后，侧边栏一直可见，当前会话始终清楚是哪一个；浏览器标签下是地址栏 + 网页 + 步骤条，
 * 和用户看得见的浏览器习惯一致。
 */

const TABS: Array<{ id: string; label: string; icon: string }> = [
  { id: 'chat', label: '对话', icon: 'M4 4h16v11H8l-4 4V4z' },
  { id: 'browser', label: '浏览器', icon: 'M3 5h18v14H3zM3 9h18M6.5 7h.01M9 7h.01' },
];

function Icon({ path }: { path: string }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={path} />
    </svg>
  );
}

/** 当前会话的浏览器有没有正在加载：标签上点个小圆点做提示 */
function useBrowserBusy(taskId: string): boolean {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const d = desktop();
    if (!d || taskId === 'new') {
      setBusy(false);
      return;
    }
    let alive = true;
    const off = d.onBrowserState((s) => {
      if (alive && s.taskId === taskId) setBusy(s.loading);
    });
    const read = d.browserState ? d.browserState(taskId) : d.browserSnapshot(taskId);
    void read.then((r) => {
      if (alive) setBusy(r.ok && r.loading === true);
    }).catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, [taskId]);
  return busy;
}

export function TopTabs() {
  const { state, actions } = useApp();
  const busy = useBrowserBusy(state.currentId);
  const hasTask = state.currentId !== 'new';
  return (
    <header className="drag flex h-11 shrink-0 items-center border-b border-line bg-app pr-[150px]">
      <div className="deadzone w-[240px] shrink-0" />
      <nav className="no-drag flex items-center gap-0.5" aria-label="视图标签">
        {TABS.map((t) => {
          const on = state.tab === t.id;
          const off = t.id === 'browser' && !hasTask;
          return (
            <button
              key={t.id}
              type="button"
              disabled={off}
              title={off ? '先新建或打开一个会话，浏览器按会话隔离' : undefined}
              onClick={() => actions.setTab(t.id)}
              className={`relative flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] transition-colors ${
                on ? 'bg-surface text-fg' : off ? 'text-fg-faint' : 'text-fg-subtle hover:bg-hover hover:text-fg'
              } disabled:cursor-not-allowed`}
            >
              <Icon path={t.icon} />
              <span>{t.label}</span>
              {t.id === 'browser' && hasTask && (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${busy ? 'animate-pulse bg-brand' : 'bg-fg-faint/70'}`}
                  aria-label={busy ? '正在加载' : '已停止'}
                />
              )}
              {on && <span className="absolute inset-x-2 -bottom-[5px] h-[2px] rounded bg-brand" aria-hidden />}
            </button>
          );
        })}
      </nav>
      <div className="flex-1" />
    </header>
  );
}

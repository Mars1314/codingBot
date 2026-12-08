import { useEffect, useRef } from 'react';
import { BrowserTab } from './components/BrowserTab';
import { Home } from './components/Home';
import { QuitConfirmDialog } from './components/QuitConfirmDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { TaskView } from './components/TaskView';
import { TopTabs } from './components/TopTabs';
import { desktop } from './platform';
import { useApp } from './store';

/**
 * 布局：顶部标签栏（对话 / 浏览器 …）→ 下方 侧边栏 + 主内容。
 *
 * 内置浏览器是真网页，由主进程贴在「浏览器」标签页的内容区上。
 * 这里负责把「当前任务 + 当前标签」告诉主进程：不在浏览器标签时它会自动把网页摘下来（状态保留），
 * 切回来再贴回去，所以刷新页面、切会话都不会错位。
 */
export function App() {
  const { state } = useApp();
  const lastTask = useRef<string | null>(null);

  useEffect(() => {
    const d = desktop();
    if (!d) return;
    void d.browserScene({ taskId: state.currentId === 'new' ? null : state.currentId, tab: state.tab }).catch(() => undefined);
  }, [state.currentId, state.tab]);

  // 模型在这个界面里打开了网页：主进程请求直接切到该会话的浏览器标签
  useEffect(() => {
    const d = desktop();
    if (!d) return;
    const off = d.onBrowserFocusTask((taskId) => {
      lastTask.current = taskId;
      window.dispatchEvent(new CustomEvent('codingbot:browser-focus', { detail: taskId }));
    });
    return off;
  }, []);

  const main = state.tab === 'browser' ? <BrowserTab /> : state.currentId === 'new' ? <Home /> : <TaskView />;
  return (
    <div className="flex h-full flex-col bg-app text-fg">
      <TopTabs />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main
          className={`m-2 ml-0 flex min-w-0 flex-1 ${
            state.tab === 'browser' ? '' : 'rounded-xl border border-line'
          } bg-app`}
        >
          {main}
        </main>
      </div>
      {state.settingsOpen && <SettingsDialog />}
      <QuitConfirmDialog />
      {state.toast && <div className="fixed bottom-6 left-1/2 z-50 max-w-[560px] -translate-x-1/2 rounded-lg border border-line-strong bg-card px-4 py-2 text-[13px] shadow-xl">{state.toast}</div>}
    </div>
  );
}

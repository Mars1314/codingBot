import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { updateBrowserScene, useCoversBrowser } from './browserScene';
import { Home } from './components/Home';
import { DraftProvider } from './components/Composer';
import { QuitConfirmDialog } from './components/QuitConfirmDialog';
import { Sidebar } from './components/Sidebar';
import { TopTabs } from './components/TopTabs';
import { desktop } from './platform';
import { useApp } from './store';
import { useMediaQuery } from './useMediaQuery';

import { isLang, setLang, tr, useLang } from './i18n';
import { DEFAULT_APPEARANCE, applyAppearance, getAppliedAppearance, stepUiScalePx } from './appearance';
import type { AppearanceSettings } from './appearance';
import { api } from './api';
// 首页先加载输入区与任务列表。首次打开任务时再加载时间线和 Markdown 高亮。
const TaskView = lazy(() => import('./components/TaskView').then((m) => ({ default: m.TaskView })));
const SettingsDialog = lazy(() => import('./components/SettingsDialog').then((m) => ({ default: m.SettingsDialog })));

/** 底部提示条：挂着期间浏览器面板换成静态画面，提示条不会被网页盖住 */
function Toast({ text }: { text: string }) {
  useCoversBrowser();
  return (
    <div role="status" className="fixed bottom-6 left-1/2 z-50 w-max max-w-[min(560px,90vw)] break-words -translate-x-1/2 rounded-lg border border-line-strong bg-card px-4 py-2 text-[calc(13px*var(--ui-scale,1))] shadow-xl">
      {text}
    </div>
  );
}

/**
 * 布局：顶栏 → 下方 侧边栏 + 主内容。任务页里对话在左、浏览器面板在右（可收起），参考 Antigravity。
 *
 * 内置浏览器是真网页，由主进程贴在浏览器面板的内容区上。这里只负责把「当前任务」告诉主进程；
 * 面板自己报告显示与否和位置，切会话、收起面板时网页设成不可见（状态保留），模型照样能在后台操作。
 */
export function App() {
  const { state, actions } = useApp();
  // 语言一变整棵树重新渲染：子组件都是在这里新建的元素，没有 memo 挡着
  const lang = useLang();
  const settingsLang = state.settings?.language;
  useEffect(() => {
    if (isLang(settingsLang)) setLang(settingsLang);
  }, [settingsLang]);
  useEffect(() => {
    void desktop()?.setLanguage?.(lang)?.catch(() => undefined);
  }, [lang]);
  // 外观（主题、字体、字号）：设置里的 appearance 一变就应用到根元素；
  // 桌面版只把偏好值（system/light/dark）报给主进程，实际深浅由主进程的 nativeTheme 统一决定
  const appearance = state.settings?.appearance;
  useEffect(() => {
    const a: Partial<AppearanceSettings> = appearance ?? {};
    applyAppearance(a);
    void desktop()?.setTheme?.(a.theme ?? 'system')?.catch(() => undefined);
  }, [appearance?.theme, appearance?.fontUi, appearance?.fontMono, appearance?.fontUiSize, appearance?.fontMonoSize]);
  // 「跟随系统」时监听系统深浅变化，实时切换（applyAppearance 会按偏好重新解析）
  useEffect(() => {
    if ((appearance?.theme ?? 'system') !== 'system') return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyAppearance(appearance);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [appearance?.theme, appearance?.fontUi, appearance?.fontMono, appearance?.fontUiSize, appearance?.fontMonoSize]);
  const [quitOpen, setQuitOpen] = useState(false);
  const narrow = useMediaQuery('(max-width: 799px)');
  const [showSidebar, setShowSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const expanded = narrow ? drawer : showSidebar;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const settingsRef = useRef(state.settings);
  settingsRef.current = state.settings;

  // Ctrl + = / Ctrl + - 调整界面缩放，Ctrl + 0 回到 100%（焦点在输入框/文本框里时不拦截，留给输入用）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key;
      const plus = key === '=' || key === '+';
      const minus = key === '-' || key === '_';
      const reset = key === '0';
      if (!plus && !minus && !reset) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      const settings = settingsRef.current;
      if (!settings) return;
      e.preventDefault();
      // 用最近应用的外观做基准（设置面板里刚预览的字体等也包含在内），避免拿旧设置覆盖
      const cur: AppearanceSettings = getAppliedAppearance();
      const nextSize = reset ? DEFAULT_APPEARANCE.fontUiSize : stepUiScalePx(cur.fontUiSize, plus ? 1 : -1);
      if (nextSize === cur.fontUiSize) return;
      const next = { ...cur, fontUiSize: nextSize };
      applyAppearance(next);
      void api('PUT', '/api/settings', { ...settings, appearance: next })
        .then(() => actionsRef.current.reload())
        .catch(() => applyAppearance(cur));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    updateBrowserScene({ taskId: state.currentId === 'new' ? null : state.currentId, ...(state.currentId === 'new' ? { visible: false } : {}) });
  }, [state.currentId]);

  // 模型在某个会话里打开了网页：展开那个会话的浏览器面板，但不切换会话、不打断用户
  useEffect(() => {
    const off = desktop()?.onBrowserAgentOpened?.((taskId) => actionsRef.current.browserOpened(taskId));
    return off;
  }, []);

  useEffect(() => {
    setDrawer(false);
  }, [state.currentId, state.settingsOpen, narrow]);

  useEffect(() => {
    if (!drawer) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[data-popover]')) setDrawer(false);
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [drawer]);

  return (
    <div className="flex h-full flex-col bg-app text-fg">
      <TopTabs
        expanded={expanded}
        onToggle={() => narrow ? setDrawer((open) => !open) : setShowSidebar((open) => !open)}
      />
      <div className="relative flex min-h-0 flex-1">
        {narrow && drawer && (
          <button
            type="button"
            aria-label={tr('关闭任务侧栏')}
            className="absolute inset-0 z-20 bg-black/50"
            onClick={() => setDrawer(false)}
          />
        )}
        <div
          id="task-sidebar"
          hidden={!expanded}
          className={narrow ? 'absolute inset-y-0 left-0 z-30 shadow-xl' : 'shrink-0'}
        >
          <Sidebar onNavigate={() => setDrawer(false)} />
        </div>
        <main className="flex min-w-0 flex-1" inert={narrow && drawer}>
          <DraftProvider>
            <Suspense fallback={<div className="flex flex-1 items-center justify-center text-fg-subtle">{tr('加载中…')}</div>}>
              {state.currentId === 'new' ? <Home /> : <TaskView />}
            </Suspense>
          </DraftProvider>
        </main>
      </div>
      {state.settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDialog />
        </Suspense>
      )}
      <QuitConfirmDialog onOpenChange={setQuitOpen} />
      {(quitOpen || state.settingsOpen) && <CoverBrowser />}
      {narrow && drawer && <CoverBrowser />}
      {state.toast && <Toast text={state.toast} />}
    </div>
  );
}

/** 只用来登记「有东西盖在浏览器面板上」 */
function CoverBrowser() {
  useCoversBrowser();
  return null;
}

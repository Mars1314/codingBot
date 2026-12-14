import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import { desktop, isDesktop } from '../platform';
import { BrowserSteps } from './BrowserSteps';
import type { ActionKind, StepItem } from './BrowserSteps';

/** 当前会话浏览器的工具栏状态（来自主进程推送） */
interface BarState {
  taskId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

const EMPTY: BarState = { taskId: '', url: '', title: '', loading: false, canGoBack: false, canGoForward: false };

/**
 * 「浏览器」标签页：地址栏 + 网页内容 + 底部操作步骤。
 *
 * 网页本身是主进程的 WebContentsView，这里只留一块同尺寸的占位，
 * 把内容区坐标报给主进程，由它把视图贴在这个位置——所以网页是真的「嵌在程序里」，
 * 不是另开窗口，也不是截图。
 */
export function BrowserTab() {
  const { state } = useApp();
  const taskId = state.currentId;
  const events = state.events[taskId];
  const actions = useMemo(() => {
    const out: StepItem[] = [];
    for (const ev of events ?? []) {
      if (ev.event.t === 'browser_action') {
        out.push({
          seq: ev.seq,
          kind: ev.event.kind as ActionKind,
          detail: ev.event.detail,
          url: ev.event.url,
          ...(ev.event.title ? { title: ev.event.title } : {}),
        });
      }
    }
    return out;
  }, [events]);
  const [bar, setBar] = useState<BarState>(EMPTY);
  const [input, setInput] = useState('');
  const [editing, setEditing] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [steps, setSteps] = useState(true);
  const stage = useRef<HTMLDivElement>(null);
  const desktopEnv = isDesktop();
  const latest = actions[actions.length - 1];

  // 工具栏状态：主进程推送（加载中 / 标题 / 前进后退），首次进来主动取一次轻量状态（不截屏）
  useEffect(() => {
    setBar(EMPTY);
    setInput('');
    setEditing(false);
    setHint(null);
    const d = desktop();
    if (!d || taskId === 'new') return;
    let alive = true;
    const off = d.onBrowserState((s) => {
      if (!alive || s.taskId !== taskId) return;
      setBar((b) => ({ ...b, ...s }));
    });
    const read = d.browserState ? d.browserState(taskId) : d.browserSnapshot(taskId);
    void read
      .then((r) => {
        if (!alive) return;
        if (r.ok) {
          setBar((b) => ({
            ...b,
            url: r.url ?? b.url,
            title: r.title ?? b.title,
            loading: r.loading === true,
            canGoBack: 'canGoBack' in r && r.canGoBack === true,
            canGoForward: 'canGoForward' in r && r.canGoForward === true,
          }));
          setHint(null);
        } else if (r.error) {
          setHint(r.error);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, [taskId]);

  // 地址栏：用户没在打字时跟着页面地址走，不覆盖正在输入的内容
  useEffect(() => {
    if (!editing && bar.url) setInput(bar.url);
  }, [bar.url, editing]);

  const pushScene = () => {
    const d = desktop();
    if (!d || taskId === 'new') return;
    const el = stage.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    void d.browserScene({
      taskId,
      tab: 'browser',
      bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    }).catch(() => undefined);
  };

  // 挂着期间跟随尺寸变化（窗口缩放、步骤条折叠、分栏拖拽）
  useEffect(() => {
    pushScene();
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => pushScene());
    ro.observe(el);
    window.addEventListener('resize', pushScene);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', pushScene);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, steps]);

  const open = async (raw: string) => {
    const d = desktop();
    if (!d) return;
    const text = raw.trim();
    if (!text) return;
    setEditing(false);
    setHint(null);
    const r = await d.browserNavigate(taskId, text);
    if (!r.ok) {
      setHint(r.error ?? '打不开');
      setEditing(true);
      requestAnimationFrame(pushScene);
      return;
    }
    setBar((b) => ({ ...b, url: r.url ?? b.url, title: r.title ?? b.title }));
  };

  const ctl = async (action: 'back' | 'forward' | 'reload' | 'stop') => {
    await desktop()?.browserControl(taskId, action).catch(() => undefined);
  };

  if (taskId === 'new') {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-line bg-app text-[13px] text-fg-subtle">
        <div className="text-fg">先新建或打开一个会话</div>
        <div className="text-[12px] text-fg-faint">每个会话有自己的浏览器和登录态，互不共用。</div>
      </div>
    );
  }

  const addr = bar.url;
  return (
    <div className="flex min-w-0 flex-1 flex-col rounded-xl border border-line bg-app">
      {/* 工具栏：后退/前进/刷新 + 地址栏 + 本会话标记 */}
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-2.5">
        <button type="button" onClick={() => void ctl('back')} disabled={!bar.canGoBack} title="后退" className="tb-btn">
          ‹
        </button>
        <button type="button" onClick={() => void ctl('forward')} disabled={!bar.canGoForward} title="前进" className="tb-btn">
          ›
        </button>
        <button
          type="button"
          onClick={() => void ctl(bar.loading ? 'stop' : 'reload')}
          disabled={!addr}
          title={bar.loading ? '停止加载' : '刷新'}
          className="tb-btn"
        >
          {bar.loading ? '×' : '↻'}
        </button>
        <form
          className="flex min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            void open(input);
          }}
        >
          <div className="relative flex min-w-0 flex-1 items-center">
            <span className="pointer-events-none absolute left-2.5 text-[11px] text-fg-faint">{bar.loading ? '⟳' : '🔒'}</span>
            <input
              aria-label="地址"
              value={input}
              onChange={(e) => {
                setEditing(true);
                setInput(e.target.value);
              }}
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              placeholder="输入网址，回车打开（http/https）"
              spellCheck={false}
              className="h-7 w-full rounded-full border border-line bg-surface pl-7 pr-3 font-mono text-[12px] text-fg placeholder:text-fg-faint focus:border-line-strong"
            />
          </div>
        </form>
        <button type="button" onClick={() => setSteps((v) => !v)} className={`tb-btn w-auto px-2 text-[11px] ${steps ? 'text-brand' : ''}`} title="显示/收起操作步骤">
          步骤
        </button>
        <span className="ml-1 shrink-0 rounded border border-line px-1.5 py-0.5 text-[10.5px] text-fg-faint" title="每个会话独立分区，Cookie 与登录态互不共享">
          仅本会话
        </span>
      </div>

      {/* 网页内容区：主进程的 WebContentsView 会贴在这块占位上 */}
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-b-xl">
        <div ref={stage} className="absolute inset-0 bg-[#171717]" />
        {(!desktopEnv || (!bar.url && latest === undefined)) && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-8 text-center text-[13px] leading-relaxed text-fg-subtle">
            {!desktopEnv ? (
              '网页版没有内置浏览器；桌面版里打开网页会直接显示在这里。'
            ) : (
              <div className="max-w-[420px] space-y-1.5">
                <div className="text-fg">这个会话还没打开过网页</div>
                <div className="text-[12px] text-fg-faint">
                  在上面的地址栏输入网址回车，或者直接对班头说「打开 http://… 看看」——它会打开在这里，你也能看到每一步。
                </div>
              </div>
            )}
          </div>
        )}
        {hint && (
          <div className="absolute inset-x-0 top-0 m-2 rounded-lg border border-err/40 bg-err/10 px-3 py-1.5 text-[12px] text-err">
            {hint}
          </div>
        )}
      </div>

      {steps && <BrowserSteps actions={actions} />}
    </div>
  );
}

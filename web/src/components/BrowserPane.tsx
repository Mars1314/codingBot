import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { updateBrowserScene, useBrowserCovered } from '../browserScene';
import { EMPTY_BROWSER_STATE, desktop, isDesktop, readBrowserState } from '../platform';
import type { BrowserTabInfo, BrowserTaskState } from '../platform';
import { useApp } from '../store';
import { BrowserSteps } from './BrowserSteps';
import type { StepItem } from './BrowserSteps';
import { Icon } from './Icon';

import { tr, trx } from '../i18n';
/** 订阅某个会话的浏览器状态（主进程推送 + 进来时主动取一次） */
export function useBrowserState(taskId: string): BrowserTaskState {
  const [bs, setBs] = useState<BrowserTaskState>(() => EMPTY_BROWSER_STATE(taskId));
  useEffect(() => {
    setBs(EMPTY_BROWSER_STATE(taskId));
    const d = desktop();
    if (!d || taskId === 'new') return;
    let alive = true;
    const off = d.onBrowserState((raw) => {
      const s = readBrowserState(raw);
      if (alive && s && s.taskId === taskId) setBs(s);
    });
    void d
      .browserState?.(taskId)
      .then((raw) => {
        const s = readBrowserState(raw);
        if (alive && s && s.taskId === taskId) setBs(s);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, [taskId]);
  return bs;
}

const OWNER_TONE: Record<BrowserTabInfo['owner'], string> = {
  supervisor: 'bg-brand/15 text-brand-ink',
  worker: 'bg-warn/15 text-warn',
  user: 'bg-hover text-fg-subtle',
};

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return url;
  }
}

function TabButton({ t, active, onSelect, onClose }: { t: BrowserTabInfo; active: boolean; onSelect: () => void; onClose: () => void }) {
  const label = t.title || (t.url ? hostOf(t.url) : tr('新标签页'));
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      title={`${t.ownerLabel || tr('你')} · ${t.title || t.url || tr('新标签页')}`}
      className={`group relative flex h-[30px] min-w-[120px] max-w-[220px] flex-1 cursor-pointer items-center gap-1.5 rounded-t-lg pl-2.5 pr-1 text-[calc(12px*var(--ui-scale,1))] transition-colors ${
        active ? 'bg-card text-fg' : 'text-fg-subtle hover:bg-hover hover:text-fg'
      }`}
    >
      {t.loading || t.busy ? <span className="spinner shrink-0 text-brand-ink" aria-label={tr('正在加载')} /> : <Icon name="globe" size={13} className="text-fg-faint" />}
      <span className={`shrink-0 rounded px-1 text-[calc(10px*var(--ui-scale,1))] leading-4 ${OWNER_TONE[t.owner]}`}>{t.owner === 'user' ? tr('你') : t.owner === 'worker' ? tr('工人') : tr('班头')}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <button
        type="button"
        aria-label={tr('关闭标签页 {label}', { label })}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className={`grid size-6 shrink-0 place-items-center rounded-md text-fg-faint hover:bg-hover hover:text-fg ${active ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}

/**
 * 浏览器面板：Chrome 样式的标签栏 + 工具栏 + 网页 + 底部操作记录。
 *
 * 网页本身是主进程的原生视图，这里只留一块同尺寸的占位，把坐标报给主进程，由它把网页贴在这个位置。
 * 原生视图永远盖在界面上面，所以弹窗、浮层打开或者拖动分隔条时，先换成一张静态画面，再把原生视图藏起来。
 */
export function BrowserPane({
  taskId,
  mode,
  dragging = false,
  width,
  onClose,
}: {
  taskId: string;
  /** split：和对话左右并排；overlay：窗口太窄，盖在对话上 */
  mode: 'split' | 'overlay';
  /** 正在拖分隔条：原生视图收起来，鼠标事件才不会被网页吃掉 */
  dragging?: boolean;
  /** split 模式下面板宽度（像素） */
  width?: number;
  onClose: () => void;
}) {
  const { state, actions } = useApp();
  const bs = useBrowserState(taskId);
  const covered = useBrowserCovered();
  const stage = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState('');
  const [editing, setEditing] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [frozen, setFrozen] = useState<string | null>(null);
  const [nativeHidden, setNativeHidden] = useState(false);
  const desktopEnv = isDesktop();

  const events = state.events[taskId];
  const steps = useMemo(() => {
    const out: StepItem[] = [];
    for (const ev of events ?? []) {
      const e = ev.event;
      if (e.t !== 'browser_action') continue;
      out.push({
        seq: ev.seq,
        ts: ev.ts,
        kind: e.kind,
        detail: e.detail,
        url: e.url,
        ...(e.title ? { title: e.title } : {}),
        ...(e.actor ? { actor: e.actor } : {}),
        ...(e.sender ? { sender: e.sender } : {}),
        ...(typeof e.ok === 'boolean' ? { ok: e.ok } : {}),
        ...(e.intent ? { intent: e.intent } : {}),
      });
    }
    return out.slice(-80);
  }, [events]);

  // 地址栏：用户没在打字时跟着当前标签页走
  useEffect(() => {
    if (!editing) setInput(bs.url);
  }, [bs.url, bs.activeTabId, editing]);
  useEffect(() => {
    setEditing(false);
    setHint(null);
  }, [taskId]);

  // 需要藏起原生视图时，先取一张当前画面垫底（最多等 120ms），再藏，看起来不闪
  const wantFrozen = covered || dragging;
  useEffect(() => {
    if (!wantFrozen) {
      setNativeHidden(false);
      return;
    }
    let alive = true;
    const hide = () => {
      if (alive) setNativeHidden(true);
    };
    const timer = setTimeout(hide, 120);
    const d = desktop();
    if (d && bs.open && !bs.error) {
      void d
        .browserSnapshot(taskId, { format: 'jpeg' })
        .then((r) => {
          if (!alive) return;
          if (r.ok && r.png) setFrozen(`data:${r.mime ?? 'image/jpeg'};base64,${r.png}`);
          clearTimeout(timer);
          hide();
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // 只在开始 / 结束遮挡时取画面
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantFrozen, taskId]);
  // 原生视图回来以后，垫底的画面留一会儿再撤，避免露出空白
  useEffect(() => {
    if (nativeHidden || !frozen) return;
    const t = setTimeout(() => setFrozen(null), 400);
    return () => clearTimeout(t);
  }, [nativeHidden, frozen]);

  const visible = desktopEnv && !nativeHidden && !bs.error;

  // 把内容区坐标报给主进程：尺寸变化、窗口缩放、每次重新渲染（位置可能被别的布局挤动）都报，重复的会被合并掉
  const report = () => {
    const el = stage.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    updateBrowserScene({
      taskId,
      visible,
      bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    });
  };
  useLayoutEffect(report);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => report()) : null;
    ro?.observe(el);
    window.addEventListener('resize', report);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', report);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, visible]);
  // 面板关掉：网页设成不可见（页面状态保留，模型照样能在后台操作）
  useEffect(() => () => updateBrowserScene({ visible: false }), []);

  const d = desktop();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!d || !text) return;
    const r = await d.browserNavigate(taskId, text).catch((err: unknown) => ({ ok: false, error: String(err) }));
    if (!r.ok) {
      setHint(r.error ?? tr('打不开这个地址'));
      return;
    }
    setHint(null);
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur?.();
  };
  const ctl = (action: 'back' | 'forward' | 'reload' | 'stop') => void d?.browserControl(taskId, action).catch(() => undefined);
  const tabOp = (op: 'select' | 'close' | 'new', tabId?: string) =>
    void d
      ?.browserTab?.(taskId, op, tabId)
      .then((r) => {
        // 新标签页是空白页：直接把光标放进地址栏
        if (op === 'new' && r.ok) {
          setInput('');
          setEditing(true);
          address.current?.focus();
        }
      })
      .catch(() => undefined);
  const https = bs.url.startsWith('https://');
  const agent = bs.takeover ? null : bs.agent;
  // 中止和对话框里的「中止」是同一个动作：停掉整个任务（班头和工人）
  const task = state.tasks.find((t) => t.id === taskId);
  const canStop = state.currentId === taskId && (task?.status === 'running' || task?.status === 'waiting');
  const setTakeover = (on: boolean) => void d?.browserTakeover?.(taskId, on).catch(() => undefined);
  const controls =
    desktopEnv && (bs.open || canStop) ? (
      <>
        {bs.open && d?.browserTakeover && (
          bs.takeover ? (
            <button
              type="button"
              onClick={() => setTakeover(false)}
              title={tr('把浏览器交还给班头和工人，再在对话里让它继续')}
              className="flex h-6 items-center gap-1 rounded-md bg-warn px-2 text-[calc(11.5px*var(--ui-scale,1))] font-medium text-brand-fg hover:bg-warn/90"
            >
              {tr('交还')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setTakeover(true)}
              title={tr('你来操作这个浏览器（登录、输验证码、改掉填错的地方），班头和工人先停下')}
              className="flex h-6 items-center gap-1 rounded-md border border-line-strong px-2 text-[calc(11.5px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover hover:text-fg"
            >
              {tr('我来接手')}
            </button>
          )
        )}
        {canStop && (
          <button
            type="button"
            onClick={() => void actions.abort()}
            title={tr('停止任务')}
            className="flex h-6 items-center gap-1 rounded-md border border-err/40 px-2 text-[calc(11.5px*var(--ui-scale,1))] text-err hover:bg-err/10"
          >
            <Icon name="stop" size={12} className="fill-current" />
            {tr('中止')}
          </button>
        )}
      </>
    ) : null;

  return (
    <section
      id="browser-pane"
      data-browser-pane=""
      data-mode={mode}
      aria-label={tr('内置浏览器')}
      style={mode === 'split' && width ? { width } : undefined}
      className={`flex min-w-0 flex-col bg-sidebar ${mode === 'overlay' ? 'absolute inset-0 z-20' : 'shrink-0 border-l border-line'}`}
    >
      {/* 标签栏：每个操作者一个标签页，右边是模型正在做的事和面板按钮 */}
      <div className="flex h-[38px] shrink-0 items-end gap-1 pl-2 pr-1.5">
        <div role="tablist" aria-label={tr('标签页')} className="flex min-w-0 flex-1 items-end gap-0.5 overflow-hidden">
          {bs.tabs.map((t) => (
            <TabButton key={t.id} t={t} active={t.id === bs.activeTabId} onSelect={() => tabOp('select', t.id)} onClose={() => tabOp('close', t.id)} />
          ))}
          {desktopEnv && (
            <button type="button" title={tr('新标签页')} aria-label={tr('新标签页')} onClick={() => tabOp('new')} className="tb-btn mb-[3px]">
              <Icon name="plus" size={15} />
            </button>
          )}
        </div>
        <div className="mb-[3px] flex shrink-0 items-center gap-0.5">
          {bs.takeover ? (
            <span className="mr-1 flex max-w-[260px] items-center gap-1.5 rounded-full bg-warn/15 px-2 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-warn" role="status" aria-live="polite">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
              <span className="truncate">{tr('你在操作，班头和工人已暂停')}</span>
            </span>
          ) : (
            agent && (
              <span
                className="mr-1 flex max-w-[260px] items-center gap-1.5 rounded-full bg-brand/10 px-2 py-0.5 text-[calc(11.5px*var(--ui-scale,1))] text-brand-ink"
                role="status"
                aria-live="polite"
                title={agent.intent ? `${agent.intent} · ${agent.detail}` : agent.detail}
              >
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-brand" />
                <span className="truncate">
                  {agent.intent ? tr('{actor}：{intent}', { actor: agent.actor, intent: agent.intent }) : tr('{actor}正在{detail}', { actor: agent.actor, detail: agent.detail })}
                </span>
              </span>
            )
          )}
          <button
            type="button"
            title={tr('用系统浏览器打开当前页面')}
            aria-label={tr('用系统浏览器打开')}
            disabled={!/^https?:\/\//.test(bs.url)}
            onClick={() => window.open(bs.url, '_blank', 'noopener')}
            className="tb-btn"
          >
            <Icon name="external" size={15} />
          </button>
          <button type="button" title={mode === 'overlay' ? tr('回到对话（Ctrl+1）') : tr('收起浏览器（Ctrl+2）')} aria-label={mode === 'overlay' ? tr('回到对话') : tr('收起浏览器')} onClick={onClose} className="tb-btn">
            <Icon name={mode === 'overlay' ? 'chat' : 'close'} size={15} />
          </button>
        </div>
      </div>

      {/* 工具栏：后退 / 前进 / 刷新 + 地址栏 */}
      <div className="flex h-10 shrink-0 items-center gap-1 bg-card px-2">
        <button type="button" onClick={() => ctl('back')} disabled={!bs.canGoBack} title={tr('后退')} aria-label={tr('后退')} className="tb-btn">
          <Icon name="arrowLeft" size={15} />
        </button>
        <button type="button" onClick={() => ctl('forward')} disabled={!bs.canGoForward} title={tr('前进')} aria-label={tr('前进')} className="tb-btn">
          <Icon name="arrowRight" size={15} />
        </button>
        <button
          type="button"
          onClick={() => ctl(bs.loading ? 'stop' : 'reload')}
          disabled={!bs.open}
          title={bs.loading ? tr('停止加载') : tr('刷新')}
          aria-label={bs.loading ? tr('停止加载') : tr('刷新')}
          className="tb-btn"
        >
          <Icon name={bs.loading ? 'close' : 'refresh'} size={15} />
        </button>
        <form className="flex min-w-0 flex-1" onSubmit={(e) => void submit(e)}>
          <label
            className={`flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-full border bg-app px-3 focus-within:border-brand/60 ${hint ? 'border-err/60' : 'border-line'}`}
            title={
              hint ??
              (bs.tabs.find((t) => t.id === bs.activeTabId)?.shared === false
                ? tr('本机和内网地址：Cookie 和登录状态只在这个任务里，不和别的任务串')
                : tr('外网网站的登录状态所有任务共用：在这里登录一次，别的任务里也是登录着的'))
            }
          >
            {bs.loading ? (
              <span className="spinner shrink-0 text-brand-ink" aria-hidden />
            ) : (
              <Icon name={https ? 'lock' : 'globe'} size={13} className={https ? 'text-fg-faint' : 'text-fg-faint'} />
            )}
            <input
              ref={address}
              aria-label={tr('地址')}
              value={input}
              onChange={(e) => {
                setEditing(true);
                setHint(null);
                setInput(e.target.value);
              }}
              onFocus={(e) => {
                setEditing(true);
                e.currentTarget.select();
              }}
              onBlur={() => setEditing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setInput(bs.url);
                  setEditing(false);
                  setHint(null);
                  e.currentTarget.blur();
                }
              }}
              placeholder={desktopEnv ? tr('输入网址，回车打开') : tr('网页版没有内置浏览器')}
              disabled={!desktopEnv}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent font-mono text-[calc(12.5px*var(--ui-scale,1))] text-fg placeholder:font-sans placeholder:text-fg-faint"
            />
          </label>
        </form>
      </div>
      {hint && <div className="shrink-0 bg-err/10 px-3 py-1 text-[calc(12px*var(--ui-scale,1))] text-err">{hint}</div>}

      {/* 网页内容区：原生视图贴在 stage 上；外面留 2px，模型操作时亮一圈边框 */}
      <div className={`relative min-h-0 flex-1 p-[2px] transition-colors ${bs.takeover ? 'bg-warn/70' : agent ? 'bg-brand/60' : 'bg-card'}`}>
        <div ref={stage} className="relative h-full w-full overflow-hidden rounded-[5px] bg-app">
          {frozen && nativeHidden && <img src={frozen} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover object-left-top" />}
          {!desktopEnv ? (
            <Empty title={tr('网页版没有内置浏览器')} text={tr('桌面版里，班头和工人打开的网页会显示在这里，你能看到它们每一步在页面上做了什么。')} />
          ) : bs.error ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
              <Icon name="alert" size={28} className="text-err" />
              <div className="text-[calc(14px*var(--ui-scale,1))] font-medium text-fg">{tr('打不开这个网页')}</div>
              <div className="max-w-[440px] break-all text-[calc(12.5px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
                {bs.error.description}
                {bs.error.code ? <span className="ml-1 font-mono text-fg-faint">{trx('（{code}）', { code: bs.error.code })}</span> : null}
              </div>
              {bs.error.url && <div className="max-w-[440px] break-all font-mono text-[calc(11.5px*var(--ui-scale,1))] text-fg-faint">{bs.error.url}</div>}
              <button type="button" onClick={() => ctl('reload')} className="mt-1 min-h-8 rounded-lg border border-line-strong px-3 text-[calc(12.5px*var(--ui-scale,1))] hover:bg-hover">
                {tr('重新加载')}
              </button>
            </div>
          ) : !bs.open ? (
            <Empty
              title={tr('这个会话还没打开过网页')}
              text={tr('在上面的地址栏输入网址回车，或者对班头说「打开 http://… 点一遍注册流程」。它在这里打开、点击、输入，你都能看到。')}
            />
          ) : null}
        </div>
      </div>

      <BrowserSteps
        steps={steps}
        open={stepsOpen}
        onToggle={() => setStepsOpen((v) => !v)}
        controls={controls}
        {...(bs.takeover ? { tone: 'warn' as const } : {})}
      />
    </section>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="flex h-full items-center justify-center p-8 text-center">
      <div className="max-w-[420px] space-y-2">
        <Icon name="browser" size={30} className="mx-auto text-fg-faint" />
        <div className="text-[calc(14px*var(--ui-scale,1))] text-fg">{title}</div>
        <div className="text-[calc(12.5px*var(--ui-scale,1))] leading-relaxed text-fg-faint">{text}</div>
      </div>
    </div>
  );
}

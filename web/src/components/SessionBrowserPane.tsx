import { useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineItem } from '../timeline';
import { desktop } from '../platform';

/**
 * 这个会话的内置浏览器面板。
 *
 * 几件事一起解决：
 *   1. 用户看得到：浏览器窗口是真实可见的，这里再放一份实时画面，切回会话也能看到它现在停在哪一页；
 *   2. 用户看得到步骤：把 browser_action 事件按时间列出来（正在打开 / 加载完成 / 打不开 / 关闭）；
 *   3. 每个会话各管各的：面板只显示当前任务自己的浏览器状态，切会话就换一份；标题栏写明「仅本会话」；
 *   4. 后台跑了别的会话：会话列表里的浏览器标记会提示，切过去就看到它的浏览器。
 */

type ActionSource = Extract<TimelineItem, { kind: 'browser_action' }>;
type ActionKind = ActionSource['action'];

export interface BrowserActionItem {
  seq: number;
  kind: ActionKind;
  detail: string;
  url: string;
  title?: string;
}

const KIND_TEXT: Record<ActionKind, string> = { open: '打开', loaded: '加载完成', error: '打不开', closed: '关闭' };
const KIND_TONE: Record<ActionKind, string> = {
  open: 'text-brand',
  loaded: 'text-ok',
  error: 'text-err',
  closed: 'text-fg-faint',
};

function timeOf(seq: number): string {
  // 事件本身没有时间字段时用序号占位，不伪造时间
  return `#${seq}`;
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return url;
  }
}

export function SessionBrowserPane({
  taskId,
  actions,
  taskActive,
}: {
  taskId: string;
  actions: BrowserActionItem[];
  taskActive: boolean;
}) {
  const [open, setOpen] = useState(() => actions.length > 0);
  const [snap, setSnap] = useState<{ png: string; url: string; title: string; loading: boolean; at: number } | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const latest = actions[actions.length - 1];
  const started = actions.length > 0;
  const busy = !!latest && (latest.kind === 'open' || (latest.kind === 'loaded' && taskActive));
  const scroll = useRef<HTMLDivElement>(null);

  // 第一次有浏览器动作时自动展开（用户要求「肯定要看得到」）
  useEffect(() => {
    if (started) setOpen(true);
  }, [started]);

  // 面板打开期间轮询实时画面：主界面拿不到另一个窗口的 live 画面，只能定时抓一帧
  useEffect(() => {
    if (!open || !started) return;
    const d = desktop();
    if (!d) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      if (stopped) return;
      try {
        const r = await d.browserSnapshot(taskId);
        if (stopped) return;
        if (r.ok && r.png) {
          setSnap({ png: r.png, url: r.url ?? '', title: r.title ?? '', loading: r.loading === true, at: r.at ?? Date.now() });
          setHint(null);
        } else {
          setHint(r.error ?? null);
        }
      } catch (e) {
        if (!stopped) setHint(e instanceof Error ? e.message : String(e));
      }
      if (!stopped) timer = setTimeout(poll, busy ? 700 : 2000);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [open, started, taskId, busy, tick]);

  // 有新的操作就刷新一次，不必等下一个轮询周期
  useEffect(() => {
    if (open && started) setTick((n) => n + 1);
  }, [latest?.seq, open, started]);

  useEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [actions.length, open]);

  const line = useMemo(() => {
    if (!latest) return '';
    return latest.detail || `${KIND_TEXT[latest.kind]} ${latest.url}`;
  }, [latest]);

  const show = async () => {
    const d = desktop();
    if (!d) {
      setHint('网页版没有内置浏览器，请用桌面版');
      return;
    }
    const r = await d.browserShow(taskId);
    if (!r.ok) {
      setHint(r.error ?? '打不开');
      return;
    }
    setTick((n) => n + 1);
  };
  const close = async () => {
    const d = desktop();
    if (!d) return;
    await d.browserClose(taskId);
    setSnap(null);
    setTick((n) => n + 1);
  };

  if (!started) return null;

  const url = snap?.url || latest?.url || '';
  const title = snap?.title || latest?.title || '';

  return (
    <section className="shrink-0 border-t border-line bg-app/95" aria-label="本会话内置浏览器">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[12px] hover:bg-hover"
      >
        <span className="shrink-0 rounded bg-card px-1.5 text-[11px]">浏览器</span>
        <span className="shrink-0 text-[11px] text-fg-faint">仅本会话</span>
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            latest?.kind === 'error' ? 'bg-err' : latest?.kind === 'closed' ? 'bg-fg-faint' : busy ? 'bg-brand animate-pulse' : 'bg-ok'
          }`}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-fg-subtle" title={line}>
          {busy && latest?.kind === 'open' ? '正在打开 ' : ''}
          {line}
        </span>
        <span className="shrink-0 text-[10px] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>

      <div className={`collapse ${open ? 'open' : ''}`}>
        <div className="collapse-inner">
          <div className="flex min-h-0 flex-col gap-2 border-t border-line/60 px-4 py-2">
            <div className="flex items-center gap-2 text-[11px]">
              <span className="shrink-0 text-fg-faint">当前页面</span>
              <span className="min-w-0 flex-1 truncate text-fg-subtle" title={url}>
                {title ? `${title} — ` : ''}
                {url ? hostOf(url) : '（还没有打开过页面）'}
              </span>
              {snap?.loading && <span className="shrink-0 text-brand">加载中…</span>}
              <button
                type="button"
                onClick={() => void show()}
                className="shrink-0 rounded-md border border-line-strong px-2 py-0.5 hover:bg-hover"
                title="把这个会话的浏览器窗口亮出来（其他会话的会收起来）"
              >
                显示窗口
              </button>
              <button type="button" onClick={() => void close()} className="shrink-0 rounded-md px-2 py-0.5 text-fg-subtle hover:bg-hover" title="关闭这个会话的浏览器窗口（登录态保留）">
                关闭
              </button>
            </div>

            <div className="flex min-h-0 gap-3">
              <div className="min-w-0 flex-[3]">
                {snap ? (
                  <img
                    src={`data:image/png;base64,${snap.png}`}
                    alt={title || '浏览器当前画面'}
                    className="max-h-[320px] w-full rounded-lg border border-line bg-black object-contain object-top"
                  />
                ) : (
                  <div className="flex h-[150px] items-center justify-center rounded-lg border border-dashed border-line text-[12px] text-fg-faint">
                    {hint ?? (busy ? '浏览器正在加载…' : '浏览器窗口已关闭，点「显示窗口」重新亮出来')}
                  </div>
                )}
              </div>
              <div className="min-w-0 flex-[2]">
                <div className="mb-1 text-[10.5px] font-medium tracking-wider text-fg-faint">操作步骤</div>
                <div ref={scroll} className="max-h-[300px] space-y-0.5 overflow-y-auto pr-1 text-[11.5px]">
                  {actions.map((a) => (
                    <div key={a.seq} className="flex items-start gap-1.5">
                      <span className="shrink-0 font-mono text-[10px] text-fg-faint" title={timeOf(a.seq)}>
                        {KIND_TEXT[a.kind]}
                      </span>
                      <span className={`min-w-0 flex-1 break-all ${KIND_TONE[a.kind]}`} title={a.url}>
                        {a.detail || a.url}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="text-[10.5px] text-fg-faint">
              每个会话一个独立浏览器（Cookies、登录态互不共享）。切换到别的会话时，这个会话的浏览器会被收起，切回来再显示。
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

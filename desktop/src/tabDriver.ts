// 一个标签页的操作手：通过 DevTools 协议（webContents.debugger）发真实的鼠标、键盘事件，
// 在隔离环境里读页面。用 DevTools 协议而不是 sendInputEvent：后者要求网页拿到系统焦点，
// 会把用户正在打字的输入框焦点抢走；协议事件直接进页面，不碰系统焦点。
import type { WebContents } from 'electron';
import { nativeImage } from 'electron';
import {
  CLEAR_MARKS_SCRIPT,
  FRAME_PROBE_SCRIPT,
  MUTATION_COUNT_SCRIPT,
  RESTORE_POINTER_SCRIPT,
  SCROLL_POS_SCRIPT,
  focusScript,
  isPageSnapshot,
  keyEvents,
  locateError,
  locateScript,
  pointerScript,
  probeScript,
  rippleScript,
  ringScript,
  selectScript,
  snapshotScript,
  syntheticClickScript,
  syntheticScrollScript,
  valueScript,
} from './pageTools.js';
import type { PageSnapshot, Target } from './pageTools.js';

import { tr } from './i18n.js';
/** 隔离环境编号：和页面共用 DOM，但 JS 全局变量互不可见 */
const WORLD = 1999;
const CDP_TIMEOUT_MS = 6_000;
const EVAL_TIMEOUT_MS = 8_000;

export class BrowserActionError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
  }
}

export interface Shot {
  data: Buffer;
  width: number;
  height: number;
  mime: 'image/jpeg';
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    p,
    new Promise<never>((_r, rej) => {
      timer = setTimeout(() => rej(new Error(tr('{what}超时（{Math} 秒）', { what, Math: Math.round(ms / 1000) }))), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 指针移到目标要多久：看得清它要点哪里，又不拖慢操作 */
export const POINTER_MS = 260;

/** 协议发鼠标事件最多等多久：页面在出画面时几十毫秒就回来，等不到多半是没在画 */
const MOUSE_TIMEOUT_MS = 3_000;

/**
 * 这一步怎么做、给用户看什么：
 *   * animate：要不要画指针（标签页显示在面板上才画，没人看就省掉这点时间）；caption：指针旁边写什么。
 *   * input：鼠标事件怎么送。cdp = 协议发真实事件（页面在出画面时）；script = 页面脚本模拟（页面不出画面时，
 *     真实事件送不进去）。键盘和文字输入两种情况都走协议。
 */
export interface ShowOptions {
  animate?: boolean;
  caption?: string;
  input?: 'cdp' | 'script';
}

/** 用脚本模拟时告诉模型一声：个别只认真实鼠标的网站会没反应 */
const SCRIPTED_NOTE = () => tr('（这个标签页没显示在浏览器面板上，这次是用页面脚本模拟的；页面没反应的话，请用户打开浏览器面板再试）');

export class TabDriver {
  /** 当前的视口模拟（null = 用视图真实尺寸） */
  private emulation: { width: number; height: number } | null = null;

  constructor(private readonly wc: WebContents) {}

  private ensureDebugger(): void {
    if (this.wc.isDestroyed()) throw new BrowserActionError(tr('这个标签页已经关掉了'), 409);
    if (this.wc.debugger.isAttached()) return;
    try {
      this.wc.debugger.attach('1.3');
    } catch (e) {
      throw new BrowserActionError(tr('连不上页面的调试接口：{message}', { message: (e as Error).message }), 500);
    }
    // 重新连上后要把视口模拟补回去
    if (this.emulation) void this.applyEmulation(this.emulation).catch(() => undefined);
  }

  cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = CDP_TIMEOUT_MS): Promise<T> {
    this.ensureDebugger();
    return withTimeout(this.wc.debugger.sendCommand(method, params) as Promise<T>, timeoutMs, tr('页面调用 {method} ', { method }));
  }

  /** 在隔离环境里执行脚本 */
  async iso<T = unknown>(code: string, timeoutMs = EVAL_TIMEOUT_MS): Promise<T> {
    if (this.wc.isDestroyed()) throw new BrowserActionError(tr('这个标签页已经关掉了'), 409);
    return withTimeout(this.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]) as Promise<T>, timeoutMs, tr('页面脚本'));
  }

  // ---------------------------------------------------------------- 视口

  /**
   * 视图没显示在界面上时，它的真实尺寸可能是 0（从没显示过）。用视口模拟给它一个确定的尺寸，
   * 页面照常排版、能点能截图；显示到界面上时清掉模拟，跟着面板的真实大小走。
   */
  async setEmulation(size: { width: number; height: number } | null): Promise<void> {
    const same = size && this.emulation ? size.width === this.emulation.width && size.height === this.emulation.height : size === this.emulation;
    if (same) return;
    this.emulation = size ? { ...size } : null;
    if (this.wc.isDestroyed()) return;
    if (size) await this.applyEmulation(size);
    else await this.cdp('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  }

  /** 按记下的尺寸再发一次视口模拟（跨站跳转换了渲染进程之后用） */
  async reapplyEmulation(): Promise<void> {
    if (this.emulation && !this.wc.isDestroyed()) await this.applyEmulation(this.emulation);
  }

  private applyEmulation(size: { width: number; height: number }): Promise<unknown> {
    return this.cdp('Emulation.setDeviceMetricsOverride', {
      width: Math.round(size.width),
      height: Math.round(size.height),
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  // ---------------------------------------------------------------- 读页面

  async snapshot(opts: { maxItems?: number; maxText?: number } = {}): Promise<PageSnapshot> {
    const raw = await this.iso(snapshotScript(opts));
    if (!isPageSnapshot(raw)) throw new BrowserActionError(tr('读不到页面内容（页面可能还没加载出来）'), 502);
    return raw;
  }

  /** 页面安静下来再返回：有导航就等加载完，没有就等 DOM 不再变化 */
  async settle(opts: { navTimeoutMs?: number; quietMs?: number; maxMs?: number } = {}): Promise<void> {
    const navTimeout = opts.navTimeoutMs ?? 15_000;
    const quiet = opts.quietMs ?? 300;
    const max = opts.maxMs ?? 2_000;
    await sleep(80);
    if (this.wc.isDestroyed()) return;
    if (this.wc.isLoading()) await this.waitStopLoading(navTimeout);
    const start = Date.now();
    let last = await this.iso<number>(MUTATION_COUNT_SCRIPT, 3000).catch(() => -1);
    let stableSince = Date.now();
    while (Date.now() - start < max) {
      await sleep(100);
      if (this.wc.isDestroyed()) return;
      if (this.wc.isLoading()) {
        await this.waitStopLoading(navTimeout);
        stableSince = Date.now();
      }
      const now = await this.iso<number>(MUTATION_COUNT_SCRIPT, 3000).catch(() => -1);
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= quiet) {
        return;
      }
    }
  }

  waitStopLoading(timeoutMs: number): Promise<boolean> {
    if (this.wc.isDestroyed() || !this.wc.isLoading()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.wc.removeListener('did-stop-loading', onStop);
        resolve(v);
      };
      const onStop = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.wc.on('did-stop-loading', onStop);
    });
  }

  // ---------------------------------------------------------------- 动作

  /** 把指针移到 (x, y) 并写上说明，等它移到位；画不出来（页面不让、换了页面）也不耽误真正的操作 */
  private async pointerTo(x: number, y: number, show: ShowOptions): Promise<void> {
    if (!show.animate) return;
    const ok = await this.iso(pointerScript(x, y, show.caption ?? '', POINTER_MS), 2000).catch(() => false);
    if (ok) await sleep(POINTER_MS);
  }

  /** 页面在不在出画面（等两帧）：不在画的话协议发的鼠标事件送不进去 */
  async rendering(timeoutMs = 600): Promise<boolean> {
    if (this.wc.isDestroyed()) return false;
    let timer: NodeJS.Timeout | null = null;
    const late = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
    });
    try {
      return await Promise.race([this.iso<boolean>(FRAME_PROBE_SCRIPT, timeoutMs + 500).then((v) => v === true, () => false), late]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 协议发一个鼠标事件；等不到回音说明页面没在画，事件多半没送到 */
  private async mouseEvent(params: Record<string, unknown>): Promise<void> {
    try {
      await this.cdp('Input.dispatchMouseEvent', params, MOUSE_TIMEOUT_MS);
    } catch (e) {
      if (e instanceof BrowserActionError) throw e;
      throw new BrowserActionError(tr('鼠标事件没送到页面（页面这会儿没在出画面），可能没点上。先 snapshot 看看页面，再决定要不要重做。'), 504);
    }
  }

  /** target 给了就点那个元素（脚本模拟时用），否则点坐标 (x, y) 下面的元素 */
  private async mouseClick(x: number, y: number, clickCount = 1, show: ShowOptions = {}, target: Target | null = null): Promise<void> {
    if (show.input === 'script') {
      const r = await this.iso<Record<string, unknown>>(syntheticClickScript(target, x, y, clickCount));
      if (!r || r.ok !== true) throw new BrowserActionError(locateError(r?.error, target ?? {}, r?.detail));
      return;
    }
    if (show.animate) await this.iso(rippleScript(x, y), 2000).catch(() => undefined);
    await this.mouseEvent({ type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    for (let i = 1; i <= clickCount; i++) {
      await this.mouseEvent({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: i });
      await this.mouseEvent({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: i });
    }
  }

  /** 点击：按编号 / 选择器 / 文字定位，滚到视口中间，挡住了就报出来，不盲点 */
  async click(target: Target | null, opts: { x?: number; y?: number; double?: boolean; force?: boolean } & ShowOptions = {}): Promise<string> {
    const count = opts.double ? 2 : 1;
    if (!target) {
      if (typeof opts.x !== 'number' || typeof opts.y !== 'number') throw new BrowserActionError(locateError('no-target', {}));
      const x = Math.round(opts.x);
      const y = Math.round(opts.y);
      await this.pointerTo(x, y, opts);
      await this.mouseClick(x, y, count, opts);
      return tr('点击了坐标 ({x}, {y})', { x, y }) + (opts.input === 'script' ? SCRIPTED_NOTE() : '');
    }
    const at = await this.iso<Record<string, unknown>>(locateScript(target));
    if (!at || at.ok !== true) throw new BrowserActionError(locateError(at?.error, target, at?.detail));
    const desc = String(at.desc ?? '');
    if (at.occludedBy && !opts.force) {
      throw new BrowserActionError(
        tr('[{p}] {desc} 被「{p1}」挡住了，直接点会点到挡在上面的东西。先关掉遮挡（弹窗、横幅），或确认要点的就是它时传 force=true。', { p: String(at.ref), desc, p1: String(at.occludedBy) }),
      );
    }
    await this.pointerTo(Number(at.x), Number(at.y), opts);
    await this.mouseClick(Number(at.x), Number(at.y), count, opts, { ref: Number(at.ref) });
    const note = (at.disabled ? tr('（这个元素是禁用状态，点击可能没有效果）') : '') + (opts.input === 'script' ? SCRIPTED_NOTE() : '');
    return tr('{p}了 [{p1}] {desc}{note}', { p: opts.double ? tr('双击') : tr('点击'), p1: String(at.ref), desc, note });
  }

  /** 输入文字：先聚焦（clear 时选中原有内容），用协议插入文字，再回读确认 */
  async type(target: Target | null, text: string, opts: { clear?: boolean; submit?: boolean } & ShowOptions = {}): Promise<string> {
    const clear = opts.clear !== false;
    const at = await this.iso<Record<string, unknown>>(focusScript(target, clear));
    if (!at || at.ok !== true) throw new BrowserActionError(locateError(at?.error, target ?? {}, at?.detail));
    if (opts.animate && typeof at.x === 'number' && typeof at.y === 'number') {
      await this.pointerTo(Number(at.x), Number(at.y), opts);
      await this.iso(ringScript({ x: Number(at.rx), y: Number(at.ry), w: Number(at.rw), h: Number(at.rh) }), 2000).catch(() => undefined);
    }
    if (text) await this.cdp('Input.insertText', { text });
    else if (clear && at.hadText) await this.press('Backspace');
    const value = await this.iso<string>(valueScript()).catch(() => '');
    if (opts.submit) await this.press('Enter');
    const shown = text.length > 40 ? `${text.slice(0, 40)}…` : text;
    return tr('在 [{p}] {p1} 里{p2}「{shown}」{p3}{p4}', { p: String(at.ref), p1: String(at.desc ?? ''), p2: clear ? tr('填入') : tr('追加'), shown, p3: value !== '' ? tr('，现在的内容：「{value}」', { value }) : '', p4: opts.submit ? tr('，并按了回车') : '' });
  }

  async selectOption(target: Target, value: string, show: ShowOptions = {}): Promise<string> {
    if (show.animate) {
      const at = await this.iso<Record<string, unknown>>(locateScript(target)).catch(() => null);
      if (at && at.ok === true) await this.pointerTo(Number(at.x), Number(at.y), show);
    }
    const r = await this.iso<Record<string, unknown>>(selectScript(target, value));
    if (!r || r.ok !== true) {
      if (r?.error === 'no-option') {
        const opts = Array.isArray(r.options) ? (r.options as string[]).join(' / ') : '';
        throw new BrowserActionError(tr('下拉框里没有「{value}」这一项。可选：{opts}', { value, opts }));
      }
      throw new BrowserActionError(locateError(r?.error, target, r?.detail));
    }
    return tr('在 {p} 里选了「{p1}」', { p: String(r.desc ?? ''), p1: String(r.chosen ?? value) });
  }

  async press(spec: string, show: ShowOptions = {}): Promise<string> {
    // 按键没有位置：指针停在原地，只换说明
    if (show.animate && show.caption) await this.iso(pointerScript(-1, -1, show.caption, 0), 2000).catch(() => undefined);
    let events;
    try {
      events = keyEvents(spec);
    } catch (e) {
      throw new BrowserActionError((e as Error).message);
    }
    for (const ev of events) await this.cdp('Input.dispatchKeyEvent', ev as unknown as Record<string, unknown>);
    return tr('按了 {spec}', { spec });
  }

  /** 滚动：指定元素就滚到它，否则在视口中间滚滚轮（页面里的滚动区也能滚到） */
  async scroll(opts: { target?: Target | null; direction?: string; amount?: number; viewport: { width: number; height: number } } & ShowOptions): Promise<string> {
    if (opts.target) {
      const at = await this.iso<Record<string, unknown>>(locateScript(opts.target));
      if (!at || at.ok !== true) throw new BrowserActionError(locateError(at?.error, opts.target, at?.detail));
      await this.pointerTo(Number(at.x), Number(at.y), opts);
      return tr('滚到了 [{p}] {p1}', { p: String(at.ref), p1: String(at.desc ?? '') });
    }
    const dir = String(opts.direction ?? 'down').toLowerCase();
    if (!['up', 'down', 'left', 'right'].includes(dir)) throw new BrowserActionError(tr('direction 只能是 up / down / left / right'));
    const { width, height } = opts.viewport;
    const step = Math.round(Math.max(40, Math.min(20_000, opts.amount ?? (dir === 'up' || dir === 'down' ? height * 0.8 : width * 0.8))));
    const deltaY = dir === 'down' ? step : dir === 'up' ? -step : 0;
    const deltaX = dir === 'right' ? step : dir === 'left' ? -step : 0;
    const x = Math.round(width / 2);
    const y = Math.round(height / 2);
    if (opts.input === 'script') {
      await this.iso(syntheticScrollScript(x, y, deltaX, deltaY));
    } else {
      await this.mouseEvent({ type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await this.mouseEvent({ type: 'mouseWheel', x, y, deltaX, deltaY });
    }
    await sleep(250);
    const pos = await this.iso<{ y: number; height: number; vh: number }>(SCROLL_POS_SCRIPT).catch(() => null);
    const dirText = dir === 'down' ? tr('向下') : dir === 'up' ? tr('向上') : dir === 'left' ? tr('向左') : tr('向右');
    return (
      tr('{dirText}滚了 {step}px{p}', { dirText, step, p: pos ? tr('，现在在 {y}/{Math}', { y: pos.y, Math: Math.max(0, pos.height - pos.vh) }) : '' }) +
      (opts.input === 'script' ? SCRIPTED_NOTE() : '')
    );
  }

  /** 等一段时间，或等某段文字 / 某个元素出现 */
  async waitFor(opts: { ms?: number; text?: string; selector?: string; timeoutMs?: number }): Promise<string> {
    if (opts.text || opts.selector) {
      const limit = Math.max(500, Math.min(30_000, opts.timeoutMs ?? 10_000));
      const start = Date.now();
      const what = opts.text ? tr('文字「{text}」', { text: opts.text }) : tr('元素 {selector}', { selector: opts.selector });
      for (;;) {
        const hit = await this.iso<unknown>(probeScript({ ...(opts.text ? { text: opts.text } : { selector: opts.selector }) }), 3000).catch(() => false);
        if (hit === 'bad-selector') throw new BrowserActionError(tr('选择器写法不对：{selector}', { selector: opts.selector }));
        if (hit === true) return tr('{what} 出现了（等了 {p} 秒）', { what, p: ((Date.now() - start) / 1000).toFixed(1) });
        if (Date.now() - start >= limit) throw new BrowserActionError(tr('等了 {Math} 秒，{what} 还是没出现', { Math: Math.round(limit / 1000), what }), 408);
        await sleep(250);
      }
    }
    const ms = Math.max(0, Math.min(15_000, Math.round(opts.ms ?? 1000)));
    await sleep(ms);
    return tr('等了 {p} 秒', { p: (ms / 1000).toFixed(1) });
  }

  // ---------------------------------------------------------------- 截图
  // 实测：没显示在界面上的视图，Chromium 不出画面，普通截图拿到空图、协议截图一直等不到。
  // 所以截图分两种，由会话浏览器按标签页当时的状态挑：显示着就直接截；没显示就先让它出画面再截。

  /** 截显示在界面上的画面：最快。按 CSS 像素出图（坐标和页面摘要、click 的 x/y 一致），转成 JPEG 控制体积 */
  async captureShown(cssWidth: number): Promise<Shot> {
    await this.iso(CLEAR_MARKS_SCRIPT, 2000).catch(() => undefined);
    try {
      const img = await withTimeout(this.wc.capturePage(), 2500, tr('截图'));
      if (img.isEmpty()) throw new BrowserActionError(tr('截到的是空图'), 502);
      return encode(img, cssWidth);
    } finally {
      await this.restorePointer();
    }
  }

  /** 截图前去掉的指针画回去（给模型的图里没有指针，用户看到的页面上还有） */
  private async restorePointer(): Promise<void> {
    if (!this.wc.isDestroyed()) await this.iso(RESTORE_POINTER_SCRIPT, 2000).catch(() => undefined);
  }

  /**
   * 协议截图：可以临时按 size 模拟视口再拍，拍完恢复，页面状态（登录、表单）不丢。
   * 页面必须在出画面（显示着，或者垫在显示着的标签页下面），否则会一直等不到。
   */
  async captureCdp(size?: { width: number; height: number }, timeoutMs = 5_000): Promise<Shot> {
    await this.iso(CLEAR_MARKS_SCRIPT, 2000).catch(() => undefined);
    if (!size) {
      try {
        return await this.cdpShot(timeoutMs);
      } finally {
        await this.restorePointer();
      }
    }
    const prev = this.emulation;
    try {
      await this.cdp('Emulation.setDeviceMetricsOverride', {
        width: Math.round(Math.max(320, Math.min(2400, size.width))),
        height: Math.round(Math.max(240, Math.min(2400, size.height))),
        deviceScaleFactor: 1,
        mobile: false,
      });
      await sleep(450);
      return await this.cdpShot(timeoutMs);
    } finally {
      if (prev) await this.applyEmulation(prev).catch(() => undefined);
      else await this.cdp('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      await this.restorePointer();
    }
  }

  private async cdpShot(timeoutMs: number): Promise<Shot> {
    const r = await this.cdp<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, timeoutMs);
    const img = nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'));
    if (img.isEmpty()) throw new BrowserActionError(tr('截图失败：拿到的是空图'), 502);
    const { width, height } = img.getSize();
    if (width > 1600) return encode(img, 1600);
    return { data: Buffer.from(r.data, 'base64'), width, height, mime: 'image/jpeg' };
  }
}

/** 缩到 CSS 像素宽度（最大 1600），转 JPEG */
export function encode(img: Electron.NativeImage, cssWidth: number): Shot {
  const size = img.getSize();
  const target = Math.max(1, Math.min(1600, Math.round(cssWidth || size.width)));
  const out = size.width > target ? img.resize({ width: target, quality: 'good' }) : img;
  const s = out.getSize();
  return { data: out.toJPEG(72), width: s.width, height: s.height, mime: 'image/jpeg' };
}

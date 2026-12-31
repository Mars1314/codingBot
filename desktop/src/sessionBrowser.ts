// 会话浏览器：每个会话（任务）一组标签页，嵌在主窗口任务页右侧的浏览器面板里。
//
// 几点设计决定：
//   * 两种分区：外网网站都用共用分区 `persist:codingbot-browser-shared`，在一个会话里登录过，别的会话直接能用；
//     本机和内网地址（localhost、127.0.0.1、192.168.x.x 等，开发中的项目跑在这里）每个会话一个独立分区
//     `persist:codingbot-browser-<taskId>`，测试账号、Cookie 不和别的会话互相串。分区在建标签页时按网址定，
//     所以一个操作者最多两个标签页（外网一个、本机一个）。分区持久化，重启应用后登录态还在。
//   * 标签页按「谁在用」分：班头、每个工人、用户自己的各用各的。并行的工人各点各的页面，不会互相把页面切走。
//   * 视图一直挂在主窗口上，不显示时只设成不可见：实测摘下来（removeChildView）之后截图和点击都会失效。
//     从没显示过的视图尺寸是 0，不显示期间用视口模拟给它一个尺寸（默认 1280×900，显示过就沿用最后的面板尺寸），
//     页面照常排版，能读、能输入；但不显示的视图不出画面，协议发的鼠标事件送不进去，点击和滚动改用页面脚本模拟。
//     不显示的视图也拍不到画面，截图改在同分区的隐藏窗口里按当前地址重新打开再拍。
//   * 面板跟着模型走：模型操作哪个标签页，面板就显示哪个，用户看得到每一步，截图也能直接拍到。
//   * 模型打开网页不再把界面拽走：只通知界面「这个会话打开了网页」，由界面决定要不要展开浏览器面板。
//   * 只会打开 http/https：file:、javascript: 等一律拒绝。页面要开新窗口时在当前标签页打开，不另起窗口。
//   * 网页申请摄像头、麦克风、定位、通知等权限一律拒绝：模型会在这些页面上点击，不能让它顺手把权限点开。
import { BrowserWindow, WebContentsView } from 'electron';
import type { Rectangle, Session } from 'electron';
import { diffSnapshots, formatChanges, formatSnapshot, ownerKey } from './pageTools.js';
import type { BrowserAction, PageSnapshot, Target } from './pageTools.js';
import { BrowserActionError, TabDriver, encode } from './tabDriver.js';
import type { ChooserCatch, ShowOptions, Shot } from './tabDriver.js';

export type SessionBrowserEventKind = 'open' | 'loaded' | 'error' | 'navigate' | 'closed' | 'tab' | 'takeover' | Exclude<BrowserAction, 'open'>;

export interface SessionBrowserEvent {
  seq: number;
  ts: number;
  kind: SessionBrowserEventKind;
  /** 会话（任务）id，界面按它过滤 */
  taskId: string;
  url: string;
  title?: string;
  /** 给人看的一句话，例如「点击了 [3] button 「登录」」 */
  detail: string;
  scope?: 'supervisor' | 'worker';
  runId?: string;
  sender?: 'agent' | 'user';
  /** 谁做的：班头 / 工人·标题 / 你 */
  actor?: string;
  tabId?: string;
  ok?: boolean;
  /** 模型说的这一步要达到什么，例如「给文章加上『浏览器插件』标签」 */
  intent?: string;
}

export type { Actor } from './pageTools.js';
import type { Actor } from './pageTools.js';
import { N, tr } from './i18n.js';
export { ownerKey };

export interface ActRequest {
  taskId: string;
  action: BrowserAction;
  actor: Actor;
  url?: string;
  target?: Target | null;
  text?: string;
  value?: string;
  key?: string;
  direction?: string;
  amount?: number;
  x?: number;
  y?: number;
  double?: boolean;
  force?: boolean;
  clear?: boolean;
  submit?: boolean;
  ms?: number;
  timeoutMs?: number;
  waitText?: string;
  waitSelector?: string;
  width?: number;
  height?: number;
  waitMs?: number;
  /** 要不要附截图；open / screenshot 默认要，其它动作默认不要 */
  screenshot?: boolean;
  /** 这一步要达到什么（模型写的一句话）：显示在页面上的指针旁边和操作记录里 */
  intent?: string;
  /** upload 用：要选的文件或文件夹（本机绝对路径，服务端已经核对过范围） */
  paths?: string[];
}

export interface ActOutcome {
  ok: true;
  action: BrowserAction;
  tabId: string;
  tabOwner: string;
  url: string;
  title: string;
  /** 这一步做了什么 */
  message: string;
  /** 给模型看的页面摘要（元素编号、滚动位置、正文摘录） */
  page: string;
  /** 这一步之后页面变了什么（弹窗、提示、新出现的元素和文字）；没有可比的就是空字符串 */
  changes: string;
  viewport: { width: number; height: number };
  shot?: Shot;
  /** 截图不是当场拍的（例如后台重新打开后截的），要告诉模型 */
  shotNote?: string;
  shotError?: string;
  actions: SessionBrowserEvent[];
}

/** 在会话浏览器里量页面：不截图、不靠模型主观判断 */
export interface AuditOutcomeInSession {
  url: string;
  title: string;
  ok: boolean;
  issues: Array<{ kind: string; detail: string; selector?: string }>;
  counts: { elements: number; clickable: number; textLen: number; viewport: number };
  consoleErrors: number;
}

/** 主界面报告：当前任务、浏览器面板是否显示、面板内容区（窗口内坐标） */
export interface BrowserScene {
  taskId: string | null;
  visible: boolean;
  bounds: Rectangle | null;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  owner: 'user' | 'supervisor' | 'worker';
  ownerLabel: string;
  busy: boolean;
  /** true：外网网站，登录状态所有会话共用；false：本机和内网地址，只在这个会话里 */
  shared: boolean;
}

export interface BrowserActivity {
  tabId: string;
  actor: string;
  action: BrowserAction;
  detail: string;
  /** 模型说的这一步要达到什么；界面优先显示它 */
  intent?: string;
  startedAt: number;
}

/** 推给界面的一个会话的浏览器状态 */
export interface BrowserTaskState {
  taskId: string;
  /** 有没有标签页 */
  open: boolean;
  /** 现在是否显示在面板里 */
  shown: boolean;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** 当前标签页主框架加载失败 */
  error: { code: number; description: string; url: string } | null;
  /** 当前标签页上模型正在做的事 */
  agent: BrowserActivity | null;
  /** 用户点了「我来接手」：这期间班头和工人的浏览器操作一律被拒，等用户交还 */
  takeover: boolean;
}

interface Tab {
  id: string;
  taskId: string;
  /** user / supervisor / worker:<runId> */
  owner: string;
  ownerLabel: string;
  /** 外网共用分区，还是这个会话自己的分区（本机和内网地址） */
  kind: PartitionKind;
  partition: string;
  view: WebContentsView;
  driver: TabDriver;
  address: string;
  title: string;
  loading: boolean;
  error: BrowserTaskState['error'];
  destroyed: boolean;
  lastUsed: number;
  attached: boolean;
  shown: boolean;
  /** 不显示时的视口尺寸 */
  size: { width: number; height: number };
  /** 贴到面板上以后核对排版的定时器（见 checkLayoutSoon） */
  layoutTimer?: ReturnType<typeof setTimeout>;
}

interface TaskBrowser {
  taskId: string;
  tabs: Map<string, Tab>;
  activeTabId: string | null;
  activity: Map<string, BrowserActivity>;
  /** 用过自己标签页的操作者：它的标签页被关掉后，不再借用用户的标签页 */
  ownersSeen: Set<string>;
  /** 用户接手了这个会话的浏览器 */
  takeover: boolean;
}

export type SessionBrowserHooks = {
  onEvent: (e: SessionBrowserEvent) => void;
  /** 会话浏览器状态变了，通知界面刷新 */
  onState?: (s: BrowserTaskState) => void;
  /** 模型在某个会话里打开了网页：界面据此展开浏览器面板，但不切换会话 */
  agentOpened?: (taskId: string) => void;
};

const MAX_ACTIONS = 60;
const MAX_WAIT_MS = 15_000;
const LOAD_TIMEOUT_MS = 30_000;
const MIN_W = 240;
const MIN_H = 160;
const MAX_TABS_PER_TASK = 6;
const MAX_LIVE_TABS = 12;
const DEFAULT_SIZE = { width: 1280, height: 900 };
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);

function clamp(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function formatAddress(url: string): string {
  try {
    const u = new URL(url);
    const p = u.pathname === '/' ? '' : u.pathname;
    return `${u.host}${p}${u.search}`;
  } catch {
    return url;
  }
}

/** 分区名只能包含小写字母、数字和少数符号，任务 id 形如 t_xxx，已经满足；再做一次白名单过滤防止注入。 */
export function partitionName(taskId: string): string {
  const safe = String(taskId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw Object.assign(new Error(tr('会话 id 不合法')), { status: 400 });
  return `persist:codingbot-browser-${safe}`;
}

/** 外网网站共用的分区：在一个会话里登录过的网站，别的会话打开也是登录着的 */
export const SHARED_PARTITION = 'persist:codingbot-browser-shared';

/** 标签页用哪种分区：shared = 外网网站共用；task = 本机和内网地址，每个会话各用各的 */
export type PartitionKind = 'shared' | 'task';

/**
 * 本机和内网地址：localhost、回环和私有网段的 IP、没有点的主机名（devbox、nas）、.local / .lan / .internal / .test 等内网后缀。
 * 开发中的项目跑在这些地址上，Cookie 只按主机名区分、不分端口，几个项目都跑在 localhost 上会互相覆盖，所以每个会话各用各的。
 */
export function isLocalAddress(url: string): boolean {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) return host === '::1' || host === '::' || /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (!host.includes('.')) return true;
  return /\.(local|lan|internal|intranet|home\.arpa|test)$/.test(host);
}

export function partitionKindOf(url: string): PartitionKind {
  return isLocalAddress(url) ? 'task' : 'shared';
}

function partitionOf(taskId: string, kind: PartitionKind): string {
  return kind === 'task' ? partitionName(taskId) : SHARED_PARTITION;
}

/** 只允许 http(s)，其它协议不进浏览器 */
export function normalizeHttpUrl(raw: unknown): string {
  const url = String(raw ?? '').trim();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw Object.assign(new Error(tr('网址不合法：{p}', { p: url || tr('(空)') })), { status: 400 });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error(tr('只能打开 http:// 或 https:// 的网页')), { status: 400 });
  }
  return u.href;
}

/** 地址栏输入：https://a.com、a.com、127.0.0.1:5173/x 都能接受，补齐协议；其它协议拒绝 */
export function normalizeAddressInput(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) throw Object.assign(new Error(tr('地址不能为空')), { status: 400 });
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) && !/^(localhost|[\d.]+):\d/i.test(text)) return normalizeHttpUrl(text);
  // 本机地址默认走 http，其它补 https
  const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(text);
  return normalizeHttpUrl(`${local ? 'http' : 'https'}://${text}`);
}


function ownerKind(owner: string): BrowserTabInfo['owner'] {
  if (owner === 'user') return 'user';
  return owner.startsWith('worker:') ? 'worker' : 'supervisor';
}

function actorLabel(actor: Actor): string {
  const label = String(actor.label ?? '').trim();
  if (label) return label.slice(0, 40);
  return actor.scope === 'worker' ? tr('工人') : tr('班头');
}

/** 把内容区夹进主窗口；界面上报的坐标可能因为窗口缩小而越界 */
function fitBounds(b: unknown): Rectangle | null {
  if (!b || typeof b !== 'object') return null;
  const o = b as Record<string, unknown>;
  const x = clamp(o.x, 0, -2000, 8000);
  const y = clamp(o.y, 0, -2000, 8000);
  const width = clamp(o.width, 0, 0, 8000);
  const height = clamp(o.height, 0, 0, 8000);
  if (width < MIN_W || height < MIN_H) return null;
  return { x, y, width, height };
}

const ACTION_VERB: Record<BrowserAction, string> = {
  open: N('打开网页'),
  snapshot: N('读页面'),
  click: N('点击'),
  type: N('输入'),
  select: N('选择'),
  press: N('按键'),
  scroll: N('滚动'),
  wait: N('等待'),
  screenshot: N('截图'),
  back: N('后退'),
  forward: N('前进'),
  reload: N('刷新'),
  upload: N('上传文件'),
};

/**
 * 可能点开网页「选择文件」窗口的动作：这期间拦下系统窗口（模型操作不了它，弹出来还会挡住用户），
 * 留住网页要填的那个输入框，告诉模型接着用 upload。upload 自己点上传按钮时另外拦。
 */
const CHOOSER_ACTIONS = new Set<BrowserAction>(['click', 'press']);
/** 点开了选择文件窗口时附在结果后面 */
const CHOOSER_NOTE = () =>
  tr('（网页打开了选择文件的窗口，已经拦下，没有弹出系统窗口。要选文件就调 action=upload，paths 写文件或文件夹的路径，不用指定元素，也不用再点这个按钮）');
/** 网页用 showOpenFilePicker 要选文件，但它一打开就存下了原来的函数，钩子接不住，被协议直接拒了 */
const FSA_BLOCKED_NOTE = () =>
  tr('（网页用 showOpenFilePicker 打开了选择窗口，被拦下了；可这个页面一打开就存下了原来的函数，替它选文件的钩子接不住。先刷新页面（action=reload），再 upload）');

/**
 * 做完要告诉模型「页面变了什么」的动作。open / 后退 / 前进 / 刷新换了页面，元素编号从头算，按编号比没有意义；
 * 滚动本来就会让一批元素进出视口；snapshot / screenshot 不改页面。
 */
const DIFF_ACTIONS = new Set<BrowserAction>(['click', 'type', 'select', 'press', 'wait', 'upload']);

/** 在页面上动手的动作：要先看页面在不在出画面，决定画不画指针、鼠标事件怎么送 */
const POINTER_ACTIONS = new Set<BrowserAction>(['click', 'type', 'select', 'press', 'scroll', 'upload']);

/** 用户接手期间模型调浏览器拿到的回复：让它停下来说明进度，等用户交还 */
const TAKEOVER_REFUSAL = () =>
  tr('用户点了「我来接手」，正在自己操作这个浏览器。先别再调用 browser：告诉用户你做到哪一步了、接下来打算怎么做，等用户在浏览器面板上点「交还」并让你继续后再操作。');

export class SessionBrowserManager {
  private readonly tasks = new Map<string, TaskBrowser>();
  private readonly actions = new Map<string, SessionBrowserEvent[]>();
  private readonly hardened = new WeakSet<Session>();
  private seq = 0;
  private tabSeq = 0;
  private scene: BrowserScene = { taskId: null, visible: false, bounds: null };
  /** 主界面窗口（浏览器视图挂在它身上）；由主进程在启动时注入 */
  private mainWindowGetter: () => BrowserWindow | null = () => null;
  private wired = new WeakSet<BrowserWindow>();
  /** 内嵌浏览器视图的底色：深色主题下跟主界面一致，主题切换时由主进程更新 */
  private background = '#10161e';

  constructor(private readonly hooks: SessionBrowserHooks) {}

  /** 主题切换时更新底色，同时改掉已经打开的标签页（网页首帧前的空白区） */
  setBackgroundColor(color: string): void {
    this.background = color;
    for (const tb of this.tasks.values()) {
      for (const tab of tb.tabs.values()) {
        if (!tab.destroyed) tab.view.setBackgroundColor(color);
      }
    }
  }

  bindMainWindow(getter: () => BrowserWindow | null): void {
    this.mainWindowGetter = getter;
  }

  /** 某个会话最近的操作记录 */
  getActions(taskId: string): SessionBrowserEvent[] {
    return [...(this.actions.get(taskId) ?? [])];
  }

  has(taskId: string): boolean {
    const tb = this.tasks.get(taskId);
    return !!tb && [...tb.tabs.values()].some((t) => !t.destroyed);
  }

  /** 当前显示在面板里的会话 */
  getActive(): string | null {
    for (const tb of this.tasks.values()) for (const t of tb.tabs.values()) if (t.shown) return tb.taskId;
    return null;
  }

  // ---------------------------------------------------------------- 界面布局

  /**
   * 界面报告自己的布局：当前任务、面板是否显示、面板内容区。
   * 只有「当前任务 + 面板显示 + 有内容区 + 主窗口可见」同时成立时才显示当前标签页，否则都设成不可见。
   */
  setScene(scene: Partial<BrowserScene>): void {
    if ('taskId' in scene) this.scene.taskId = typeof scene.taskId === 'string' && scene.taskId && scene.taskId !== 'new' ? scene.taskId : null;
    if (typeof scene.visible === 'boolean') this.scene.visible = scene.visible;
    if ('bounds' in scene) this.scene.bounds = fitBounds(scene.bounds);
    this.applyScene();
  }

  getScene(): BrowserScene {
    return { ...this.scene };
  }

  refresh(): void {
    this.applyScene();
  }

  /** 只给验收/排查用 */
  debugState(): unknown {
    const main = this.mainWindowGetter();
    return {
      main: !!main && !main.isDestroyed(),
      scene: this.scene,
      tasks: [...this.tasks.values()].map((tb) => ({
        taskId: tb.taskId,
        activeTabId: tb.activeTabId,
        tabs: [...tb.tabs.values()].map((t) => {
          let bounds: Rectangle | null = null;
          let visible: boolean | null = null;
          try {
            bounds = t.view.getBounds();
            visible = t.view.getVisible();
          } catch {
            /* 视图已销毁 */
          }
          return { id: t.id, owner: t.owner, url: t.address, shown: t.shown, attached: t.attached, visible, bounds, size: t.size };
        }),
      })),
    };
  }

  // ---------------------------------------------------------------- 用户操作（地址栏 / 工具栏 / 标签栏）

  /** 地址栏回车：在用户自己的标签页里打开，不等加载完（进度和出错由状态推送告诉界面） */
  navigateInput(taskId: string, raw: string): { ok: true; url: string; tabId: string } {
    const url = normalizeAddressInput(raw);
    const kind = partitionKindOf(url);
    const tb = this.taskBrowser(taskId);
    const active = tb.activeTabId ? tb.tabs.get(tb.activeTabId) : undefined;
    // 当前标签页属于模型时另用用户自己的标签页，不打断它正在做的事。
    // 外网和本机地址用不同的分区：当前标签页分区不对时换用（或新开）对的那个；还没打开过网页的空白页直接换掉
    let tab = active && active.owner === 'user' && active.kind === kind ? active : undefined;
    if (!tab && active && active.owner === 'user' && !active.address) this.destroyTab(tb, active, '', 'user', false);
    tab ??= this.latestTab(tb, (t) => t.owner === 'user' && t.kind === kind) ?? this.createTab(tb, 'user', tr('你'), kind);
    tb.activeTabId = tab.id;
    tab.lastUsed = Date.now();
    this.applyScene();
    void this.load(tab, url).catch(() => undefined);
    this.record(taskId, { kind: 'open', taskId, url, detail: tr('打开 {p}', { p: formatAddress(url) }), sender: 'user', actor: tr('你'), tabId: tab.id, ok: true });
    this.sendState(taskId);
    return { ok: true, url, tabId: tab.id };
  }

  /** 工具栏：后退 / 前进 / 刷新 / 停止（作用于当前标签页） */
  control(taskId: string, action: 'back' | 'forward' | 'reload' | 'stop'): { ok: boolean; error?: string } {
    const tab = this.activeTab(taskId);
    if (!tab) return { ok: false, error: tr('这个会话还没有打开过网页') };
    const wc = tab.view.webContents;
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') {
      tab.error = null;
      if (wc.getURL()) wc.reload();
      else if (tab.address) void this.load(tab, tab.address).catch(() => undefined);
    } else if (action === 'stop') wc.stop();
    this.sendState(taskId);
    return { ok: true };
  }

  /** 标签栏：切换 / 关闭 / 新建 */
  tabOp(taskId: string, op: 'select' | 'close' | 'new', tabId?: string): { ok: boolean; tabId?: string; error?: string } {
    const tb = this.taskBrowser(taskId);
    if (op === 'new') {
      // 新标签页先按外网建；在地址栏输入本机地址时会换成这个会话自己的分区
      const tab = this.createTab(tb, 'user', tr('你'), 'shared');
      tb.activeTabId = tab.id;
      this.applyScene();
      this.sendState(taskId);
      return { ok: true, tabId: tab.id };
    }
    const tab = tabId ? tb.tabs.get(tabId) : undefined;
    if (!tab) return { ok: false, error: tr('没有这个标签页') };
    if (op === 'select') {
      tb.activeTabId = tab.id;
      tab.lastUsed = Date.now();
      this.applyScene();
      this.sendState(taskId);
      return { ok: true, tabId: tab.id };
    }
    this.destroyTab(tb, tab, tr('关闭了{p}标签页', { p: tab.owner === 'user' ? '' : tr(' {ownerLabel} 的', { ownerLabel: tab.ownerLabel }) }), 'user');
    this.applyScene();
    this.sendState(taskId);
    return { ok: true };
  }

  /**
   * 「我来接手」/「交还」。接手期间班头和工人的浏览器操作一律被拒，模型会停下来等用户，
   * 用户可以放心登录、过验证码、改掉模型填错的地方；正在做的那一步不打断（最多几秒）。
   */
  setTakeover(taskId: string, on: boolean): { ok: true; takeover: boolean } {
    const tb = this.taskBrowser(taskId);
    if (tb.takeover !== on) {
      tb.takeover = on;
      this.record(taskId, {
        kind: 'takeover',
        taskId,
        url: this.activeTab(taskId)?.address ?? '',
        detail: on ? tr('接手了浏览器，班头和工人先停下') : tr('把浏览器交还给了班头和工人'),
        sender: 'user',
        actor: tr('你'),
        ok: true,
      });
      this.sendState(taskId);
    }
    return { ok: true, takeover: on };
  }

  getState(taskId: string): BrowserTaskState & { ok: boolean } {
    return { ok: true, ...this.buildState(taskId) };
  }

  /** 当前标签页的画面（界面在弹窗盖住面板时用它垫底，看起来不闪） */
  async capture(
    taskId: string,
    opts: { format?: 'png' | 'jpeg' } = {},
  ): Promise<{ png: string; mime: string; url: string; title: string; loading: boolean; at: number } | null> {
    const tab = this.activeTab(taskId);
    if (!tab) return null;
    try {
      const img = await Promise.race([
        tab.view.webContents.capturePage(),
        new Promise<null>((r) => setTimeout(() => r(null), 1500)),
      ]);
      if (!img || img.isEmpty()) return null;
      const jpeg = opts.format === 'jpeg';
      return {
        png: (jpeg ? img.toJPEG(82) : img.toPNG()).toString('base64'),
        mime: jpeg ? 'image/jpeg' : 'image/png',
        url: tab.view.webContents.getURL() || tab.address,
        title: tab.title,
        loading: tab.loading,
        at: Date.now(),
      };
    } catch {
      return null;
    }
  }

  /** 关掉某个会话的整个浏览器（删除任务时调用） */
  close(taskId: string): void {
    const tb = this.tasks.get(taskId);
    this.actions.delete(taskId);
    if (!tb) return;
    for (const tab of [...tb.tabs.values()]) this.destroyTab(tb, tab, tr('已关闭这个会话的浏览器'), 'agent', false);
    this.tasks.delete(taskId);
  }

  closeAll(): void {
    for (const id of [...this.tasks.keys()]) {
      const tb = this.tasks.get(id)!;
      for (const tab of [...tb.tabs.values()]) {
        tab.destroyed = true;
        this.detach(tab);
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      }
      tb.tabs.clear();
    }
    this.tasks.clear();
  }

  // ---------------------------------------------------------------- 模型操作

  /**
   * 模型的一步浏览器操作。open 在操作者自己的标签页里打开（没有就新建）；
   * 其它动作作用于操作者自己的标签页，还没有的话作用于当前显示的标签页（用户先打开了页面，让模型看看）。
   * 做完读一遍页面，按需截图，返回给模型。
   */
  async act(req: ActRequest): Promise<ActOutcome> {
    const tb = this.taskBrowser(req.taskId);
    // 用户接手期间什么都不做（连标签页都不切），免得和用户抢页面
    if (tb.takeover) throw new BrowserActionError(TAKEOVER_REFUSAL(), 423);
    const owner = ownerKey(req.actor);
    const label = actorLabel(req.actor);
    const scope = req.actor.scope;
    const runId = req.actor.runId;
    const events: SessionBrowserEvent[] = [];
    const emit = (e: Omit<SessionBrowserEvent, 'seq' | 'ts' | 'taskId' | 'scope' | 'runId' | 'sender' | 'actor'>) => {
      const ev = this.record(req.taskId, { ...e, taskId: req.taskId, scope, ...(runId ? { runId } : {}), sender: 'agent', actor: label });
      events.push(ev);
    };

    let tab: Tab;
    // 网址不对就直接报错，别为它先建一个标签页
    const openUrl = req.action === 'open' ? normalizeHttpUrl(req.url) : '';
    if (req.action === 'open') {
      // 外网网站和本机地址用不同的分区（外网共用登录态），所以按网址挑这个操作者对应分区的标签页
      const kind = partitionKindOf(openUrl);
      tab = this.latestTab(tb, (t) => t.owner === owner && t.kind === kind) ?? this.createTab(tb, owner, label, kind);
    } else {
      const own = this.latestTab(tb, (t) => t.owner === owner);
      const active = tb.activeTabId ? tb.tabs.get(tb.activeTabId) : undefined;
      if (own) tab = own;
      else if (tb.ownersSeen.has(owner)) {
        throw new BrowserActionError(tr('你之前用的标签页已经被关掉了。需要的话先用 action=open 重新打开网页。'), 409);
      } else if (active) tab = active;
      else throw new BrowserActionError(tr('这个会话还没有打开网页，先用 action=open 和 url 打开一个页面。'), 409);
    }
    tb.ownersSeen.add(owner);
    tab.lastUsed = Date.now();
    // 只有调用方给了名字才更新（同一个工人后面的请求没带名字时，别把「工人·标题」改回「工人」）
    if (tab.owner === owner && req.actor.label) tab.ownerLabel = label;

    const what = this.describeRequest(req);
    const intent = req.intent?.trim() || undefined;
    tb.activity.set(tab.id, { tabId: tab.id, actor: label, action: req.action, detail: what, ...(intent ? { intent } : {}), startedAt: Date.now() });
    // 跟着模型：面板显示它正在操作的标签页，用户看得到每一步，截图也能直接拍到画面
    tb.activeTabId = tab.id;
    this.applyScene();
    if (req.action === 'open') {
      // 打开网页时请界面展开这个会话的浏览器面板（不切换会话）
      try {
        this.hooks.agentOpened?.(req.taskId);
      } catch {
        /* 界面不在就不管 */
      }
    }
    this.sendState(req.taskId);

    const d = tab.driver;
    // 面板显示着这个标签页、页面也真在出画面（两帧内有回音）时，鼠标事件用协议发真实的，页面上画指针和这一步要干什么；
    // 否则（面板收起、在看别的任务、窗口最小化或缩到托盘）真实鼠标事件送不进去，改用页面脚本模拟，指针也不画
    const live = tab.shown && POINTER_ACTIONS.has(req.action) ? await d.rendering() : false;
    const show: ShowOptions = { animate: live, caption: intent ?? what, input: live ? 'cdp' : 'script' };
    try {
      // 先记下操作前的页面，做完对比出「变了什么」交给模型核对
      const before: PageSnapshot | null = DIFF_ACTIONS.has(req.action) ? await d.snapshot().catch(() => null) : null;
      let message = '';
      const intercept = CHOOSER_ACTIONS.has(req.action);
      if (intercept) await d.startChooserIntercept();
      let caught: ChooserCatch = { count: 0, accept: '', blocked: 0 };
      try {
        switch (req.action) {
          case 'open': {
            const url = openUrl;
            await this.load(tab, url);
            const extra = clamp(req.waitMs, 0, 0, MAX_WAIT_MS);
            if (extra > 0) await new Promise((r) => setTimeout(r, extra));
            await d.settle({ maxMs: 2500 });
            message = tab.error ? tr('打开 {url} 失败：{description}（{code}）', { url, description: tab.error.description, code: tab.error.code }) : tr('打开了 {p}', { p: formatAddress(tab.view.webContents.getURL() || url) });
            if (tab.error) throw new BrowserActionError(message, 502);
            break;
          }
          case 'snapshot':
            message = tr('读了一遍页面');
            break;
          case 'click':
            message = await d.click(req.target ?? null, {
              ...(req.x !== undefined ? { x: req.x } : {}),
              ...(req.y !== undefined ? { y: req.y } : {}),
              double: req.double === true,
              force: req.force === true,
              ...show,
            });
            await d.settle();
            break;
          case 'type':
            message = await d.type(req.target ?? null, String(req.text ?? ''), { clear: req.clear !== false, submit: req.submit === true, ...show });
            await d.settle();
            break;
          case 'select': {
            if (!req.target) throw new BrowserActionError(tr('select 要指定下拉框：传 ref、label 或 selector'));
            message = await d.selectOption(req.target, String(req.value ?? req.text ?? ''), show);
            await d.settle();
            break;
          }
          case 'press':
            message = await d.press(String(req.key ?? ''), show);
            await d.settle();
            break;
          case 'upload':
            // 给了 x / y（没给元素）就点那个位置：截图上看得到的跨域 iframe 里的上传按钮也能点
            message = await d.upload(req.target ?? null, req.paths ?? [], {
              ...show,
              ...(!req.target && req.x !== undefined && req.y !== undefined ? { at: { x: req.x, y: req.y } } : {}),
            });
            await d.settle();
            break;
          case 'scroll': {
            const viewport = await this.viewportOf(tab);
            message = await d.scroll({ target: req.target ?? null, ...(req.direction ? { direction: req.direction } : {}), ...(req.amount !== undefined ? { amount: req.amount } : {}), viewport, ...show });
            break;
          }
          case 'wait':
            message = await d.waitFor({
              ...(req.ms !== undefined ? { ms: req.ms } : {}),
              ...(req.waitText ? { text: req.waitText } : {}),
              ...(req.waitSelector ? { selector: req.waitSelector } : {}),
              ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            });
            break;
          case 'screenshot':
            message = tr('截了一张图');
            break;
          case 'back':
          case 'forward':
          case 'reload': {
            const wc = tab.view.webContents;
            const h = wc.navigationHistory;
            if (req.action === 'back') {
              if (!h.canGoBack()) throw new BrowserActionError(tr('已经是第一页，没法后退'));
              h.goBack();
            } else if (req.action === 'forward') {
              if (!h.canGoForward()) throw new BrowserActionError(tr('后面没有页面，没法前进'));
              h.goForward();
            } else {
              tab.error = null;
              wc.reload();
            }
            await d.settle({ maxMs: 2500 });
            message = tr('{p}到 {p1}', { p: tr(ACTION_VERB[req.action]), p1: formatAddress(wc.getURL()) });
            break;
          }
        }
      } finally {
        // 点完就关掉拦截（出错也关），用户自己点上传按钮时照常弹窗口
        if (intercept) caught = await d.stopChooserIntercept(true);
      }
      if (caught.count > 0) message += CHOOSER_NOTE() + (caught.accept ? tr('（只收 {accept}）', { accept: caught.accept }) : '');
      else if (caught.blocked > 0) message += FSA_BLOCKED_NOTE();

      const snap = await d.snapshot();
      tab.title = snap.title || tab.title;
      const changes = before
        ? formatChanges(
            diffSnapshots(before, snap, req.action, {
              message,
              ...(req.action === 'type' ? { typed: String(req.text ?? '') } : {}),
              ...(caught.count + caught.blocked > 0 ? { chooser: true } : {}),
            }),
          )
        : '';
      const wantShot = req.screenshot ?? (req.action === 'open' || req.action === 'screenshot');
      let shot: Shot | undefined;
      let shotError: string | undefined;
      let shotNote: string | undefined;
      if (wantShot) {
        try {
          const got = await this.shoot(tab, req, snap.viewport);
          shot = got.shot;
          shotNote = got.note;
        } catch (e) {
          shotError = (e as Error).message;
        }
      }
      emit({ kind: req.action === 'open' ? 'loaded' : req.action, url: snap.url, title: snap.title, detail: message, tabId: tab.id, ok: true, ...(intent ? { intent } : {}) });
      return {
        ok: true,
        action: req.action,
        tabId: tab.id,
        tabOwner: tab.ownerLabel,
        url: snap.url,
        title: snap.title,
        message,
        page: formatSnapshot(snap),
        changes,
        viewport: snap.viewport,
        ...(shot ? { shot } : {}),
        ...(shotNote ? { shotNote } : {}),
        ...(shotError ? { shotError } : {}),
        actions: events,
      };
    } catch (e) {
      const err = e instanceof BrowserActionError ? e : new BrowserActionError((e as Error).message, (e as { status?: number }).status ?? 500);
      emit({
        kind: req.action === 'open' ? 'error' : req.action,
        url: tab.view.webContents.isDestroyed() ? tab.address : tab.view.webContents.getURL() || tab.address,
        detail: tr('{what}失败：{message}', { what, message: err.message }),
        tabId: tab.id,
        ok: false,
        ...(intent ? { intent } : {}),
      });
      throw Object.assign(err, { actions: events });
    } finally {
      tb.activity.delete(tab.id);
      this.sendState(req.taskId);
    }
  }

  /**
   * 审查页面：在操作者的标签页里打开给用户看，测量放在同分区的隐藏窗口里做。
   * 视口尺寸由参数决定，不受界面有没有显示浏览器、窗口有没有最小化影响。
   */
  async inspect(
    taskId: string,
    opts: { url: string; width?: number; height?: number; waitMs?: number; script: string; actor?: Actor },
  ): Promise<AuditOutcomeInSession> {
    const url = normalizeHttpUrl(opts.url);
    const width = clamp(opts.width, 1280, 320, 2400);
    const height = clamp(opts.height, 900, 240, 2400);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const actor = opts.actor ?? { scope: 'supervisor' };
    const tb = this.taskBrowser(taskId);
    // 用户接手期间不碰面板上的标签页（不切换、不跳转），只在隐藏窗口里量
    if (!tb.takeover) await this.showInspected(tb, actor, url);

    const win = new BrowserWindow({
      show: false,
      width,
      height,
      webPreferences: {
        // 跟这个网址在标签页里用的分区一致：Cookie / 登录态一样
        partition: partitionOf(taskId, partitionKindOf(url)),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });
    let consoleErrors = 0;
    let loadError = '';
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev, target) => {
      try {
        const u = new URL(target);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') ev.preventDefault();
      } catch {
        ev.preventDefault();
      }
    });
    wc.on('console-message', (...args: unknown[]) => {
      const second = args[1] as unknown;
      const level = typeof second === 'object' && second !== null ? (second as { level?: unknown }).level : second;
      const isError = level === 3 || level === 'error' || String(level).toLowerCase() === 'error';
      if (isError) consoleErrors += 1;
    });
    const onFail = (_ev: unknown, code: number, desc: string, _u: string, isMainFrame: boolean) => {
      if (!isMainFrame || code === -3) return;
      loadError = `${code} ${desc}`;
    };
    wc.on('did-fail-load', onFail);
    try {
      // 内容区必须正好是要求的尺寸，不能把窗口边框算进去
      win.setContentSize(width, height);
      let loadTimer: NodeJS.Timeout | null = null;
      await Promise.race([
        win.loadURL(url),
        new Promise<never>((_res, rej) => {
          loadTimer = setTimeout(() => rej(new Error(tr('页面加载超时（60 秒）'))), 60_000);
        }),
      ]).finally(() => {
        if (loadTimer) clearTimeout(loadTimer);
      });
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const raw = (await wc.executeJavaScript(opts.script)) as Partial<AuditOutcomeInSession> | undefined;
      const issues = Array.isArray(raw?.issues) ? [...raw.issues] : [];
      const counts = raw?.counts ?? { elements: 0, clickable: 0, textLen: 0, viewport: width };
      if (!Array.isArray(raw?.issues)) {
        issues.push({ kind: 'audit-failed', detail: tr('审查脚本没有返回结果（页面可能崩溃或还没渲染），这次审查不算通过') });
      }
      if (loadError) issues.push({ kind: 'load-failed', detail: tr('页面没打开成功：{loadError}', { loadError }) });
      return {
        url: wc.getURL() || url,
        title: String(raw?.title ?? wc.getTitle()),
        ok: issues.length === 0,
        issues,
        counts,
        consoleErrors,
      };
    } finally {
      wc.removeListener('did-fail-load', onFail);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  /** 审查的页面也在操作者的标签页里打开给用户看；可见标签页打不开不影响审查结果 */
  private async showInspected(tb: TaskBrowser, actor: Actor, url: string): Promise<void> {
    const taskId = tb.taskId;
    const owner = ownerKey(actor);
    const label = actorLabel(actor);
    const kind = partitionKindOf(url);
    const tab = this.latestTab(tb, (t) => t.owner === owner && t.kind === kind) ?? this.createTab(tb, owner, label, kind);
    tb.ownersSeen.add(owner);
    tb.activeTabId = tab.id;
    this.applyScene();
    try {
      this.hooks.agentOpened?.(taskId);
    } catch {
      /* 忽略 */
    }
    try {
      await this.load(tab, url);
      this.record(taskId, {
        kind: 'loaded',
        taskId,
        url: tab.address || url,
        detail: tr('审查页面：{p}', { p: formatAddress(tab.address || url) }),
        sender: 'agent',
        actor: label,
        scope: actor.scope,
        ...(actor.runId ? { runId: actor.runId } : {}),
        tabId: tab.id,
        ok: true,
      });
    } catch {
      /* 可见标签页只是给用户看的，审查用隐藏窗口 */
    }
  }

  // ---------------------------------------------------------------- 截图

  /**
   * 给模型截图。实测没显示在界面上的视图 Chromium 不出画面，截图要么是空图要么一直等不到，所以：
   *   * 标签页显示在面板上：直接截（指定 width/height 时临时模拟视口再截，页面状态不丢）；
   *   * 没显示（面板收着、用户在看别的会话、窗口缩到托盘、弹窗盖着）：在同分区的隐藏窗口里按当前地址重新打开再截，
   *     并告诉模型这张图不含刚才在页面里做的输入。点击、输入、读页面不受影响，照常在原标签页里做。
   */
  private async shoot(tab: Tab, req: ActRequest, viewport: { width: number; height: number }): Promise<{ shot: Shot; note?: string }> {
    const size = req.width || req.height ? { width: req.width ?? viewport.width, height: req.height ?? viewport.height } : undefined;
    // 模型刚打开网页时界面可能正在展开面板，等它贴上来
    if (!tab.shown && this.scene.taskId === tab.taskId) await this.waitShown(tab, 900);
    if (tab.shown) {
      await new Promise((r) => setTimeout(r, 80)); // 刚显示出来要等一帧画面
      if (size) return { shot: await tab.driver.captureCdp(size) };
      try {
        return { shot: await tab.driver.captureShown(viewport.width) };
      } catch {
        return { shot: await tab.driver.captureCdp(undefined, 4_000) };
      }
    }
    const url = tab.view.webContents.isDestroyed() ? tab.address : tab.view.webContents.getURL() || tab.address;
    const shot = await this.shootDetached(tab.partition, url, size ?? tab.size);
    return {
      shot,
      note: tr('浏览器面板上当时没有显示这个标签页，这张图是在后台按当前地址重新打开拍的：刚才在页面里输入、展开的内容不会出现在图里，页面状态以页面摘要为准。'),
    };
  }

  private async waitShown(tab: Tab, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!tab.shown && !tab.destroyed && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  /** 在和标签页同一个分区的隐藏窗口里按地址重新打开再拍（登录态一样） */
  private async shootDetached(partition: string, url: string, size: { width: number; height: number }): Promise<Shot> {
    if (!/^https?:\/\//i.test(url)) throw new BrowserActionError(tr('这个标签页还没有打开网页，没法截图'), 409);
    const width = clamp(size.width, DEFAULT_SIZE.width, 320, 2400);
    const height = clamp(size.height, DEFAULT_SIZE.height, 240, 2400);
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      webPreferences: {
        partition,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev, target) => {
      if (!/^https?:\/\//i.test(target)) ev.preventDefault();
    });
    try {
      win.setContentSize(width, height);
      let timer: NodeJS.Timeout | null = null;
      await Promise.race([
        win.loadURL(url).catch(() => undefined),
        new Promise<void>((r) => {
          timer = setTimeout(r, LOAD_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      await new Promise((r) => setTimeout(r, 800));
      const img = await Promise.race([wc.capturePage(), new Promise<null>((r) => setTimeout(() => r(null), 5_000))]);
      if (!img || img.isEmpty()) throw new BrowserActionError(tr('后台截图失败：页面没有画出来'), 502);
      return encode(img, width);
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  // ---------------------------------------------------------------- 内部

  private describeRequest(req: ActRequest): string {
    const verb = tr(ACTION_VERB[req.action]);
    const t = req.target;
    const target = t ? (t.ref !== undefined ? `[${t.ref}]` : t.label ? tr('「{label}」', { label: t.label }) : t.selector ?? '') : '';
    switch (req.action) {
      case 'open':
        return `${verb} ${formatAddress(String(req.url ?? ''))}`;
      case 'type':
        return `${verb}${target ? ` ${target}` : ''}`;
      case 'press':
        return `${verb} ${String(req.key ?? '')}`;
      case 'upload': {
        // 操作记录里写上选了哪些文件（只写文件名）
        const list = req.paths ?? [];
        const names = list.slice(0, 3).map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p).join(tr('、')) + (list.length > 3 ? '…' : '');
        const at = !target && req.x !== undefined && req.y !== undefined ? `(${Math.round(req.x)}, ${Math.round(req.y)})` : '';
        const head = target || at ? `${verb} ${target || at}` : verb;
        return names ? tr('{head}：{names}', { head, names }) : head;
      }
      case 'scroll':
        return target ? tr('滚到 {target}', { target }) : `${verb}${req.direction ? ` ${req.direction}` : ''}`;
      case 'wait':
        return req.waitText ? tr('等「{waitText}」出现', { waitText: req.waitText }) : req.waitSelector ? tr('等 {waitSelector} 出现', { waitSelector: req.waitSelector }) : verb;
      default:
        return target ? `${verb} ${target}` : verb;
    }
  }

  private async viewportOf(tab: Tab): Promise<{ width: number; height: number }> {
    const v = await tab.driver.iso<[number, number]>('[innerWidth, innerHeight]', 3000).catch(() => null);
    if (Array.isArray(v) && v[0] > 0 && v[1] > 0) return { width: v[0], height: v[1] };
    return tab.shown && this.scene.bounds ? { width: this.scene.bounds.width, height: this.scene.bounds.height } : tab.size;
  }

  private taskBrowser(taskId: string): TaskBrowser {
    partitionName(taskId);
    let tb = this.tasks.get(taskId);
    if (!tb) {
      tb = { taskId, tabs: new Map(), activeTabId: null, activity: new Map(), ownersSeen: new Set(), takeover: false };
      this.tasks.set(taskId, tb);
    }
    return tb;
  }

  private activeTab(taskId: string): Tab | undefined {
    const tb = this.tasks.get(taskId);
    if (!tb || !tb.activeTabId) return undefined;
    const t = tb.tabs.get(tb.activeTabId);
    return t && !t.destroyed && !t.view.webContents.isDestroyed() ? t : undefined;
  }

  private latestTab(tb: TaskBrowser, pick: (t: Tab) => boolean): Tab | undefined {
    let best: Tab | undefined;
    for (const t of tb.tabs.values()) {
      if (t.destroyed || t.view.webContents.isDestroyed() || !pick(t)) continue;
      if (!best || t.lastUsed > best.lastUsed) best = t;
    }
    return best;
  }

  private harden(ses: Session): void {
    if (this.hardened.has(ses)) return;
    this.hardened.add(ses);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  }

  /** 控制常驻标签页数量：每个会话最多 6 个，全局最多 12 个，超出时回收最久没用、没在干活的 */
  private makeRoom(tb: TaskBrowser): void {
    const evictable = (t: Tab, owner: TaskBrowser) => !owner.activity.has(t.id) && !t.shown && owner.activeTabId !== t.id;
    if (tb.tabs.size >= MAX_TABS_PER_TASK) {
      const victim = [...tb.tabs.values()].filter((t) => evictable(t, tb)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!victim) throw new BrowserActionError(tr('这个会话已经开了 {MAX_TABS_PER_TASK} 个标签页，而且都在用，先关掉一个', { MAX_TABS_PER_TASK }), 429);
      this.destroyTab(tb, victim, tr('标签页太多，关掉了最久没用的一个'), 'agent');
    }
    let live = 0;
    for (const x of this.tasks.values()) live += x.tabs.size;
    while (live >= MAX_LIVE_TABS) {
      // 别的会话里没在干活、也没显示的标签页都可以回收（包括它们的当前标签页）
      let victim: { tb: TaskBrowser; tab: Tab } | null = null;
      for (const x of this.tasks.values()) {
        if (x === tb || x.taskId === this.scene.taskId) continue;
        for (const t of x.tabs.values()) {
          if (x.activity.has(t.id) || t.shown) continue;
          if (!victim || t.lastUsed < victim.tab.lastUsed) victim = { tb: x, tab: t };
        }
      }
      if (!victim) break;
      this.destroyTab(victim.tb, victim.tab, tr('长时间没用，已释放这个标签页的内存'), 'agent');
      live -= 1;
    }
  }

  private createTab(tb: TaskBrowser, owner: string, label: string, kind: PartitionKind): Tab {
    this.makeRoom(tb);
    const partition = partitionOf(tb.taskId, kind);
    const view = new WebContentsView({
      webPreferences: {
        partition,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        // 不显示时也要照常跑定时器和动画，模型才能在后台操作
        backgroundThrottling: false,
      },
    });
    // 跟主界面底色一致：网页首帧画出来之前就是这个色，不会闪一块白
    view.setBackgroundColor(this.background);
    view.setVisible(false);
    const wc = view.webContents;
    this.harden(wc.session);
    const lastBounds = this.scene.bounds;
    const tab: Tab = {
      id: `tab_${++this.tabSeq}`,
      taskId: tb.taskId,
      owner,
      ownerLabel: label,
      kind,
      partition,
      view,
      driver: new TabDriver(wc),
      address: '',
      title: '',
      loading: false,
      error: null,
      destroyed: false,
      lastUsed: Date.now(),
      attached: false,
      shown: false,
      size: lastBounds ? { width: lastBounds.width, height: lastBounds.height } : { ...DEFAULT_SIZE },
    };
    tb.tabs.set(tab.id, tab);
    if (!tb.activeTabId) tb.activeTabId = tab.id;

    const taskId = tb.taskId;
    // 页面要开新窗口（target=_blank、window.open）：在当前标签页打开，用户和模型都不会跟丢
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        setImmediate(() => {
          if (!tab.destroyed && !wc.isDestroyed()) void this.load(tab, url).catch(() => undefined);
        });
      }
      return { action: 'deny' };
    });
    wc.on('will-navigate', (ev, target) => {
      if (!/^https?:\/\//i.test(target)) ev.preventDefault();
    });
    wc.on('did-start-loading', () => {
      tab.loading = true;
      this.sendState(taskId);
    });
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) tab.error = null;
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      tab.address = wc.getURL() || tab.address;
      tab.title = wc.getTitle() || tab.title;
      this.sendState(taskId);
    });
    wc.on('did-fail-load', (_ev, code, desc, validatedURL, isMainFrame) => {
      // -3 是「被中止」，通常是页面重定向，不算失败
      if (!isMainFrame || code === -3) return;
      tab.loading = false;
      tab.error = { code, description: desc || tr('加载失败'), url: validatedURL || tab.address };
      this.sendState(taskId);
    });
    wc.on('did-navigate', (_ev, url) => {
      tab.address = url;
      // 换了渲染进程的跨站跳转可能丢掉视口模拟：没显示的标签页补一次，免得页面按 0 宽度排版
      if (!tab.shown) void tab.driver.reapplyEmulation().catch(() => undefined);
      this.sendState(taskId);
    });
    wc.on('did-navigate-in-page', (_ev, url, isMainFrame) => {
      if (!isMainFrame) return;
      tab.address = url;
      this.sendState(taskId);
    });
    wc.on('page-title-updated', (_ev, title) => {
      tab.title = title;
      this.sendState(taskId);
    });
    wc.on('render-process-gone', (_ev, details) => {
      tab.loading = false;
      tab.error = { code: -1, description: tr('页面进程退出了（{reason}），点刷新重新加载', { reason: details.reason }), url: tab.address };
      this.sendState(taskId);
    });

    this.attach(tab);
    void tab.driver.setEmulation(tab.size).catch(() => undefined);
    this.record(taskId, {
      kind: 'tab',
      taskId,
      url: '',
      detail: owner === 'user' ? tr('新建了标签页') : tr('给{label}开了一个标签页', { label }),
      sender: owner === 'user' ? 'user' : 'agent',
      actor: label,
      tabId: tab.id,
      ok: true,
    });
    return tab;
  }

  private attach(tab: Tab): void {
    if (tab.attached || tab.destroyed) return;
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return;
    try {
      main.contentView.addChildView(tab.view);
      tab.attached = true;
      // 先给一个不挡界面的位置；真正显示时再贴到面板上
      const b = this.scene.bounds ?? { x: 0, y: 0, width: tab.size.width, height: tab.size.height };
      tab.view.setBounds({ x: b.x, y: b.y, width: Math.max(MIN_W, b.width), height: Math.max(MIN_H, b.height) });
    } catch {
      /* 主窗口还没就绪，下次 applyScene 再挂 */
    }
  }

  private detach(tab: Tab): void {
    if (!tab.attached) return;
    const main = this.mainWindowGetter();
    tab.attached = false;
    if (!main || main.isDestroyed()) return;
    try {
      main.contentView.removeChildView(tab.view);
    } catch {
      /* 已经摘下来了 */
    }
  }

  /**
   * 标签页刚贴到面板上、或者面板换了大小：过一会儿核对页面真的按面板的宽高排版，不对就再清一次视口模拟。
   * Chromium 会在我们不知道的时候把清掉的模拟放回来（见 TabDriver.cdpShot），那样页面按旧宽度排，面板里只看得到一半。
   */
  private checkLayoutSoon(tab: Tab, bounds: Rectangle): void {
    if (tab.layoutTimer) clearTimeout(tab.layoutTimer);
    const { width, height } = bounds;
    tab.layoutTimer = setTimeout(() => {
      tab.layoutTimer = undefined;
      if (tab.destroyed || !tab.shown) return;
      void tab.driver.checkShownLayout(width, height).catch(() => undefined);
    }, 600);
    tab.layoutTimer.unref?.();
  }

  /** 按当前场景显示 / 隐藏各标签页。任何一步出错都降级为「不显示」，不让界面崩。 */
  private applyScene(): void {
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return;
    this.wireMain(main);
    const mainVisible = main.isVisible() && !main.isMinimized();
    const sceneTask = this.scene.taskId ? this.tasks.get(this.scene.taskId) : undefined;
    const bounds = this.scene.bounds;
    const want = mainVisible && this.scene.visible && bounds && sceneTask?.activeTabId ? sceneTask.tabs.get(sceneTask.activeTabId) : undefined;
    const changed = new Set<string>();

    for (const tb of this.tasks.values()) {
      for (const tab of tb.tabs.values()) {
        if (tab.destroyed) continue;
        this.attach(tab);
        if (!tab.attached) continue;
        if (tab === want && bounds) {
          try {
            if (!tab.shown) main.contentView.addChildView(tab.view); // 再加一次 = 放到最上层
            tab.view.setBounds(bounds);
            tab.view.setVisible(true);
          } catch {
            continue;
          }
          tab.size = { width: bounds.width, height: bounds.height };
          if (!tab.shown) changed.add(tb.taskId);
          tab.shown = true;
          // 先贴好真实尺寸再清掉视口模拟，避免页面先按 0 宽度排一遍把滚动位置弄丢
          void tab.driver.setEmulation(null).catch(() => undefined);
          this.checkLayoutSoon(tab, bounds);
        } else {
          if (tab.shown) {
            try {
              tab.view.setVisible(false);
            } catch {
              /* 忽略 */
            }
            tab.shown = false;
            changed.add(tb.taskId);
          }
          void tab.driver.setEmulation(tab.size).catch(() => undefined);
        }
      }
    }
    for (const id of changed) this.sendState(id);
  }

  /** 主窗口最小化、隐藏到托盘 / 恢复时重新安排：这期间标签页不显示，用视口模拟保持可操作 */
  private wireMain(main: BrowserWindow): void {
    if (this.wired.has(main)) return;
    this.wired.add(main);
    const again = () => this.applyScene();
    main.on('show', again);
    main.on('hide', again);
    main.on('minimize', again);
    main.on('restore', again);
  }

  private record(taskId: string, e: Omit<SessionBrowserEvent, 'seq' | 'ts'>): SessionBrowserEvent {
    const ev: SessionBrowserEvent = { ...e, seq: ++this.seq, ts: Date.now() };
    const list = this.actions.get(taskId) ?? [];
    list.push(ev);
    if (list.length > MAX_ACTIONS) list.splice(0, list.length - MAX_ACTIONS);
    this.actions.set(taskId, list);
    try {
      this.hooks.onEvent(ev);
    } catch {
      /* 主进程回调不应该影响模型流程 */
    }
    return ev;
  }

  /** 加载网址：最多等 30 秒；超时但页面已经出来了就算打开，页面自己跳转（ERR_ABORTED）也算成功 */
  private async load(tab: Tab, url: string): Promise<void> {
    const wc = tab.view.webContents;
    if (tab.destroyed || wc.isDestroyed()) throw new BrowserActionError(tr('标签页已经关掉了'), 409);
    tab.error = null;
    tab.loading = true;
    tab.address = url;
    this.sendState(tab.taskId);
    const p = wc.loadURL(url);
    p.catch(() => undefined);
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        p,
        new Promise<never>((_r, rej) => {
          timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { timeout: true })), LOAD_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      const now = wc.isDestroyed() ? '' : wc.getURL();
      // tab.error 由 did-fail-load 在等待期间写入，这里重新读一次
      const failed = tab.error as BrowserTaskState['error'];
      if ((err as { timeout?: boolean }).timeout) {
        if (now && /^https?:\/\//i.test(now)) return; // 还在加载图片等资源，页面本身已经可以用了
        throw new BrowserActionError(tr('页面 {Math} 秒还没打开', { Math: Math.round(LOAD_TIMEOUT_MS / 1000) }), 504);
      }
      if (now && now !== url && /^https?:\/\//i.test(now) && !failed) {
        tab.address = now;
        return;
      }
      if (failed) throw new BrowserActionError(tr('打不开：{description}（{code}）', { description: failed.description, code: failed.code }), 502);
      throw new BrowserActionError(tr('打不开：{message}', { message: (err as Error).message }), 502);
    } finally {
      if (timer) clearTimeout(timer);
      if (!wc.isDestroyed() && !wc.isLoading()) tab.loading = false;
      this.sendState(tab.taskId);
    }
  }

  private buildState(taskId: string): BrowserTaskState {
    const tb = this.tasks.get(taskId);
    const tabs: BrowserTabInfo[] = [];
    if (tb) {
      for (const t of tb.tabs.values()) {
        if (t.destroyed) continue;
        const alive = !t.view.webContents.isDestroyed();
        tabs.push({
          id: t.id,
          title: t.title,
          url: alive ? t.view.webContents.getURL() || t.address : t.address,
          loading: t.loading,
          owner: ownerKind(t.owner),
          ownerLabel: t.ownerLabel,
          busy: tb.activity.has(t.id),
          shared: t.kind === 'shared',
        });
      }
    }
    const active = tb?.activeTabId ? tb.tabs.get(tb.activeTabId) : undefined;
    let canGoBack = false;
    let canGoForward = false;
    if (active && !active.view.webContents.isDestroyed()) {
      try {
        canGoBack = active.view.webContents.navigationHistory.canGoBack();
        canGoForward = active.view.webContents.navigationHistory.canGoForward();
      } catch {
        /* 导航历史还没就绪 */
      }
    }
    const info = active ? tabs.find((t) => t.id === active.id) : undefined;
    return {
      taskId,
      open: tabs.length > 0,
      shown: !!active?.shown,
      tabs,
      activeTabId: active?.id ?? null,
      url: info?.url ?? '',
      title: info?.title ?? '',
      loading: info?.loading ?? false,
      canGoBack,
      canGoForward,
      error: active?.error ?? null,
      agent: active ? tb?.activity.get(active.id) ?? null : null,
      takeover: tb?.takeover ?? false,
    };
  }

  /** 告诉主界面某个会话的浏览器状态变了 */
  private sendState(taskId: string): void {
    const state = this.buildState(taskId);
    try {
      this.hooks.onState?.(state);
    } catch {
      /* 忽略 */
    }
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return;
    try {
      main.webContents.send('browser:state', state);
    } catch {
      /* 主界面还没就绪 */
    }
  }

  private destroyTab(tb: TaskBrowser, tab: Tab, detail: string, sender: 'agent' | 'user', notify = true): void {
    tab.destroyed = true;
    tb.tabs.delete(tab.id);
    tb.activity.delete(tab.id);
    if (tb.activeTabId === tab.id) {
      const next = this.latestTab(tb, () => true);
      tb.activeTabId = next?.id ?? null;
    }
    this.detach(tab);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    if (notify) {
      this.record(tb.taskId, {
        kind: 'closed',
        taskId: tb.taskId,
        url: tab.address,
        detail,
        sender,
        actor: sender === 'user' ? tr('你') : tab.ownerLabel,
        tabId: tab.id,
        ok: true,
      });
    }
  }
}

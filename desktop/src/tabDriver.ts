// 一个标签页的操作手：通过 DevTools 协议（webContents.debugger）发真实的鼠标、键盘事件，
// 在隔离环境里读页面。用 DevTools 协议而不是 sendInputEvent：后者要求网页拿到系统焦点，
// 会把用户正在打字的输入框焦点抢走；协议事件直接进页面，不碰系统焦点。
import type { WebContents } from 'electron';
import { nativeImage } from 'electron';
import { readdirSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import {
  CLEAR_MARKS_SCRIPT,
  FILE_PICKER_HOOK_SCRIPT,
  FRAME_PROBE_SCRIPT,
  MAX_UPLOAD_FILES,
  MUTATION_COUNT_SCRIPT,
  RESTORE_POINTER_SCRIPT,
  SCROLL_POS_SCRIPT,
  clearFileMarkScript,
  fileInputScript,
  filePickerCall,
  findMarkedFileInput,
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

/** 网页上的文件输入框：单选 / 多选、选不选文件夹、收什么类型 */
export interface FileInputInfo {
  ref?: number;
  desc?: string;
  multiple: boolean;
  directory: boolean;
  accept: string;
  hidden?: boolean;
  /** 能找到它的选择器（有 id 或 name 时）：跨域 iframe 里的输入框没有编号，靠它指定 */
  sel?: string;
}

/** 要交给网页的一项：文件还是文件夹 */
export interface UploadItem {
  path: string;
  dir: boolean;
  /** 文件夹里的文件（含子文件夹里的）：本机路径，和网页上看到的相对路径「文件夹名/子文件夹/文件名」 */
  entries?: Array<{ path: string; rel: string }>;
}

/** 选文件夹时里面最多多少个文件：选错成项目根目录（带 node_modules）时别把几万个文件塞给网页 */
export const MAX_FOLDER_FILES = 5000;

/**
 * 列出文件夹里的文件（含子文件夹里的），列到 limit 个以上就停。rel 是网页上看到的相对路径「文件夹名/子文件夹/文件名」。
 * 标签页不出画面时浏览器不去列文件夹（实测填进去一直是 0 个），这时和 showDirectoryPicker 都用这里列出来的。
 */
function listFiles(dir: string, limit: number): Array<{ path: string; rel: string }> {
  const out: Array<{ path: string; rel: string }> = [];
  const stack: Array<[string, string]> = [[dir, path.basename(dir)]];
  while (stack.length) {
    const [d, rel] = stack.pop()!;
    let list: Dirent[];
    try {
      list = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      if (e.isDirectory()) stack.push([path.join(d, e.name), `${rel}/${e.name}`]);
      else if (e.isFile()) {
        out.push({ path: path.join(d, e.name), rel: `${rel}/${e.name}` });
        if (out.length > limit) return out;
      }
    }
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** 把临时多选输入框里的文件整体交给目标输入框，补上相对路径，派发 input / change（和用户选完一样） */
const MOVE_FILES_FN =
  'function (temp, rels) { const dt = new DataTransfer(); const list = temp.files; for (let i = 0; i < list.length; i++) dt.items.add(list[i]); this.files = dt.files; const got = this.files; for (let i = 0; i < got.length; i++) { try { Object.defineProperty(got[i], "webkitRelativePath", { value: rels[i] || got[i].name, configurable: true }); } catch (e) {} } this.dispatchEvent(new Event("input", { bubbles: true, composed: true })); this.dispatchEvent(new Event("change", { bubbles: true })); return got.length; }';

/**
 * 要上传的路径：绝对路径、存在；记下是文件还是文件夹。文件夹不能是空的，也不能大得离谱。
 * 能传哪些地方的文件由服务端按任务的工作目录和权限模式核对过，这里只管文件本身。
 */
export function checkUploadPaths(paths: unknown): UploadItem[] {
  if (!Array.isArray(paths) || paths.length === 0) throw new BrowserActionError(tr('upload 要传 paths：要选的文件或文件夹的路径'));
  if (paths.length > MAX_UPLOAD_FILES) throw new BrowserActionError(tr('一次最多选 {n} 个文件', { n: MAX_UPLOAD_FILES }));
  return paths.map((p: unknown) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new BrowserActionError(tr('上传的路径要是绝对路径：{p}', { p: String(p) }));
    let st;
    try {
      st = statSync(p);
    } catch {
      throw new BrowserActionError(tr('找不到要上传的文件：{p}', { p }), 404);
    }
    if (!st.isDirectory()) return { path: p, dir: false };
    const entries = listFiles(p, MAX_FOLDER_FILES);
    if (entries.length === 0) throw new BrowserActionError(tr('文件夹 {p} 是空的，网页收不到文件', { p }));
    if (entries.length > MAX_FOLDER_FILES) throw new BrowserActionError(tr('文件夹 {p} 里的文件超过 {n} 个，太多了，换一个小一点的文件夹', { p, n: MAX_FOLDER_FILES }));
    return { path: p, dir: true, entries };
  });
}

/** 选的东西和输入框对不对得上：选文件夹的只收一个文件夹，普通的只收文件，单选的只收一个 */
export function checkUploadFits(input: Pick<FileInputInfo, 'multiple' | 'directory'>, files: UploadItem[]): void {
  if (input.directory) {
    if (files.length !== 1 || !files[0].dir) throw new BrowserActionError(tr('这个上传控件要选文件夹：paths 只写一个文件夹路径'));
    return;
  }
  const dir = files.find((f) => f.dir);
  if (dir) throw new BrowserActionError(tr('这个上传控件只能选文件，不能选文件夹：{p}', { p: dir.path }));
  if (!input.multiple && files.length > 1) throw new BrowserActionError(tr('这个上传控件一次只能选一个文件，paths 只写一个'));
}

/** 一个文件输入框给模型看的样子：编号、名字，隐藏、多选、选文件夹、收什么类型 */
function fileInputLine(i: FileInputInfo): string {
  const flags =
    (i.hidden ? tr('（隐藏）') : '') +
    (i.multiple ? tr('（可多选）') : '') +
    (i.directory ? tr('（选文件夹）') : '') +
    (i.accept ? tr('（只收 {accept}）', { accept: i.accept }) : '');
  return `${typeof i.ref === 'number' ? `[${i.ref}] ` : ''}${i.desc ?? ''}${flags}`;
}

/** 在一个跨域 iframe 里找文件输入框的结果：哪个调试会话、哪个隔离环境、iframe 的地址 */
interface FrameScan {
  sessionId: string;
  contextId: number;
  host: string;
  result: Record<string, unknown>;
}

/** 给这一次 upload 用的记号（只有字母数字） */
const newNonce = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** showOpenFilePicker 要的是什么：showDirectoryPicker 只收一个文件夹 */
const fsaFits = (req: { kind: string; multiple: boolean }) => ({ multiple: req.multiple, directory: req.kind === 'directory' });

/** 找文件输入框的脚本（不指定元素时）找到了几个 */
const inputCount = (r: Record<string, unknown> | null | undefined) => (r?.ok === true ? 1 : r?.error === 'many-file-inputs' ? Number(r.count ?? 0) || 0 : 0);

/** 面板没显示时按坐标点进不了跨域 iframe（脚本只能点到主页面上的 iframe 框） */
const FRAME_CLICK_HIDDEN_NOTE = () =>
  tr('（浏览器面板没显示这个标签页时，按坐标点不进跨域内嵌页面；请用户打开浏览器面板再试，或者不指定元素直接 upload）');

/** 好几个文件输入框时列给模型挑：主页面里的带编号；跨域 iframe 里的带 selector（编号只在主页面有效） */
function manyInputs(r: Record<string, unknown> | null, frames: FrameScan[], total: number): string {
  const listOf = (x: Record<string, unknown> | null): FileInputInfo[] =>
    !x ? [] : x.ok === true ? [x as unknown as FileInputInfo] : x.error === 'many-file-inputs' && Array.isArray(x.inputs) ? (x.inputs as FileInputInfo[]) : [];
  const main = listOf(r).map(fileInputLine);
  const inFrames = frames.flatMap((f) =>
    listOf(f.result).map((i) => fileInputLine({ ...i, ref: undefined }) + tr('（在跨域内嵌页面 {host} 里{sel}）', { host: f.host, sel: i.sel ? tr('，selector={sel}', { sel: i.sel }) : '' })),
  );
  const list = [...main, ...inFrames].join(tr('、'));
  return inFrames.length
    ? tr('页面上有 {n} 个选择文件的输入框，主页面里的用 ref、跨域内嵌页面里的用 selector 指定要填哪一个：{list}', { n: total, list })
    : tr('页面上有 {n} 个选择文件的输入框，用 ref 指定要填哪一个：{list}', { n: total, list });
}

/** 找文件输入框失败时给模型看的话：好几个就列出来让它挑 */
function fileInputError(r: Record<string, unknown> | null | undefined, target: Target | null): string {
  if (r?.error === 'no-file-input') return tr('页面上没有选择文件的输入框。先 snapshot 找到上传按钮或上传区域，用 ref 指定它再 upload。');
  if (r?.error === 'many-file-inputs' && Array.isArray(r.inputs)) {
    const list = (r.inputs as FileInputInfo[]).map(fileInputLine).join(tr('、'));
    return tr('页面上有 {n} 个选择文件的输入框，用 ref 指定要填哪一个：{list}', { n: Number(r.count ?? r.inputs.length), list });
  }
  return locateError(r?.error, target ?? {}, r?.detail);
}

/** 拦下的「选择文件」窗口：哪个输入框（节点号）、在哪个调试会话里（主页面是 undefined，跨域 iframe 各有一个） */
interface FileChooser {
  backendNodeId?: number;
  mode: string;
  sessionId?: string;
}

/** 拿到手的文件输入框：远程对象（不释放就一直有效，网页动态建、没放进页面的输入框也不会被回收） */
interface HeldInput {
  objectId: string;
  info: FileInputInfo;
  /** 输入框在哪个调试会话里（跨域 iframe 有自己的会话），主页面是 undefined */
  sessionId?: string;
}

/** 网页用 showOpenFilePicker / showDirectoryPicker 要的选择窗口：页面里的钩子替它挂着，等 upload 交文件 */
interface FsaRequest {
  id: number;
  kind: 'open' | 'directory';
  multiple: boolean;
  accept: string;
}

/** 点开了的选择窗口：文件输入框的，或者 showOpenFilePicker 那种；没打开是 null，blocked 是 showOpenFilePicker 被协议直接拒了 */
type Caught = { type: 'input'; held: HeldInput } | { type: 'fsa'; req: FsaRequest } | { type: 'blocked' };

/** 模型点开了、还没填的选择窗口（via：当时点的是什么） */
type Pending = ({ type: 'input'; held: HeldInput } | { type: 'fsa'; req: FsaRequest }) & { at: number; via: string };

/** 跨域 iframe（独立进程）的调试会话 */
interface ChildSession {
  targetId: string;
  parent?: string;
}

/** 一次拦截期间拦下了什么：几个选择窗口、收什么类型；blocked：几个 showOpenFilePicker 没法替它选（页面在钩子装上前存下了原来的函数） */
export interface ChooserCatch {
  count: number;
  accept: string;
  blocked: number;
}

/** 模型点开、被拦下的选择窗口最多留多久：upload 不指定元素时填它 */
const PENDING_CHOOSER_MS = 10 * 60_000;
/** 点了上传按钮之后等选择窗口多久：网页一般在点击处理里当场打开 */
const CHOOSER_WAIT_MS = 2_500;
/** 跟进跨域 iframe：每个 iframe 一个调试会话，不暂停它（只要 iframe，不要 worker） */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] };

/** 钩子登记表的返回（JSON 字符串）→ 请求列表 */
function parseFsaList(v: unknown): FsaRequest[] {
  if (typeof v !== 'string') return [];
  try {
    const list = JSON.parse(v) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'number')
      .map((r) => ({ id: Number(r.id), kind: r.kind === 'directory' ? 'directory' : 'open', multiple: r.multiple === true, accept: String(r.accept ?? '') }));
  } catch {
    return [];
  }
}

export class TabDriver {
  /** 当前的视口模拟（null = 用视图真实尺寸） */
  private emulation: { width: number; height: number } | null = null;
  /** 正在按指定尺寸截图：截图期间临时用这个尺寸，优先于 emulation */
  private shotSize: { width: number; height: number } | null = null;
  /** 模型操作期间拦下的选择文件窗口（不让系统窗口弹出来，模型操作不了它） */
  private choosers: FileChooser[] = [];
  private listening = false;
  /** 连上调试接口以后要做一次的准备（跟进跨域 iframe、装 showOpenFilePicker 钩子）；断开重连后再做 */
  private prepared = false;
  /** 跨域 iframe 的调试会话：sessionId → 它是哪个 iframe */
  private children = new Map<string, ChildSession>();
  /** 正在拦截：这期间新出现的跨域 iframe 也拦上 */
  private intercepting = false;
  /** 模型 click / press 点开、被拦下的选择窗口，还没填：upload 不指定元素时填它 */
  private pending: Pending | null = null;
  /** 拦截期间最后点的是什么，例如「[5] button "上传附件"」：留住选择窗口时一起记下，结果里写得出是哪个上传按钮 */
  private lastClick = '';

  constructor(private readonly wc: WebContents) {}

  private ensureDebugger(): void {
    if (this.wc.isDestroyed()) throw new BrowserActionError(tr('这个标签页已经关掉了'), 409);
    if (!this.listening && typeof this.wc.debugger.on === 'function') {
      this.listening = true;
      this.wc.debugger.on('message', (_e, method, params, sessionId) => this.onDebuggerMessage(method, params, sessionId || undefined));
      this.wc.debugger.on('detach', () => {
        // 会话和远程对象都跟着没了
        this.prepared = false;
        this.children.clear();
        this.pending = null;
      });
    }
    if (!this.wc.debugger.isAttached()) {
      try {
        this.wc.debugger.attach('1.3');
      } catch (e) {
        throw new BrowserActionError(tr('连不上页面的调试接口：{message}', { message: (e as Error).message }), 500);
      }
      this.prepared = false;
      // 重新连上后要把视口模拟补回去
      const want = this.wantedEmulation();
      if (want) void this.applyEmulation(want).catch(() => undefined);
    }
    if (!this.prepared) {
      this.prepared = true;
      // 不等回复：标签页刚建、还没有页面时，命令要等页面进程起来才有回音
      void this.send('Target.setAutoAttach', AUTO_ATTACH);
      void this.send('Page.addScriptToEvaluateOnNewDocument', { source: FILE_PICKER_HOOK_SCRIPT, runImmediately: true });
    }
  }

  /** 发一条不等结果、出错也不管的命令 */
  private send(method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    return Promise.resolve()
      .then(() => this.wc.debugger.sendCommand(method, params, sessionId))
      .catch(() => undefined);
  }

  private onDebuggerMessage(method: string, params: unknown, sessionId?: string): void {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'Target.attachedToTarget') {
      const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
      const info = (p.targetInfo ?? {}) as { type?: string; targetId?: string };
      if (!sid || info.type !== 'iframe') return;
      this.children.set(sid, { targetId: String(info.targetId ?? ''), ...(sessionId ? { parent: sessionId } : {}) });
      // 里面再套的跨域 iframe 也跟进；正在拦截的话新来的也拦上
      void this.send('Target.setAutoAttach', AUTO_ATTACH, sid);
      if (this.intercepting) void this.interceptIn(sid, true);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
      this.children.delete(sid);
      if (this.pending?.type === 'input' && this.pending.held.sessionId === sid) this.pending = null;
      return;
    }
    if (method !== 'Page.fileChooserOpened') return;
    this.choosers.push({ mode: String(p.mode ?? ''), ...(typeof p.backendNodeId === 'number' ? { backendNodeId: p.backendNodeId } : {}), ...(sessionId ? { sessionId } : {}) });
  }

  /** 在一个调试会话里打开 / 关掉选择文件窗口的拦截（主页面 sessionId 是 undefined） */
  private async interceptIn(sessionId: string | undefined, on: boolean): Promise<void> {
    try {
      if (on) await this.cdp('Page.enable', {}, CDP_TIMEOUT_MS, sessionId);
      await this.cdp('Page.setInterceptFileChooserDialog', { enabled: on }, CDP_TIMEOUT_MS, sessionId);
    } catch {
      /* 会话没了（iframe 关了、换了页面）：拦截也跟着没了 */
    }
  }

  /**
   * 模型动手期间拦下网页的选择文件窗口：系统窗口模型操作不了，弹出来还会挡在用户面前。
   * 主页面和每个跨域 iframe 都拦（文件输入框）；showOpenFilePicker / showDirectoryPicker 由页面里的钩子接住。
   * 做完要调 stopChooserIntercept 关掉，用户自己点上传按钮时照常弹窗口。
   */
  async startChooserIntercept(): Promise<void> {
    if (this.wc.isDestroyed()) return;
    this.choosers = [];
    this.lastClick = '';
    this.intercepting = true;
    // 拦不上（调试接口连不上）也不耽误这一步本身，只是选择文件窗口照旧会弹出来
    try {
      // 先让钩子接住 showOpenFilePicker，再打开协议的拦截：不然那一下会被协议直接拒掉
      await this.cdp('Runtime.evaluate', { expression: filePickerCall('arm', 60_000), returnByValue: true }).catch(() => undefined);
      await Promise.all([undefined, ...this.children.keys()].map((sid) => this.interceptIn(sid, true)));
    } catch {
      /* 见上 */
    }
  }

  /**
   * 关掉拦截，说出这期间拦下了什么。keep = true 时留住最后一个选择窗口，模型接着 upload（不指定元素）就填它：
   * click / press 点开网站的上传按钮时用。keepFsa：upload 自己点开、马上要填的那个 showOpenFilePicker 请求，别作废。
   */
  async stopChooserIntercept(keep: boolean, keepFsa?: number): Promise<ChooserCatch> {
    this.intercepting = false;
    const none: ChooserCatch = { count: 0, accept: '', blocked: 0 };
    if (this.wc.isDestroyed()) return none;
    await Promise.all([undefined, ...this.children.keys()].map((sid) => this.interceptIn(sid, false)));
    // 协议的拦截关掉以后再撤钩子：这期间网页要的另存为窗口这时才交给浏览器（照常弹）
    let fsa: FsaRequest[] = [];
    try {
      const r = await this.cdp<{ result?: { value?: unknown } }>('Runtime.evaluate', { expression: filePickerCall('disarm'), returnByValue: true });
      fsa = parseFsaList(r.result?.value);
    } catch {
      /* 页面没了 */
    }
    const got = this.choosers;
    this.choosers = [];
    const inputs = got.filter((c) => c.backendNodeId !== undefined);
    // 没有节点号的：showOpenFilePicker 绕过了钩子（页面一打开就存下了原来的函数），被协议拒了
    const blocked = got.length - inputs.length;
    let accept = '';
    if (keep) {
      const req = fsa[fsa.length - 1];
      const last = inputs[inputs.length - 1];
      if (req) {
        this.setPending({ type: 'fsa', req, at: Date.now(), via: this.lastClick });
        accept = req.accept;
      } else if (last?.backendNodeId !== undefined) {
        const held = await this.holdNode(last.backendNodeId, last.sessionId).catch(() => null);
        if (held) {
          this.setPending({ type: 'input', held, at: Date.now(), via: this.lastClick });
          accept = held.info.accept;
        }
      }
    } else {
      for (const r of fsa) if (r.id !== keepFsa) void this.cancelFsa(r.id);
    }
    return { count: inputs.length + fsa.length, accept, blocked };
  }

  /** 按节点号拿到输入框的远程对象和它的属性（单选 / 多选、选不选文件夹） */
  private async holdNode(backendNodeId: number, sessionId?: string): Promise<HeldInput | null> {
    await this.cdp('DOM.enable', {}, CDP_TIMEOUT_MS, sessionId).catch(() => undefined);
    const node = await this.cdp<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId, objectGroup: 'maban-upload' }, CDP_TIMEOUT_MS, sessionId);
    const objectId = node.object?.objectId;
    if (!objectId) return null;
    try {
      return { objectId, info: await this.fileInputInfo(objectId, sessionId), ...(sessionId ? { sessionId } : {}) };
    } catch (e) {
      this.release(objectId, sessionId);
      throw e;
    }
  }

  private release(objectId: string, sessionId?: string): void {
    if (this.wc.isDestroyed()) return;
    void this.send('Runtime.releaseObject', { objectId }, sessionId);
  }

  /** 网页挂着的 showOpenFilePicker 请求作废（网页收到 AbortError，和用户点了取消一样） */
  private cancelFsa(id: number): Promise<unknown> {
    return this.send('Runtime.evaluate', { expression: filePickerCall('cancel', id), returnByValue: true });
  }

  private setPending(p: Pending): void {
    this.dropPending();
    this.pending = p;
  }

  /** 不再留着的选择窗口：输入框放掉，showOpenFilePicker 请求作废（不然网页一直等着） */
  private dropPending(): void {
    const p = this.pending;
    this.pending = null;
    if (p?.type === 'input') this.release(p.held.objectId, p.held.sessionId);
    else if (p?.type === 'fsa') void this.cancelFsa(p.req.id);
  }

  /** 刚才点开、还没填的选择窗口；放太久了或者页面已经换了（远程对象失效、请求没了）就不算 */
  private async pendingChooser(): Promise<Pending | null> {
    const p = this.pending;
    if (!p) return null;
    if (Date.now() - p.at > PENDING_CHOOSER_MS) {
      this.dropPending();
      return null;
    }
    try {
      if (p.type === 'input') {
        const info = await this.fileInputInfo(p.held.objectId, p.held.sessionId);
        return { ...p, held: { ...p.held, info } };
      }
      const r = await this.cdp<{ result?: { value?: unknown } }>('Runtime.evaluate', { expression: filePickerCall('alive', p.req.id), returnByValue: true });
      if (r.result?.value === true) return p;
    } catch {
      /* 页面换了 */
    }
    this.pending = null;
    return null;
  }

  /** 点了上传按钮之后，等网页打开选择窗口：文件输入框的（协议事件）或 showOpenFilePicker 的（钩子挂着的请求） */
  private async waitChooser(timeoutMs: number): Promise<Caught | null> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const c = this.choosers.shift();
      if (c) {
        if (c.backendNodeId === undefined) return { type: 'blocked' };
        const held = await this.holdNode(c.backendNodeId, c.sessionId).catch(() => null);
        if (held) return { type: 'input', held };
      }
      const r = await this.cdp<{ result?: { value?: unknown } }>('Runtime.evaluate', { expression: filePickerCall('waiting'), returnByValue: true }).catch(() => null);
      const reqs = parseFsaList(r?.result?.value);
      if (reqs.length) return { type: 'fsa', req: reqs[reqs.length - 1] };
      if (Date.now() >= end) return null;
      await sleep(100);
    }
  }

  cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = CDP_TIMEOUT_MS, sessionId?: string): Promise<T> {
    this.ensureDebugger();
    const sent = sessionId ? this.wc.debugger.sendCommand(method, params, sessionId) : this.wc.debugger.sendCommand(method, params);
    return withTimeout(sent as Promise<T>, timeoutMs, tr('页面调用 {method} ', { method }));
  }

  /**
   * 在隔离环境里执行脚本。gesture = true 时算作用户操作（网页打开选择文件窗口这类事要求刚有过用户操作），
   * 只在要替用户点上传按钮时用。
   */
  async iso<T = unknown>(code: string, timeoutMs = EVAL_TIMEOUT_MS, gesture = false): Promise<T> {
    if (this.wc.isDestroyed()) throw new BrowserActionError(tr('这个标签页已经关掉了'), 409);
    const run = gesture ? this.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }], true) : this.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
    return withTimeout(run as Promise<T>, timeoutMs, tr('页面脚本'));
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
    await this.syncEmulation();
  }

  /** 按记下的尺寸再发一次视口模拟（跨站跳转换了渲染进程之后用） */
  async reapplyEmulation(): Promise<void> {
    const want = this.wantedEmulation();
    if (want && !this.wc.isDestroyed()) await this.applyEmulation(want);
  }

  /** 页面现在应该按什么尺寸排版：按指定尺寸截图期间用截图的尺寸，否则用记下的模拟（null = 视图真实尺寸） */
  private wantedEmulation(): { width: number; height: number } | null {
    return this.shotSize ?? this.emulation;
  }

  /** 把页面的视口模拟设成现在想要的样子 */
  private syncEmulation(): Promise<unknown> {
    const want = this.wantedEmulation();
    return want ? this.applyEmulation(want) : this.cdp('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  }

  /**
   * 显示在面板上时，页面应该正好按视图的宽高排版。对不上（被放回了旧的视口模拟）就清掉模拟，返回 false。
   * 正在按指定尺寸截图、或者本来就在模拟（没显示）时不管。
   */
  async checkShownLayout(width: number, height: number): Promise<boolean> {
    if (this.wantedEmulation() || this.wc.isDestroyed()) return true;
    const v = await this.iso<[number, number]>('[innerWidth, innerHeight]', 2000).catch(() => null);
    if (!Array.isArray(v) || !(v[0] > 0) || !(v[1] > 0)) return true;
    if (Math.abs(v[0] - width) <= 2 && Math.abs(v[1] - height) <= 2) return true;
    await this.cdp('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    return false;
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
    this.lastClick = `[${String(at.ref)}] ${desc}`;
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

  /**
   * 选文件 / 选文件夹交给网页的上传控件。paths 是本机绝对路径（能不能传由服务端核对过，这里核对在不在、是文件还是文件夹）。
   *   * 指定的是文件输入框、包着它的 label、或者里面只有一个输入框的上传区域：直接填，标签页没显示也行；
   *   * 指定的是网站自己画的上传按钮（背后是文件输入框，或者 showOpenFilePicker / showDirectoryPicker）：点一下，拦下选择窗口，填网页要的；
   *   * 按 label / selector 在主页面找不到时到跨域 iframe 里找；给 at（x / y）时点那个位置，截图上看得到的跨域 iframe 里的按钮也行；
   *   * 都没指定：刚才 click / press 点开过选择窗口就填那个，否则主页面和跨域 iframe 里一共只有一个文件输入框就填它。
   * 填进去以后网页照常收到 input / change 事件（showOpenFilePicker 拿到文件句柄），和用户自己选的一样；系统窗口不会弹出来。
   */
  async upload(target: Target | null, paths: unknown, opts: ShowOptions & { at?: { x: number; y: number } } = {}): Promise<string> {
    const files = checkUploadPaths(paths);
    if (!target && !opts.at) {
      const p = await this.pendingChooser();
      if (p) {
        // 对不上（比如单选的给了两个文件）时留着它，模型改了 paths 再来
        checkUploadFits(p.type === 'input' ? p.held.info : fsaFits(p.req), files);
        this.pending = null;
        return p.type === 'input' ? await this.fill(p.held, files, p.via, opts.input === 'cdp') : await this.fulfillFsa(p.req, files, p.via);
      }
    }
    if (opts.at) {
      const x = Math.round(opts.at.x);
      const y = Math.round(opts.at.y);
      return await this.fillCaught(await this.clickForChooser({ x, y }, opts), files, tr('坐标 ({x}, {y})', { x, y }), opts);
    }
    const nonce = newNonce('f');
    const frames: FrameScan[] = [];
    try {
      const r = await this.iso<Record<string, unknown>>(fileInputScript(target, nonce));
      // 没指定元素、或者按文字 / 选择器在主页面找不到：跨域 iframe 里也找一遍
      const searchFrames = !target || (target.ref === undefined && r?.error === 'not-found');
      if (searchFrames && this.children.size) frames.push(...(await this.scanFrames(target, nonce)));
      if (!target) return await this.uploadAnywhere(r, frames, files, nonce, opts);
      if (r?.error === 'not-found') {
        const hit = frames.find((f) => f.result.ok === true);
        if (hit) return await this.uploadInFrame(hit, files, nonce, opts);
      }
      if (!r || r.ok !== true) throw new BrowserActionError(fileInputError(r, target));
      if (r.needClick) {
        const via = `[${String(r.ref)}] ${String(r.desc ?? '')}`;
        return await this.fillCaught(await this.clickForChooser({ ref: Number(r.ref) }, opts), files, via, opts);
      }
      return await this.fillMarked(r as unknown as FileInputInfo, files, nonce, opts);
    } finally {
      await this.iso(clearFileMarkScript(nonce), 2000).catch(() => undefined);
      for (const f of frames) void this.send('Runtime.evaluate', { expression: clearFileMarkScript(nonce), contextId: f.contextId }, f.sessionId);
    }
  }

  /** 没指定元素：主页面和跨域 iframe 里一共只有一个文件输入框就填它，好几个就列出来让模型挑 */
  private async uploadAnywhere(r: Record<string, unknown> | null, frames: FrameScan[], files: UploadItem[], nonce: string, opts: ShowOptions): Promise<string> {
    const total = inputCount(r) + frames.reduce((n, f) => n + inputCount(f.result), 0);
    if (total === 0) throw new BrowserActionError(fileInputError({ error: 'no-file-input' }, null));
    if (total === 1) {
      if (r?.ok === true) return await this.fillMarked(r as unknown as FileInputInfo, files, nonce, opts);
      const hit = frames.find((f) => f.result.ok === true);
      if (hit) return await this.uploadInFrame(hit, files, nonce, opts);
    }
    throw new BrowserActionError(manyInputs(r, frames, total));
  }

  /** 主页面里找到的文件输入框：直接填（显示着的话指针先移过去） */
  private async fillMarked(info: FileInputInfo, files: UploadItem[], nonce: string, opts: ShowOptions): Promise<string> {
    checkUploadFits(info, files);
    if (!info.hidden && typeof info.ref === 'number' && opts.animate) {
      const at = await this.iso<Record<string, unknown>>(locateScript({ ref: info.ref })).catch(() => null);
      if (at && at.ok === true) await this.pointerTo(Number(at.x), Number(at.y), opts);
    }
    const found = await this.cdp<{ result?: { objectId?: string; subtype?: string } }>('Runtime.evaluate', { expression: findMarkedFileInput(nonce), returnByValue: false });
    const objectId = found.result?.subtype === 'null' ? undefined : found.result?.objectId;
    if (!objectId) throw new BrowserActionError(tr('找不到刚才那个文件输入框了（页面变了）。先 snapshot 再试。'), 409);
    return await this.fill({ objectId, info }, files, '', opts.input === 'cdp');
  }

  /** 跨域 iframe 里找到的：文件输入框直接填；网站自己画的按钮在那个 iframe 里点一下（算作用户操作），拦下选择窗口再填 */
  private async uploadInFrame(f: FrameScan, files: UploadItem[], nonce: string, opts: ShowOptions): Promise<string> {
    const r = f.result;
    const where = String(r.desc ?? 'file');
    const inFrame = tr('（在跨域内嵌页面 {host} 里）', { host: f.host });
    if (r.needClick) return (await this.fillCaught(await this.clickForChooser({ frame: f, ref: Number(r.ref) }, opts), files, where, opts)) + inFrame;
    const info = r as unknown as FileInputInfo;
    checkUploadFits(info, files);
    const found = await this.cdp<{ result?: { objectId?: string; subtype?: string } }>(
      'Runtime.evaluate',
      { expression: findMarkedFileInput(nonce), contextId: f.contextId, returnByValue: false },
      CDP_TIMEOUT_MS,
      f.sessionId,
    );
    const objectId = found.result?.subtype === 'null' ? undefined : found.result?.objectId;
    if (!objectId) throw new BrowserActionError(tr('找不到刚才那个文件输入框了（页面变了）。先 snapshot 再试。'), 409);
    return (await this.fill({ objectId, info, sessionId: f.sessionId }, files, where, opts.input === 'cdp')) + inFrame;
  }

  /** 在每个跨域 iframe 里（各建一个隔离环境）按同样的办法找文件输入框；顺便记下 iframe 的地址 */
  private async scanFrames(target: Target | null, nonce: string): Promise<FrameScan[]> {
    const found = await Promise.all(
      [...this.children.entries()].map(async ([sessionId, c]): Promise<FrameScan | null> => {
        try {
          const w = await this.cdp<{ executionContextId?: number }>(
            'Page.createIsolatedWorld',
            { frameId: c.targetId, worldName: 'maban-upload', grantUniveralAccess: false },
            3000,
            sessionId,
          );
          const contextId = w.executionContextId;
          if (typeof contextId !== 'number') return null;
          const r = await this.cdp<{ result?: { value?: Record<string, unknown> } }>(
            'Runtime.evaluate',
            { expression: `(() => { const r = ${fileInputScript(target, nonce)}; return Object.assign(r || {}, { host: location.host }); })()`, contextId, returnByValue: true },
            3000,
            sessionId,
          );
          const result = r.result?.value;
          return result && typeof result === 'object' ? { sessionId, contextId, host: String(result.host ?? ''), result } : null;
        } catch {
          return null;
        }
      }),
    );
    return found.filter((x): x is FrameScan => !!x);
  }

  /**
   * 点网站自己画的上传按钮（主页面里按编号、按坐标，或者跨域 iframe 里的），拦下它打开的选择窗口；没打开就返回 null。
   * 主页面在出画面时发真实鼠标事件；不出画面时用脚本点，并算作用户操作（不然网页不肯打开选择窗口）。
   * 跨域 iframe 里的按钮在它自己的隔离环境里用脚本点（算作用户操作），面板显示与否都行。
   */
  private async clickForChooser(how: { ref: number } | { x: number; y: number } | { frame: FrameScan; ref: number }, opts: ShowOptions): Promise<Caught | null> {
    let x = 0;
    let y = 0;
    if ('frame' in how) {
      /* 跨域 iframe 里不用坐标 */
    } else if ('ref' in how) {
      const at = await this.iso<Record<string, unknown>>(locateScript({ ref: how.ref }));
      if (!at || at.ok !== true) throw new BrowserActionError(locateError(at?.error, { ref: how.ref }, at?.detail));
      x = Number(at.x);
      y = Number(at.y);
      // 盖在按钮上的透明文件输入框是常见做法，点到它正是要的；别的东西挡着就先报出来
      if (opts.input !== 'script' && at.occludedBy && !String(at.occludedBy).startsWith('file')) {
        throw new BrowserActionError(tr('[{p}] {desc} 被「{p1}」挡住了，先关掉遮挡（弹窗、横幅）再 upload。', { p: String(at.ref), desc: String(at.desc ?? ''), p1: String(at.occludedBy) }));
      }
    } else {
      x = how.x;
      y = how.y;
    }
    if (!('frame' in how)) await this.pointerTo(x, y, opts);
    await this.startChooserIntercept();
    let caught: Caught | null = null;
    try {
      if ('frame' in how) {
        const r = await this.cdp<{ result?: { value?: Record<string, unknown> } }>(
          'Runtime.evaluate',
          { expression: syntheticClickScript({ ref: how.ref }, 0, 0, 1), contextId: how.frame.contextId, userGesture: true, returnByValue: true },
          CDP_TIMEOUT_MS,
          how.frame.sessionId,
        );
        const v = r.result?.value;
        if (!v || v.ok !== true) throw new BrowserActionError(locateError(v?.error, { ref: how.ref }, v?.detail));
      } else if (opts.input === 'script') {
        const t = 'ref' in how ? { ref: how.ref } : null;
        const r = await this.iso<Record<string, unknown>>(syntheticClickScript(t, x, y, 1), EVAL_TIMEOUT_MS, true);
        if (!r || r.ok !== true) throw new BrowserActionError(locateError(r?.error, t ?? {}, r?.detail));
      } else {
        await this.mouseClick(x, y, 1, opts);
      }
      caught = await this.waitChooser(CHOOSER_WAIT_MS);
      return caught;
    } finally {
      await this.stopChooserIntercept(false, caught?.type === 'fsa' ? caught.req.id : undefined);
    }
  }

  /** 点开的选择窗口：填进去；没打开、被浏览器拒了就说清楚下一步怎么办 */
  private async fillCaught(c: Caught | null, files: UploadItem[], via: string, opts: ShowOptions & { at?: unknown }): Promise<string> {
    if (!c) {
      const hint = opts.at && opts.input === 'script' ? FRAME_CLICK_HIDDEN_NOTE() : '';
      throw new BrowserActionError(tr('点了 {via}，但网页没有打开选择文件的窗口。{next}', { via, next: await this.fileInputsHint() }) + hint);
    }
    if (c.type === 'blocked') throw new BrowserActionError(tr('网页用 showOpenFilePicker 打开了选择窗口，被拦下了；可这个页面一打开就存下了原来的函数，替它选文件的钩子接不住。先刷新页面（action=reload），再 upload。'));
    try {
      checkUploadFits(c.type === 'input' ? c.held.info : fsaFits(c.req), files);
    } catch (e) {
      // 对不上就留着它：模型改了 paths 后 upload（不指定元素）接着填
      this.setPending({ ...c, at: Date.now(), via });
      throw e;
    }
    return c.type === 'input' ? await this.fill(c.held, files, via, opts.input === 'cdp') : await this.fulfillFsa(c.req, files, via);
  }

  /**
   * 把文件填进输入框，读回网页收到了几个、叫什么。live：标签页在出画面。
   * 选文件夹的输入框：出画面时交给浏览器自己列文件夹；不出画面时浏览器不去列（实测一直是 0 个），
   * 改成把列好的文件经一个临时的多选输入框交过去，带上相对路径，再派发 input / change。
   */
  private async fill(input: HeldInput, files: UploadItem[], via: string, live: boolean): Promise<string> {
    const { objectId, info, sessionId } = input;
    try {
      await this.cdp('DOM.enable', {}, CDP_TIMEOUT_MS, sessionId).catch(() => undefined);
      // 输入框里已经是同样的文件时浏览器不发 change，网页就收不到：先悄悄清空（脚本清空不触发事件），再填
      await this.cdp('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { try { this.value = ""; } catch (e) {} }' }, CDP_TIMEOUT_MS, sessionId).catch(() => undefined);
      const folder = info.directory ? files[0] : null;
      if (folder && !live) await this.fillListed(objectId, folder.entries ?? [], sessionId);
      else await this.cdp('DOM.setFileInputFiles', { files: files.map((f) => f.path), objectId }, CDP_TIMEOUT_MS, sessionId);
      // 浏览器自己列文件夹是在后台做的，填完不一定马上读得到
      let got = await this.chosenFiles(objectId, sessionId);
      for (let i = 0; folder && live && got.count === 0 && i < 50; i++) {
        await sleep(100);
        got = await this.chosenFiles(objectId, sessionId);
      }
      this.dropPending();
      // 网页临时建的输入框没名字没编号：说成「网页打开的选择文件窗口」
      const named = typeof info.ref === 'number' || (info.desc ?? 'file') !== 'file';
      const where = via || (named ? `${typeof info.ref === 'number' ? `[${info.ref}] ` : ''}${info.desc ?? 'file'}` : tr('网页打开的选择文件窗口'));
      // 有的网页在 change 里取走文件后把输入框清空（同一个文件能再选一次），读回来是 0 个：按交进去的算
      if (folder) {
        return tr('在 {where} 里选了文件夹 {name}，共 {count} 个文件', { where, name: path.basename(folder.path), count: got.count || (folder.entries ?? []).length });
      }
      const count = got.count || files.length;
      const names = (got.count ? got.names : files.map((f) => path.basename(f.path)).slice(0, 6)).join(tr('、')) + (count > 6 ? '…' : '');
      return tr('在 {where} 里选了 {count} 个文件：{names}', { where, count, names });
    } finally {
      this.release(objectId, sessionId);
    }
  }

  /** 列好的文件夹文件：先填进同一个页面里临时建的多选输入框，再整体交给目标输入框（补上相对路径、派发事件） */
  private async fillListed(objectId: string, entries: Array<{ path: string; rel: string }>, sessionId?: string): Promise<void> {
    const tmp = await this.cdp<{ result?: { objectId?: string } }>(
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: 'function () { const t = this.ownerDocument.createElement("input"); t.type = "file"; t.multiple = true; return t; }' },
      CDP_TIMEOUT_MS,
      sessionId,
    );
    const tmpId = tmp.result?.objectId;
    if (!tmpId) throw new BrowserActionError(tr('找不到刚才那个文件输入框了（页面变了）。先 snapshot 再试。'), 409);
    try {
      await this.cdp('DOM.setFileInputFiles', { files: entries.map((e) => e.path), objectId: tmpId }, CDP_TIMEOUT_MS, sessionId);
      await this.cdp('Runtime.callFunctionOn', { objectId, functionDeclaration: MOVE_FILES_FN, arguments: [{ objectId: tmpId }, { value: entries.map((e) => e.rel) }], returnByValue: true }, CDP_TIMEOUT_MS, sessionId);
    } finally {
      this.release(tmpId, sessionId);
    }
  }

  /**
   * 交文件给网页挂着的 showOpenFilePicker / showDirectoryPicker：钩子在发起请求的窗口里建一个多选输入框，
   * 这里用 DOM.setFileInputFiles 填进去（文件夹先在这边列好、带上相对路径），钩子再把里面的文件做成文件句柄交给网页。
   */
  private async fulfillFsa(req: FsaRequest, files: UploadItem[], via: string): Promise<string> {
    checkUploadFits(fsaFits(req), files);
    const gone = () => new BrowserActionError(tr('网页的选择窗口已经没了（页面变了，或者等太久作废了）。再点一次上传按钮。'), 409);
    const r = await this.cdp<{ result?: { objectId?: string; subtype?: string } }>('Runtime.evaluate', { expression: filePickerCall('input', req.id), returnByValue: false });
    const objectId = r.result?.subtype === 'null' ? undefined : r.result?.objectId;
    if (!objectId) throw gone();
    try {
      const folder = req.kind === 'directory' ? files[0] : null;
      const entries = folder ? (folder.entries ?? []) : [];
      await this.cdp('DOM.enable').catch(() => undefined);
      await this.cdp('DOM.setFileInputFiles', { files: folder ? entries.map((e) => e.path) : files.map((f) => f.path), objectId });
      const root = folder ? path.basename(folder.path) : '';
      const done = await this.cdp<{ result?: { value?: unknown } }>('Runtime.evaluate', {
        expression: folder ? filePickerCall('fulfill', req.id, root, entries.map((e) => e.rel)) : filePickerCall('fulfill', req.id, ''),
        returnByValue: true,
      });
      const got = Number(done.result?.value ?? -1);
      if (got < 0) throw gone();
      if (this.pending?.type === 'fsa' && this.pending.req.id === req.id) this.pending = null;
      this.dropPending();
      const where = via || tr('网页打开的选择文件窗口');
      if (folder) return tr('在 {where} 里选了文件夹 {name}，共 {count} 个文件', { where, name: root, count: got || entries.length });
      const names = files.map((f) => path.basename(f.path)).slice(0, 6).join(tr('、')) + (files.length > 6 ? '…' : '');
      return tr('在 {where} 里选了 {count} 个文件：{names}', { where, count: got || files.length, names });
    } finally {
      this.release(objectId);
    }
  }

  /** 输入框里现在有几个文件、前几个叫什么（选文件夹时带上相对路径） */
  private async chosenFiles(objectId: string, sessionId?: string): Promise<{ count: number; names: string[] }> {
    const r = await this.cdp<{ result?: { value?: { count?: unknown; names?: unknown } } }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration:
          'function () { const f = this.files || []; const names = []; for (let i = 0; i < f.length && i < 6; i++) names.push(f[i].webkitRelativePath || f[i].name); return { count: f.length, names }; }',
        returnByValue: true,
      },
      CDP_TIMEOUT_MS,
      sessionId,
    ).catch(() => null);
    const v = r?.result?.value;
    return { count: Number(v?.count ?? 0) || 0, names: Array.isArray(v?.names) ? v.names.map(String) : [] };
  }

  /** 点了按钮却没打开选择窗口时，告诉模型页面上现在有哪些文件输入框可以直接填（跨域 iframe 里的也算） */
  private async fileInputsHint(): Promise<string> {
    const nonce = newNonce('h');
    const frames: FrameScan[] = [];
    try {
      const r = await this.iso<Record<string, unknown>>(fileInputScript(null, nonce)).catch(() => null);
      if (this.children.size) frames.push(...(await this.scanFrames(null, nonce)));
      const inMain = inputCount(r);
      const total = inMain + frames.reduce((n, f) => n + inputCount(f.result), 0);
      if (total === 0) return tr('页面上也没有选择文件的输入框，先 snapshot 看看页面变了什么。');
      if (total === 1 && r?.ok === true) {
        return tr('页面上有一个选择文件的输入框 {input}，要填它就用 ref={ref} 再 upload。', { input: fileInputLine(r as unknown as FileInputInfo), ref: String(r.ref) });
      }
      if (total === 1) {
        const f = frames.find((x) => x.result.ok === true);
        if (f) return tr('跨域内嵌页面 {host} 里有一个选择文件的输入框 {input}，不指定元素直接 upload 就能填它。', { host: f.host, input: fileInputLine({ ...(f.result as unknown as FileInputInfo), ref: undefined }) });
      }
      return manyInputs(r, frames, total);
    } finally {
      await this.iso(clearFileMarkScript(nonce), 2000).catch(() => undefined);
      for (const f of frames) void this.send('Runtime.evaluate', { expression: clearFileMarkScript(nonce), contextId: f.contextId }, f.sessionId);
    }
  }

  /** 输入框的属性：单选 / 多选、选不选文件夹、收什么类型；读不到（页面换了、对象失效）就报错 */
  private async fileInputInfo(objectId: string, sessionId?: string): Promise<FileInputInfo> {
    const r = await this.cdp<{ result?: { value?: Partial<FileInputInfo> & { file?: boolean } }; exceptionDetails?: unknown }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration:
          'function () { const name = this.getAttribute("aria-label") || this.getAttribute("name") || this.id || ""; return { file: this.tagName === "INPUT" && String(this.type).toLowerCase() === "file", multiple: !!this.multiple, directory: this.hasAttribute("webkitdirectory") || this.hasAttribute("directory"), accept: (this.getAttribute("accept") || "").slice(0, 80), desc: "file" + (name ? " \\"" + name.slice(0, 40) + "\\"" : "") }; }',
        returnByValue: true,
      },
      CDP_TIMEOUT_MS,
      sessionId,
    );
    const v = r.result?.value;
    if (!v || v.file !== true) throw new BrowserActionError(tr('找不到刚才那个文件输入框了（页面变了）。先 snapshot 再试。'), 409);
    return { multiple: v.multiple === true, directory: v.directory === true, accept: String(v.accept ?? ''), desc: String(v.desc ?? 'file') };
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
    const mine = { width: Math.round(Math.max(320, Math.min(2400, size.width))), height: Math.round(Math.max(240, Math.min(2400, size.height))) };
    this.shotSize = mine;
    try {
      await this.syncEmulation();
      await sleep(450);
      return await this.cdpShot(timeoutMs);
    } finally {
      // 截完（或等不到）回到现在该有的样子：截图期间面板可能收起、又打开过，不能按开始截图前的样子还原
      if (this.shotSize === mine) this.shotSize = null;
      await this.syncEmulation().catch(() => undefined);
      await this.restorePointer();
    }
  }

  private async cdpShot(timeoutMs: number): Promise<Shot> {
    this.ensureDebugger();
    const sent = this.wc.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 72 }) as Promise<{ data: string }>;
    // Chromium 截完图会把「开始截图那一刻」的视口模拟原样放回去。面板收起、被浮层盖住时截图一直等不到画面，
    // 我们早就不等了；等面板再打开、它终于截完，中途清掉的模拟又被放了回来，页面按截图时的宽度排版，
    // 面板里只看得到一半（实测：清掉 1280 宽的模拟以后，迟到的截图一完成，页面又回到 1280 宽）。
    // 所以截图不管什么时候回来，回来以后都把模拟按现在想要的样子再设一遍。
    const resync = () => {
      if (!this.wc.isDestroyed()) void this.syncEmulation().catch(() => undefined);
    };
    sent.then(resync, resync);
    const r = await withTimeout(sent, timeoutMs, tr('页面调用 {method} ', { method: 'Page.captureScreenshot' }));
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

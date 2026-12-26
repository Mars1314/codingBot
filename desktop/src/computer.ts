// 操控电脑（Windows）：班头和工人经本机桥接调到这里，这里再交给 maban-uia.exe（UI Automation 帮手，见 desktop/native）。
// 这里管四件事：
//   1. 帮手进程：用到时才启动（约 0.15 秒），一直开着；卡住就杀掉，下次重开；
//   2. 一次只让一个操作者用电脑：前台窗口、键盘焦点只有一份；
//   3. 安全：码班自己的窗口、命令行、密码管理器不让碰；发送、删除、付款这类撤不回的操作先让用户确认；
//      要动真鼠标键盘时先看用户是不是正在用电脑；用户按 Ctrl+Alt+Esc 或点屏幕上的「停止」就停下，
//      之后用户在对话里再说话才继续；
//   4. 让用户看得见：屏幕上方一条提示「码班正在操作电脑」，要点的控件周围亮一圈，旁边写这一步要干什么。
// 给模型看的结果（控件列表、变化）大部分由帮手直接写好，这里只拼接、补提示。
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { BrowserWindow, globalShortcut, screen, shell } from 'electron';
import { tr } from './i18n.js';

export const COMPUTER_ACTIONS = ['windows', 'snapshot', 'click', 'type', 'select', 'press', 'scroll', 'focus', 'launch', 'close', 'screenshot', 'wait', 'batch'] as const;
export type ComputerAction = (typeof COMPUTER_ACTIONS)[number];
const STEP_ACTIONS = new Set<string>(['snapshot', 'click', 'type', 'select', 'press', 'scroll', 'focus', 'wait', 'close']);

export interface ComputerStep {
  action: ComputerAction;
  window?: number;
  ref?: number;
  text?: string;
  value?: string;
  keys?: string;
  clear?: boolean;
  submit?: boolean;
  double?: boolean;
  right?: boolean;
  x?: number;
  y?: number;
  direction?: string;
  amount?: number;
  ms?: number;
  timeoutMs?: number;
  intent?: string;
}

export interface ComputerRequest extends ComputerStep {
  taskId: string;
  scope: 'supervisor' | 'worker';
  runId?: string;
  actorLabel?: string;
  app?: string;
  args?: string[];
  steps?: ComputerStep[];
  screenshot?: boolean;
  /** 上一次回复里 needsConfirm.token：用户在对话里批准了这一步 */
  confirmed?: string;
  /** 这个任务里用户最近一次发消息的时间：用户叫停以后又说话了，就当允许继续 */
  userMessageAt?: number;
}

export interface ComputerReply {
  status: number;
  body: Record<string, unknown>;
}

interface HelperReply {
  id?: number;
  ok: boolean;
  error?: string;
  code?: string;
  ms?: number;
  [k: string]: unknown;
}

export interface WindowInfo {
  id: number;
  hwnd: number;
  title: string;
  process: string;
  pid: number;
  x: number;
  y: number;
  w: number;
  h: number;
  minimized: boolean;
  foreground: boolean;
  owner?: number;
  /** 没有标题的弹出窗口：右键菜单、下拉列表 */
  popup?: boolean;
}

/** 码班不碰的程序（进程名，小写，不带 .exe）：命令行有自己的工具和权限审批；密码、系统安全相关的一律不碰 */
export const BLOCKED_PROCESSES = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'windowsterminal',
  'wt',
  'conhost',
  'openconsole',
  'mintty',
  '1password',
  'keepass',
  'keepassxc',
  'bitwarden',
  'lastpass',
  'dashlane',
  'enpass',
  'sechealthui',
  'consent',
  'credentialuibroker',
  'taskmgr',
  'regedit',
  // 能写脚本、跑脚本、改系统配置的：等于命令行
  'powershell_ise',
  'mmc',
  'mshta',
  'wscript',
  'cscript',
  'regsvr32',
  'rundll32',
  'msiexec',
]);

/** 在这些程序里按回车、点「发送」就是把消息发出去了 */
export const MESSENGERS = new Set([
  'wechat',
  'weixin',
  'wxwork',
  'qq',
  'tim',
  'dingtalk',
  'feishu',
  'lark',
  'telegram',
  'slack',
  'teams',
  'ms-teams',
  'discord',
  'skype',
  'whatsapp',
  'line',
  'outlook',
  'olk',
  'hxoutlook',
  'foxmail',
  'thunderbird',
]);

/** 撤不回的操作：点到名字像这些的控件前先让用户确认 */
export const RISKY_NAME =
  /发送|send|提交|submit|支付|付款|\bpay\b|购买|buy now|下单|确认订单|转账|transfer|删除|\bdelete\b|移除|\bremove\b|清空|卸载|uninstall|格式化|\bformat\b|发布|publish|\bpost\b|退出登录|注销|sign out|log ?out|永久|permanent|覆盖|overwrite|撤销授权|解绑/i;

/** 能当文件打开的扩展名：脚本、安装包、快捷方式这些等于跑命令，不在这里开 */
const RUNNABLE_EXT = /\.(bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msp|reg|scr|lnk|url|cpl|jar|com|pif|scf|inf|appref-ms)$/i;
/**
 * launch 的程序别名：直接写名字就能开。
 * 表格 / 文字 / 演示按「打开这类文件的那个程序」找（assoc:扩展名，由帮手问系统）：装的是 WPS 就开 WPS，装的是 Office 就开 Office。
 */
const APP_ALIASES: Record<string, string> = {
  notepad: 'notepad.exe',
  记事本: 'notepad.exe',
  calc: 'calc.exe',
  calculator: 'calc.exe',
  计算器: 'calc.exe',
  paint: 'mspaint.exe',
  mspaint: 'mspaint.exe',
  画图: 'mspaint.exe',
  explorer: 'explorer.exe',
  资源管理器: 'explorer.exe',
  文件资源管理器: 'explorer.exe',
  excel: 'assoc:.xlsx',
  et: 'assoc:.xlsx',
  表格: 'assoc:.xlsx',
  wps表格: 'assoc:.xlsx',
  word: 'assoc:.docx',
  winword: 'assoc:.docx',
  wps: 'assoc:.docx',
  文字: 'assoc:.docx',
  wps文字: 'assoc:.docx',
  powerpoint: 'assoc:.pptx',
  powerpnt: 'assoc:.pptx',
  ppt: 'assoc:.pptx',
  wpp: 'assoc:.pptx',
  演示: 'assoc:.pptx',
  wps演示: 'assoc:.pptx',
};
/** 只写了程序名（chrome、WeChat）：交给系统按「运行」对话框的规矩找 */
const BARE_APP = /^[\w.-]{1,60}$/;

const REAL_INPUT_GAP_MS = 800;
const OWNER_HOLD_MS = 20_000;
const CONFIRM_TTL_MS = 3 * 60_000;

/** 帮手进程：一行一个 JSON 请求、一行一个回复 */
export class UiaHelper {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, { resolve: (r: HelperReply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private seq = 0;
  private starting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly exe: string,
    private readonly opts: { idleMs?: number; spawnImpl?: typeof spawn } = {},
  ) {}

  available(): boolean {
    return existsSync(this.exe);
  }

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<HelperReply> {
    await this.ensure();
    const child = this.child;
    if (!child) throw Object.assign(new Error(tr('操控电脑的帮手程序没有起来')), { status: 503 });
    const id = ++this.seq;
    this.bumpIdle();
    return new Promise<HelperReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 多半是卡在一个没响应的程序上：杀掉帮手，下次重开
        this.kill();
        reject(Object.assign(new Error(tr('操控电脑等了 {s} 秒没有回音（那个程序可能卡住了），已经重置，可以再试一次', { s: Math.round(timeoutMs / 1000) })), { status: 504 }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...args, id, op })}\n`);
    });
  }

  /** stop / resume 不排队：帮手的读线程立刻处理，正在等待的操作会停下 */
  signal(op: 'stop' | 'resume'): void {
    try {
      this.child?.stdin.write(`${JSON.stringify({ op })}\n`);
    } catch {
      /* 帮手已经退出 */
    }
  }

  kill(): void {
    const child = this.child;
    this.child = null;
    this.starting = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(tr('操控电脑的帮手程序退出了，可以再试一次')), { status: 503 }));
    }
    this.pending.clear();
    try {
      child?.kill();
    } catch {
      /* 已经退出 */
    }
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.kill(), this.opts.idleMs ?? 10 * 60_000);
    this.idleTimer.unref?.();
  }

  private ensure(): Promise<void> {
    if (this.child) return Promise.resolve();
    if (this.starting) return this.starting;
    if (!this.available()) return Promise.reject(Object.assign(new Error(tr('没找到操控电脑的帮手程序（maban-uia.exe），这个版本用不了操控电脑')), { status: 503 }));
    const start = new Promise<void>((resolve, reject) => {
      // 当前目录放在帮手自己的目录：launch 只写程序名时系统会先在当前目录里找，别让它找到别处的同名程序
      const child = (this.opts.spawnImpl ?? spawn)(this.exe, [], { cwd: path.dirname(this.exe), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as ChildProcessWithoutNullStreams;
      let ready = false;
      const fail = (why: string) => {
        if (ready) return;
        reject(Object.assign(new Error(tr('操控电脑的帮手程序起不来：{why}', { why })), { status: 503 }));
      };
      const timer = setTimeout(() => {
        fail(tr('10 秒内没有就绪'));
        try {
          child.kill();
        } catch {
          /* 忽略 */
        }
      }, 10_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        fail(e.message);
      });
      child.on('exit', () => {
        if (this.child === child) this.kill();
      });
      child.stderr.on('data', () => undefined);
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let msg: HelperReply;
        try {
          msg = JSON.parse(line) as HelperReply;
        } catch {
          return;
        }
        if (!ready && msg.ready) {
          ready = true;
          clearTimeout(timer);
          this.child = child;
          resolve();
          return;
        }
        if (typeof msg.id !== 'number') return;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
      });
    }).finally(() => {
      this.starting = null;
    });
    this.starting = start;
    return start;
  }
}

class ComputerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ComputerHooks {
  /** 设置里「让码班操控这台电脑」开没开 */
  enabled: () => Promise<boolean>;
  /** 码班自己的进程号（主进程和它的子进程）：这些窗口不让碰 */
  ownPids: () => number[];
  /** 测试注入：不传就用真的屏幕提示 */
  overlay?: OverlayLike;
  /** 测试注入：程序怎么启动 */
  launch?: (target: string, kind: 'app' | 'file') => Promise<void>;
  /** 测试注入：当成哪个系统 */
  platform?: string;
  /** 用户正在用鼠标键盘时，要动真鼠标键盘的一步最多等多久（毫秒，默认 2500） */
  idleWaitMs?: number;
}

export interface OverlayLike {
  working(label: string, intent: string): void;
  highlight(rect: { x: number; y: number; w: number; h: number }, intent: string): void;
  stopped(): void;
  hide(): void;
  /** 动真鼠标的那一会儿让提示条不接鼠标（点击穿过它落到下面的程序上） */
  passThrough?(on: boolean): void;
}

type Target = { window: WindowInfo; element?: { line: string; name: string; type: string; visible: boolean; rect: { x: number; y: number; w: number; h: number }; clickBackground: boolean; doubleBackground: boolean; typeBackground: boolean } };

export class ComputerUse {
  private chain: Promise<unknown> = Promise.resolve();
  private owner: { key: string; label: string; at: number } | null = null;
  private stoppedAt: { at: number; how: string } | null = null;
  private readonly confirmations = new Map<string, { sig: string; at: number }>();

  constructor(
    private readonly helper: UiaHelper,
    private readonly hooks: ComputerHooks,
  ) {}

  /** 用户叫停：正在等的操作马上停下，之后的操作都拒绝，直到用户在对话里再说话 */
  stop(how: 'shortcut' | 'button' | 'settings'): void {
    this.stoppedAt = { at: Date.now(), how };
    this.helper.signal('stop');
    this.hooks.overlay?.stopped();
  }

  isStopped(): boolean {
    return this.stoppedAt !== null;
  }

  resume(): void {
    this.stoppedAt = null;
    this.helper.signal('resume');
  }

  dispose(): void {
    this.helper.kill();
    this.hooks.overlay?.hide();
  }

  async handle(raw: unknown): Promise<ComputerReply> {
    try {
      const req = parseComputerRequest(raw);
      if ((this.hooks.platform ?? process.platform) !== 'win32') throw new ComputerError(tr('操控电脑目前只支持 Windows'), 503);
      if (!(await this.hooks.enabled())) throw new ComputerError(tr('操控电脑没有打开：请用户在「设置 → 操控电脑」里打开'), 403);
      if (!this.helper.available()) throw new ComputerError(tr('没找到操控电脑的帮手程序（maban-uia.exe），这个版本用不了操控电脑'), 503);
      if (this.stoppedAt) {
        if ((req.userMessageAt ?? 0) > this.stoppedAt.at) this.resume();
        else {
          throw new ComputerError(
            this.stoppedAt.how === 'shortcut'
              ? tr('用户按了 Ctrl+Alt+Esc，叫停了操控电脑。先别再操作，问用户要不要继续；用户回复以后才能接着操作')
              : tr('用户叫停了操控电脑。先别再操作，问用户要不要继续；用户回复以后才能接着操作'),
            423,
          );
        }
      }
      const key = `${req.taskId}#${req.runId ?? 'lead'}`;
      const label = req.actorLabel || (req.scope === 'worker' ? tr('工人') : tr('班头'));
      const now = Date.now();
      if (this.owner && this.owner.key !== key && now - this.owner.at < OWNER_HOLD_MS) {
        throw new ComputerError(tr('电脑正在被「{label}」操作（{s} 秒前还在用），等它做完再来', { label: this.owner.label, s: Math.round((now - this.owner.at) / 1000) }), 409);
      }
      this.owner = { key, label, at: now };
      const run = this.chain.then(() => this.run(req, label));
      this.chain = run.catch(() => undefined);
      const body = await run;
      if (this.owner?.key === key) this.owner.at = Date.now();
      return { status: 200, body };
    } catch (e) {
      const err = e as Error & { status?: number; extra?: Record<string, unknown> };
      return { status: err.status ?? 500, body: { ok: false, error: err.message.slice(0, 800), ...(err.extra ?? {}) } };
    }
  }

  private async run(req: ComputerRequest, label: string): Promise<Record<string, unknown>> {
    if (req.intent || req.action !== 'windows') this.hooks.overlay?.working(label, req.intent ?? '');
    if (req.action === 'batch') return this.batch(req, label);
    if (req.action === 'windows') return this.windows();
    if (req.action === 'launch') return this.launch(req);
    const out = await this.step(req, req.confirmed);
    return { ok: true, ...out };
  }

  // ---------------------------------------------------------------- 窗口

  private async windowList(): Promise<WindowInfo[]> {
    const r = await this.call('windows', {}, 10_000);
    const own = new Set(this.hooks.ownPids());
    return ((r.windows as WindowInfo[]) ?? []).filter((w) => !own.has(w.pid));
  }

  private async windows(): Promise<Record<string, unknown>> {
    const list = await this.windowList();
    return { ok: true, message: formatWindows(list), windows: list };
  }

  private async launch(req: ComputerRequest): Promise<Record<string, unknown>> {
    const raw = String(req.app ?? '').trim();
    if (!raw) throw new ComputerError(tr('launch 要写 app：程序名（例如 notepad、excel）、程序的完整路径，或者要打开的文件'), 400);
    const alias = APP_ALIASES[raw.toLowerCase()];
    if (!alias && path.isAbsolute(raw) && !existsSync(raw)) throw new ComputerError(tr('没有这个文件：{path}', { path: raw }), 400);
    const file = !alias && path.isAbsolute(raw) ? raw : null;
    // 要启动的程序：别名、.exe（名字或完整路径）、只写了程序名的（chrome、WeChat，交给系统找）
    let exeName: string | null = null;
    if (alias) exeName = alias;
    else if (file) exeName = /\.exe$/i.test(file) ? file : null;
    else if (/\.exe$/i.test(raw)) exeName = raw;
    else if (BARE_APP.test(raw)) exeName = `${raw}.exe`;
    if (file && !exeName && RUNNABLE_EXT.test(file)) throw new ComputerError(tr('{name} 是脚本、安装包或快捷方式，等于运行命令，不能用操控电脑打开；要运行就用命令行工具（会走权限审批）', { name: path.basename(file) }), 403);
    const procName = path
      .basename(exeName ?? '')
      .replace(/\.exe$/i, '')
      .toLowerCase();
    if (exeName && BLOCKED_PROCESSES.has(procName)) throw new ComputerError(tr('{name} 不让用操控电脑打开：命令行有自己的工具，密码和系统安全相关的程序码班不碰', { name: path.basename(exeName) }), 403);
    if (!exeName && !file) throw new ComputerError(tr('不认识「{app}」：写程序名（notepad、calc、excel、word、powerpoint、wps、explorer）、.exe 的完整路径，或者要打开的文件的完整路径', { app: raw }), 400);
    const before = new Set((await this.windowList()).map((w) => w.hwnd));
    if (file && statSync(file).isDirectory()) await this.openWith(file, 'file');
    else if (exeName) await this.openWith(exeName, 'app');
    else await this.openWith(file!, 'file');
    // 等新窗口出来（默认最多 15 秒）
    const waitMs = Math.min(30_000, Math.max(2_000, req.timeoutMs ?? 15_000));
    const deadline = Date.now() + waitMs;
    let fresh: WindowInfo | undefined;
    while (Date.now() < deadline) {
      await sleep(300);
      fresh = (await this.windowList()).find((w) => !before.has(w.hwnd));
      if (fresh) break;
    }
    if (!fresh) return { ok: true, message: tr('已经叫系统打开「{app}」，但 {s} 秒内没看到新窗口（可能是已经开着的程序被切到前台了），先 windows 看一眼', { app: raw, s: Math.round(waitMs / 1000) }) };
    await sleep(500);
    const snap = await this.call('snapshot', { window: fresh.id }, 20_000);
    return { ok: true, message: `${tr('打开了')} ${windowLine(fresh)}\n${snapshotText(snap)}`, window: fresh };
  }

  private async openWith(target: string, kind: 'app' | 'file'): Promise<void> {
    if (this.hooks.launch) return this.hooks.launch(target, kind);
    if (kind === 'file') {
      const err = await shell.openPath(target);
      if (err) throw new ComputerError(tr('打不开：{err}', { err }), 400);
      return;
    }
    // 程序交给帮手用系统的 ShellExecute 开：认 App Paths 里登记的程序（WPS、Chrome 这些不在 PATH 里），也认「打开某类文件的程序」
    await this.call('launch', { target }, 20_000);
  }

  // ---------------------------------------------------------------- 单步

  private async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<HelperReply> {
    const r = await this.helper.call(op, args, timeoutMs);
    if (!r.ok) {
      const status =
        r.code === 'no_ref' || r.code === 'no_window' || r.code === 'stale' || r.code === 'bad_request' || r.code === 'no_option' || r.code === 'no_shot' || r.code === 'no_app'
          ? 400
          : r.code === 'stopped' || r.code === 'input_blocked'
            ? 423
            : r.code === 'timeout'
              ? 504
              : 422;
      throw new ComputerError(String(r.error ?? tr('操作没成功')), status, { code: r.code });
    }
    return r;
  }

  /** 这一步落在哪个窗口、哪个控件上；码班不碰的窗口在这里拦下 */
  private async target(s: ComputerStep): Promise<Target> {
    let t: Target;
    if (typeof s.ref === 'number' && s.action !== 'snapshot' && s.action !== 'press') {
      // ignore：码班自己的提示条、亮圈盖在控件上不算看不见
      const e = await this.call('element', { ref: s.ref, ignore: this.hooks.ownPids() }, 10_000);
      const rect = { x: Number(e.x) || 0, y: Number(e.y) || 0, w: Number(e.w) || 0, h: Number(e.h) || 0 };
      t = {
        window: e.window as WindowInfo,
        element: {
          line: String(e.line ?? ''),
          name: String(e.name ?? ''),
          type: String(e.type ?? ''),
          visible: e.visible === true,
          rect,
          clickBackground: e.clickBackground === true,
          doubleBackground: e.doubleBackground === true,
          typeBackground: e.typeBackground === true,
        },
      };
    } else if (typeof s.ref === 'number' && s.action === 'snapshot') {
      const e = await this.call('element', { ref: s.ref }, 10_000);
      t = { window: e.window as WindowInfo };
    } else {
      const w = await this.call('window', s.window ? { window: s.window } : {}, 10_000);
      t = { window: w.window as WindowInfo };
    }
    const proc = t.window.process.toLowerCase();
    if (this.hooks.ownPids().includes(t.window.pid)) throw new ComputerError(tr('这是码班自己的窗口，不能用操控电脑去点。先 windows 列出别的窗口，用 window 指定要操作的那个'), 403);
    if (BLOCKED_PROCESSES.has(proc)) throw new ComputerError(tr('{name} 不让操作：命令行有自己的工具（会走权限审批），密码和系统安全相关的程序码班不碰', { name: t.window.process }), 403);
    return t;
  }

  /** 撤不回的操作：要用户确认的话返回一句话说明 */
  private riskOf(s: ComputerStep, t: Target, pointName?: string): string | null {
    const proc = t.window.process.toLowerCase();
    const app = tr('{proc}「{title}」', { proc: t.window.process, title: t.window.title.slice(0, 40) });
    const name = t.element?.name ?? pointName ?? '';
    const clicking = s.action === 'click' || (s.action === 'select' && !s.value);
    if (clicking && name && RISKY_NAME.test(name)) return tr('在 {app}里点「{name}」', { app, name: name.slice(0, 40) });
    if (MESSENGERS.has(proc)) {
      const keys = (s.keys ?? '').toLowerCase().replace(/\s+/g, '');
      if (s.action === 'press' && /(^|\+)(enter|return)$|^alt\+s$|^ctrl\+s$/.test(keys)) return tr('在 {app}里按 {keys}（会把消息发出去）', { app, keys: s.keys ?? '' });
      if (s.action === 'type' && s.submit) return tr('在 {app}里输入并按回车（会把消息发出去）', { app });
    }
    if (s.action === 'press' && /shift\+(delete|del)$/i.test((s.keys ?? '').replace(/\s+/g, ''))) return tr('在 {app}里按 {keys}（永久删除，不进回收站）', { app, keys: s.keys ?? '' });
    return null;
  }

  private signature(s: ComputerStep): string {
    return JSON.stringify([s.action, s.window ?? null, s.ref ?? null, s.keys ?? null, s.text ?? null, s.value ?? null, s.x ?? null, s.y ?? null, s.submit ?? null, s.double ?? null]);
  }

  private needConfirm(s: ComputerStep, summary: string, t: Target, extra: string[] = []): never {
    const token = randomBytes(8).toString('hex');
    const now = Date.now();
    for (const [k, v] of this.confirmations) if (now - v.at > CONFIRM_TTL_MS) this.confirmations.delete(k);
    this.confirmations.set(token, { sig: this.signature(s), at: now });
    const detail = [
      tr('窗口：{w}', { w: windowLine(t.window) }),
      ...(t.element ? [tr('控件：{line}', { line: t.element.line })] : []),
      ...(s.text ? [tr('要输入：{text}', { text: s.text.slice(0, 500) })] : []),
      ...(s.keys ? [tr('要按：{keys}', { keys: s.keys })] : []),
      ...extra,
    ].join('\n');
    throw new ComputerError(tr('这一步要用户确认：{summary}', { summary }), 200, { needsConfirm: { token, summary, detail } });
  }

  private confirmedOk(s: ComputerStep, token: string | undefined): boolean {
    if (!token) return false;
    const c = this.confirmations.get(token);
    if (!c || Date.now() - c.at > CONFIRM_TTL_MS || c.sig !== this.signature(s)) return false;
    this.confirmations.delete(token);
    return true;
  }

  /** 要动真鼠标键盘之前：用户这会儿在用电脑的话等一下，免得打字打到用户正在用的窗口里 */
  private async waitUserIdle(): Promise<void> {
    const deadline = Date.now() + (this.hooks.idleWaitMs ?? 2_500);
    for (;;) {
      const r = await this.call('userActive', {}, 5_000);
      if (r.locked === true) {
        throw new ComputerError(tr('电脑锁屏了：这一步要用真鼠标键盘，锁屏时做不了。换成按控件编号操作（不用真鼠标键盘），或者等用户解锁'), 423);
      }
      const idle = Number(r.idleMs) || 0;
      if (r.byUs === true || idle >= REAL_INPUT_GAP_MS) return;
      if (Date.now() > deadline) {
        throw new ComputerError(tr('用户正在用鼠标键盘，这一步要用真鼠标键盘，所以先没做。过一会儿再试，或者请用户停一下手'), 409);
      }
      await sleep(Math.min(300, REAL_INPUT_GAP_MS - idle + 50));
    }
  }

  private async step(s: ComputerStep, confirmed: string | undefined, inBatch = false): Promise<Record<string, unknown>> {
    if (s.action === 'wait' && !s.window) {
      // 不指定窗口的等待：在所有窗口里等，不用先认前台窗口（前台可能就是码班自己）
      const r = await this.call('wait', { text: s.text, ms: s.ms, timeoutMs: s.timeoutMs, exclude: this.hooks.ownPids() }, Math.min(35_000, (s.timeoutMs ?? s.ms ?? 10_000) + 5_000));
      return { message: formatOutcome(String(r.found ?? tr('等完了')), r) };
    }
    const t = await this.target(s);
    let pointName: string | undefined;
    const coords = s.action === 'click' && typeof s.x === 'number' && typeof s.y === 'number' && typeof s.ref !== 'number';
    if (coords) {
      if (!s.window) throw new ComputerError(tr('按坐标点要同时给 window（截图的那个窗口）和 x、y'), 400);
      const at = await this.call('elementAt', { window: s.window, x: s.x, y: s.y }, 10_000);
      pointName = String(at.name ?? '');
    }
    const risk = s.action === 'snapshot' || s.action === 'screenshot' || s.action === 'wait' || s.action === 'focus' ? null : this.riskOf(s, t, pointName);
    if (risk && !this.confirmedOk(s, confirmed)) {
      if (inBatch) throw new ComputerError(tr('这一步要用户确认（{risk}），所以停在这里没做。单独调用这一步（不要放在 batch 里），码班会请用户确认', { risk }), 409, { needsConfirmInBatch: true });
      this.needConfirm(s, risk, t);
    }
    const realInput =
      s.action === 'press' ||
      coords ||
      (s.action === 'click' && (s.right || (s.double ? !t.element?.doubleBackground : !t.element?.clickBackground))) ||
      (s.action === 'type' && (!t.element || !t.element.typeBackground || s.submit === true));
    if (realInput) await this.waitUserIdle();
    if (t.element && t.element.visible && t.element.rect.w > 0) this.hooks.overlay?.highlight(t.element.rect, s.intent ?? '');
    if (!realInput) return this.perform(s, t, coords, pointName);
    // 要动真鼠标键盘的这一步：屏幕上方的提示条暂时不接鼠标，正好挡在要点的地方也点得到下面的程序
    this.hooks.overlay?.passThrough?.(true);
    try {
      return await this.perform(s, t, coords, pointName);
    } finally {
      this.hooks.overlay?.passThrough?.(false);
    }
  }

  private async perform(s: ComputerStep, t: Target, coords: boolean, pointName: string | undefined): Promise<Record<string, unknown>> {
    const w = t.window.id;
    let r: HelperReply;
    let did: string;
    switch (s.action) {
      case 'snapshot':
        r = await this.call('snapshot', typeof s.ref === 'number' ? { ref: s.ref } : { window: w }, 25_000);
        return { message: `${windowLine(r.window as WindowInfo)}\n${snapshotText(r)}`, window: r.window };
      case 'screenshot': {
        r = await this.call('screenshot', { window: w, marks: true }, 20_000);
        return {
          message: tr('截了 {w} 的图（{width}×{height}）。图上粉色框里的数字是控件编号，可以直接 click 那个 ref；没有编号的地方用 click 的 window、x、y（按这张图的像素）。', { w: windowLine(r.window as WindowInfo), width: Number(r.width), height: Number(r.height) }),
          image: r.image,
          imageMime: 'image/jpeg',
          imageWidth: r.width,
          imageHeight: r.height,
          window: r.window,
        };
      }
      case 'wait':
        r = await this.call('wait', { ...(s.window ? { window: w } : {}), text: s.text, ms: s.ms, timeoutMs: s.timeoutMs }, Math.min(35_000, (s.timeoutMs ?? s.ms ?? 10_000) + 5_000));
        return { message: formatOutcome(String(r.found ?? tr('等完了')), r) };
      case 'focus':
        r = await this.call('focus', { window: w }, 10_000);
        return { message: r.focused ? `${tr('切到前台了：')}${windowLine(r.window as WindowInfo)}` : tr('没能把窗口切到前台（系统不让），需要键盘输入的操作可能会失败') };
      case 'close':
        r = await this.call('close', { window: w }, 15_000);
        return {
          message: r.closed
            ? `${tr('关掉了')} {w${w}}${formatWindows((r.windows as WindowInfo[]) ?? [], this.hooks.ownPids())}`
            : tr('窗口还在：程序可能弹了「要不要保存」之类的对话框，先 windows 和 snapshot 看一眼'),
        };
      case 'press':
        r = await this.call('keys', { window: w, keys: s.keys, repeat: s.amount }, 15_000);
        did = tr('按了 {keys}', { keys: s.keys ?? '' });
        break;
      case 'type':
        if (typeof s.ref === 'number') {
          r = await this.call('act', { ref: s.ref, kind: 'type', text: s.text ?? '', clear: s.clear !== false, submit: s.submit === true }, 20_000);
          did = tr('在 {target} 里输入了「{text}」', { target: t.element?.line ?? `[${s.ref}]`, text: clip(s.text ?? '', 60) });
        } else {
          r = await this.call('text', { window: w, text: s.text ?? '', submit: s.submit === true }, 20_000);
          did = tr('往当前焦点输入了「{text}」', { text: clip(s.text ?? '', 60) });
        }
        break;
      case 'select':
        r = await this.call('act', { ref: s.ref, kind: 'select', value: s.value }, 15_000);
        did = s.value ? tr('在 {target} 里选了「{value}」', { target: t.element?.line ?? `[${s.ref}]`, value: s.value }) : tr('选中了 {target}', { target: t.element?.line ?? `[${s.ref}]` });
        break;
      case 'scroll':
        r = await this.call('act', { ref: s.ref, kind: s.direction === 'into' ? 'scrollIntoView' : 'scroll', direction: s.direction ?? 'down', amount: s.amount ?? 1 }, 15_000);
        did = tr('滚动了 {target}', { target: t.element?.line ?? `[${s.ref}]` });
        break;
      case 'click':
        if (coords) {
          r = await this.call('clickAt', { window: w, x: s.x, y: s.y, double: s.double === true, button: s.right ? 'right' : 'left' }, 15_000);
          did = tr('按坐标 ({x}, {y}) 点了{what}', { x: s.x ?? 0, y: s.y ?? 0, what: pointName ? tr('「{name}」', { name: clip(pointName, 30) }) : '' });
        } else {
          if (typeof s.ref !== 'number') throw new ComputerError(tr('click 要给 ref（控件编号），或者 window + x + y（截图上的坐标）'), 400);
          r = await this.call('act', { ref: s.ref, kind: s.right ? 'right' : s.double ? 'double' : 'click' }, 15_000);
          did = tr('点了 {target}', { target: t.element?.line ?? `[${s.ref}]` });
        }
        break;
      default:
        throw new ComputerError(tr('不认识的操作：{action}', { action: s.action }), 400);
    }
    return { message: formatOutcome(`${did}${methodNote(String(r.method ?? ''))}`, r), window: r.window, changes: r.changes };
  }

  // ---------------------------------------------------------------- 批量

  private async batch(req: ComputerRequest, label: string): Promise<Record<string, unknown>> {
    const steps = req.steps ?? [];
    if (steps.length === 0) throw new ComputerError(tr('batch 要给 steps：一组按顺序做的步骤'), 400);
    if (steps.length > 20) throw new ComputerError(tr('batch 一次最多 20 步'), 400);
    const lines: string[] = [];
    let last: Record<string, unknown> | null = null;
    for (let k = 0; k < steps.length; k++) {
      const s = { ...steps[k], window: steps[k].window ?? req.window };
      if (this.stoppedAt) {
        lines.push(tr('第 {n} 步起没做：用户叫停了操控电脑', { n: k + 1 }));
        break;
      }
      this.hooks.overlay?.working(label, s.intent ?? req.intent ?? '');
      try {
        last = await this.step(s, undefined, true);
        lines.push(`${k + 1}. ${String(last.message ?? '').split('\n')[0]}`);
      } catch (e) {
        const msg = (e as Error).message;
        lines.push(`${k + 1}. ${tr('没成功：{msg}', { msg })}`);
        if (k + 1 < steps.length) lines.push(tr('后面 {n} 步没做。看清楚原因再决定接下来怎么做', { n: steps.length - k - 1 }));
        return { ok: true, partial: true, message: [tr('批量操作停在第 {n} 步', { n: k + 1 }), ...lines].join('\n') };
      }
    }
    const tail = last && typeof last.message === 'string' ? last.message.split('\n').slice(1).join('\n') : '';
    return { ok: true, message: [tr('批量操作做完了 {n} 步', { n: steps.length }), ...lines, ...(tail ? [tail] : [])].join('\n') };
  }
}

// ---------------------------------------------------------------- 给模型看的文字（不翻译）

function windowLine(w: WindowInfo): string {
  const size = `${w.w}×${w.h}`;
  const state = w.minimized ? '，最小化了' : w.foreground ? '，在前台' : '';
  return `{w${w.id}}「${clip(w.title || '(无标题)', 60)}」（${w.process}，${size}${state}）`;
}

function formatWindows(list: WindowInfo[], ownPids: number[] = []): string {
  const own = new Set(ownPids);
  const shown = list.filter((w) => !own.has(w.pid));
  if (shown.length === 0) return '\n现在没有别的打开着的窗口。';
  const lines = shown.slice(0, 40).map((w) => `${windowLine(w)}${BLOCKED_PROCESSES.has(w.process.toLowerCase()) ? ' 〔不让操作〕' : ''}`);
  return `\n打开着的窗口（{w编号} 用在 window 参数上，从上到下是叠放顺序）：\n${lines.join('\n')}${shown.length > 40 ? `\n……还有 ${shown.length - 40} 个` : ''}`;
}

function snapshotText(r: HelperReply): string {
  const text = String(r.text ?? '').trimEnd();
  const notes: string[] = [];
  if (r.truncated) notes.push(`控件太多，只列了前 ${Number(r.shown)} 个（共 ${Number(r.count)} 个）：用 snapshot 的 ref 只看某一块`);
  if (Number(r.offscreen) > 0) notes.push(`还有 ${Number(r.offscreen)} 个列表项滚出去了，scroll 或者 scroll direction=into 滚到它`);
  const w = r.window as WindowInfo | undefined;
  if (w?.minimized) notes.push('窗口最小化了，先 focus 把它恢复');
  if (!text) notes.push('读不到这个窗口里的控件（自绘界面、游戏、远程桌面常见）：用 screenshot 看图，按坐标点');
  return [text, ...notes].filter(Boolean).join('\n');
}

function methodNote(method: string): string {
  if (method === 'invoke' || method === 'toggle' || method === 'select' || method === 'value' || method === 'expand' || method === 'collapse' || method === 'default' || method === 'scroll' || method === 'scrollIntoView' || method === 'focus') {
    return '（用控件接口，没动鼠标）';
  }
  if (method.startsWith('mouse')) return '（用了真鼠标）';
  if (method.startsWith('keyboard') || method.endsWith('+enter')) return '（用了键盘）';
  return '';
}

function formatOutcome(head: string, r: HelperReply): string {
  const lines = [head];
  const changes = Array.isArray(r.changes) ? (r.changes as string[]) : [];
  if (changes.length) lines.push('这一步之后的变化：', ...changes.map((c) => `- ${c}`));
  else lines.push('这一步之后看不出变化：可能没生效，或者程序还在处理。先 snapshot 或 screenshot 看一眼，别对同一处连着点；接口点不动的控件可以换 press 或者按坐标点。');
  if (typeof r.openedSnapshot === 'string' && r.openedSnapshot.trim()) {
    const opened = (r.opened as WindowInfo[] | undefined)?.[0];
    const id = opened ? ` {w${opened.id}}` : '';
    lines.push(opened?.popup ? `弹出的菜单或列表${id}里的选项（直接 click 这些 ref）：` : `新窗口${id} 的控件：`, r.openedSnapshot.trimEnd());
  }
  return lines.join('\n');
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 请求解析

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const str = (v: unknown, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);

function parseStep(o: Record<string, unknown>, allowBatch: boolean): ComputerStep {
  const action = String(o.action ?? '');
  if (!(COMPUTER_ACTIONS as readonly string[]).includes(action) || (!allowBatch && !STEP_ACTIONS.has(action))) {
    throw new ComputerError(allowBatch ? tr('action 只能是 {list}', { list: COMPUTER_ACTIONS.join(' / ') }) : tr('batch 里的步骤只能是 {list}', { list: [...STEP_ACTIONS].join(' / ') }), 400);
  }
  const s: ComputerStep = { action: action as ComputerAction };
  const n = { window: num(o.window), ref: num(o.ref), x: num(o.x), y: num(o.y), amount: num(o.amount), ms: num(o.ms), timeoutMs: num(o.timeoutMs) };
  for (const [k, v] of Object.entries(n)) if (v !== undefined) (s as unknown as Record<string, unknown>)[k] = Math.round(v);
  const t = { text: str(o.text, 20_000), value: str(o.value, 500), keys: str(o.keys, 60), direction: str(o.direction, 10), intent: str(o.intent, 120) };
  for (const [k, v] of Object.entries(t)) if (v !== undefined) (s as unknown as Record<string, unknown>)[k] = v;
  const b = { clear: bool(o.clear), submit: bool(o.submit), double: bool(o.double), right: bool(o.right) };
  for (const [k, v] of Object.entries(b)) if (v !== undefined) (s as unknown as Record<string, unknown>)[k] = v;
  return s;
}

export function parseComputerRequest(raw: unknown): ComputerRequest {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const taskId = typeof o.taskId === 'string' ? o.taskId : '';
  if (!taskId) throw new ComputerError(tr('缺少 taskId'), 400);
  const step = parseStep(o, true);
  const req: ComputerRequest = { ...step, taskId, scope: o.scope === 'worker' ? 'worker' : 'supervisor' };
  if (typeof o.runId === 'string') req.runId = o.runId;
  if (typeof o.actorLabel === 'string') req.actorLabel = o.actorLabel.slice(0, 40);
  if (typeof o.app === 'string') req.app = o.app.slice(0, 1000);
  if (typeof o.confirmed === 'string') req.confirmed = o.confirmed.slice(0, 64);
  const um = num(o.userMessageAt);
  if (um !== undefined) req.userMessageAt = um;
  if (req.action === 'batch') {
    if (!Array.isArray(o.steps)) throw new ComputerError(tr('batch 要给 steps：一组按顺序做的步骤'), 400);
    req.steps = o.steps.slice(0, 21).map((x) => parseStep(x && typeof x === 'object' ? (x as Record<string, unknown>) : {}, false));
  }
  return req;
}

// ---------------------------------------------------------------- 屏幕上的提示

/** 帮手所在的位置：开发时在 desktop/dist/native，装好的程序在 app.asar.unpacked 里（asar 里面的 exe 启动不了） */
export function helperPath(distDir: string): string {
  return path.join(distDir, 'native', 'maban-uia.exe').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

const PILL_HTML = (stopLabel: string, hint: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden;font:13px "Microsoft YaHei UI","Segoe UI",system-ui,sans-serif;user-select:none}
.pill{display:flex;align-items:center;gap:10px;margin:4px;padding:7px 8px 7px 14px;border-radius:999px;background:rgba(16,22,30,.92);color:#eef3f8;box-shadow:0 6px 24px rgba(0,0,0,.35);border:1px solid rgba(98,216,190,.55)}
.dot{width:8px;height:8px;border-radius:50%;background:#62d8be;flex:none;animation:p 1.2s infinite}
@keyframes p{50%{opacity:.35}}
.text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hint{color:#8798aa;font-size:12px;white-space:nowrap}
button{flex:none;border:0;border-radius:999px;padding:5px 12px;background:#e5484d;color:#fff;font:inherit;font-weight:600;cursor:pointer}
.stopped .dot{background:#e5484d;animation:none}.stopped button{display:none}
</style></head><body><div class="pill" id="pill"><span class="dot"></span><span class="text" id="t"></span><span class="hint" id="h">${hint}</span><button onclick="document.title='stop:'+Date.now()">${stopLabel}</button></div>
<script>window.setText=function(t,stopped){document.getElementById('t').textContent=t;document.getElementById('pill').className=stopped?'pill stopped':'pill';if(stopped)document.getElementById('h').textContent='';}</script></body></html>`;

const BOX_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden;font:12px "Microsoft YaHei UI","Segoe UI",system-ui,sans-serif}
.box{position:absolute;border:2px solid #62d8be;border-radius:6px;box-shadow:0 0 0 3px rgba(98,216,190,.25);animation:f 1.6s forwards}
.label{position:absolute;max-width:420px;padding:3px 8px;border-radius:6px;background:rgba(16,22,30,.92);color:#eef3f8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;animation:f 1.6s forwards}
@keyframes f{0%{opacity:0}12%{opacity:1}75%{opacity:1}100%{opacity:0}}
</style></head><body><div class="box" id="b"></div><div class="label" id="l"></div>
<script>window.show=function(x,y,w,h,text){var b=document.getElementById('b'),l=document.getElementById('l');[b,l].forEach(function(e){e.style.animation='none';e.offsetHeight;e.style.animation='';});b.style.left=x+'px';b.style.top=y+'px';b.style.width=w+'px';b.style.height=h+'px';l.style.display=text?'block':'none';l.textContent=text;l.style.left=x+'px';l.style.top=(y>30?y-28:y+h+6)+'px';}</script></body></html>`;

/** 「码班正在操作电脑」的提示条、要点的控件周围亮一圈；Ctrl+Alt+Esc 停止 */
export class ComputerOverlay implements OverlayLike {
  private pill: BrowserWindow | null = null;
  private box: BrowserWindow | null = null;
  private hideTimer: NodeJS.Timeout | null = null;
  private shortcut = false;
  private lastText = '';

  constructor(private readonly onStop: (how: 'shortcut' | 'button') => void) {}

  working(label: string, intent: string): void {
    const text = intent ? tr('{label}正在操作电脑：{intent}', { label, intent }) : tr('{label}正在操作电脑', { label });
    this.showPill(text, false);
    this.scheduleHide(8_000);
  }

  stopped(): void {
    this.showPill(tr('已停止操控电脑，在对话里回复码班后才会继续'), true);
    this.scheduleHide(5_000);
  }

  highlight(rect: { x: number; y: number; w: number; h: number }, intent: string): void {
    try {
      const dip = screen.screenToDipRect(null, { x: rect.x, y: rect.y, width: rect.w, height: rect.h });
      const pad = 40;
      const area = screen.getDisplayMatching(dip).bounds;
      const bounds = {
        x: Math.max(area.x, Math.round(dip.x - pad)),
        y: Math.max(area.y, Math.round(dip.y - pad)),
        width: Math.min(area.width, Math.round(dip.width + pad * 2 + 360)),
        height: Math.min(area.height, Math.round(dip.height + pad * 2)),
      };
      const box = this.ensureBox();
      box.setBounds(bounds);
      const js = `show(${Math.round(dip.x - bounds.x - 3)},${Math.round(dip.y - bounds.y - 3)},${Math.round(dip.width + 6)},${Math.round(dip.height + 6)},${JSON.stringify(intent)})`;
      void box.webContents.executeJavaScript(js).catch(() => undefined);
      box.showInactive();
      box.moveTop();
    } catch {
      /* 提示只是给人看的，出错不影响操作 */
    }
  }

  hide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.pill?.hide();
    this.box?.hide();
    this.setShortcut(false);
  }

  passThrough(on: boolean): void {
    try {
      if (this.pill && !this.pill.isDestroyed()) this.pill.setIgnoreMouseEvents(on);
    } catch {
      /* 同上 */
    }
  }

  private scheduleHide(ms: number): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.hide(), ms);
    this.hideTimer.unref?.();
  }

  private setShortcut(on: boolean): void {
    if (on === this.shortcut) return;
    try {
      if (on) this.shortcut = globalShortcut.register('Control+Alt+Escape', () => this.onStop('shortcut'));
      else {
        globalShortcut.unregister('Control+Alt+Escape');
        this.shortcut = false;
      }
    } catch {
      this.shortcut = false;
    }
  }

  private showPill(text: string, stopped: boolean): void {
    try {
      const pill = this.ensurePill();
      const work = screen.getPrimaryDisplay().workArea;
      const width = 560;
      pill.setBounds({ x: Math.round(work.x + (work.width - width) / 2), y: work.y + 8, width, height: 46 });
      if (text !== this.lastText || stopped) void pill.webContents.executeJavaScript(`setText(${JSON.stringify(text)},${stopped})`).catch(() => undefined);
      this.lastText = text;
      pill.showInactive();
      pill.moveTop();
      this.setShortcut(!stopped);
    } catch {
      /* 同上 */
    }
  }

  private baseWindow(): BrowserWindow {
    const w = new BrowserWindow({
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    return w;
  }

  private ensurePill(): BrowserWindow {
    if (this.pill && !this.pill.isDestroyed()) return this.pill;
    const pill = this.baseWindow();
    pill.webContents.on('page-title-updated', (_e, title) => {
      if (title.startsWith('stop:')) this.onStop('button');
    });
    void pill.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PILL_HTML(tr('停止'), tr('Ctrl+Alt+Esc 停止')))}`);
    this.pill = pill;
    return pill;
  }

  private ensureBox(): BrowserWindow {
    if (this.box && !this.box.isDestroyed()) return this.box;
    const box = this.baseWindow();
    box.setIgnoreMouseEvents(true);
    void box.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BOX_HTML)}`);
    this.box = box;
    return box;
  }
}

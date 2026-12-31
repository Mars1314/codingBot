import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, screen, session, shell, Tray, utilityProcess } from 'electron';
import type { IpcMainInvokeEvent, UtilityProcess } from 'electron';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isAllowedOpenPath, isExternalHttpUrl, isTrustedSender } from './security.js';
import type { BridgeHandle } from './browserBridge.js';
import { startBrowserBridge } from './browserBridge.js';
import { SessionBrowserManager } from './sessionBrowser.js';
import type { SessionBrowserEvent } from './sessionBrowser.js';
import { PresenceTracker, foregroundTitle } from './presence.js';
import { ComputerOverlay, ComputerUse, UiaHelper, helperPath } from './computer.js';
import { OfficeDocs, PdfRenderer } from './office.js';
import { UiVisibilityGuard, quitPromptKind } from './uiHealth.js';

import { getLang, isLang, onLangChange, readSavedLang, setLang, tr } from './i18n.js';
import { desktopThemeColors, isThemePreference } from './appearance.js';
import type { ThemePreference } from './appearance.js';
import { autoUpdater } from 'electron-updater';
import { UpdateManager, releaseUrlOf } from './updater.js';
import type { UpdateState, UpdaterLike } from './updater.js';
// ------------------------------------------------------------------ 布局：开发时在仓库里，打包后在 resources/app 里
// 截图自检在部分显卡上会因 GPU 合成报 UnknownVizError；关掉硬件加速最稳定（不影响正常使用）
if (process.argv.some((a) => a.startsWith('--shots='))) app.disableHardwareAcceleration();
// Windows 上，窗口被别的窗口整个挡住时 Chromium 把它当成看不见，停掉画面：浏览器面板里的网页收不到真实鼠标事件、
// 截不了图（实测每次点击卡 5 秒、点不上）。码班要在你用别的软件时替你操作网页，所以关掉这个遮挡计算。
// 代价是窗口被挡住时界面上的动画照常画，空闲时没有额外开销
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const packagedServer = path.join(__dirname, '..', 'server', 'index.js');
const PACKAGED = existsSync(packagedServer);
const SERVER_ENTRY = PACKAGED ? packagedServer : path.join(__dirname, '..', '..', 'server', 'dist', 'index.js');
const WEB_DIR = PACKAGED ? path.join(__dirname, '..', 'web') : path.join(__dirname, '..', '..', 'web', 'dist');
const STATIC_DIR = path.join(__dirname, '..', 'static');
const DATA_DIR = process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
// 界面语言：托盘在界面加载前就要显示，先按设置文件来；界面起来后通过 app:language 同步
setLang(readSavedLang(DATA_DIR));
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const SELF_TEST = process.argv.find((a) => a.startsWith('--self-test='))?.slice('--self-test='.length);
const SHOTS_DIR = !app.isPackaged ? process.argv.find((a) => a.startsWith('--shots='))?.slice('--shots='.length) : undefined;
/** 验收用：用灌进去的会话把浏览器嵌进主界面截图（不会真去调用模型） */
const EMBED_SHOT = !app.isPackaged ? process.argv.find((a) => a.startsWith('--embed-shot='))?.slice('--embed-shot='.length) : undefined;
/**
 * 验收自动更新用：检查一次更新、下载到「可以安装」为止，把状态写进 <目录>/result.json 后退出，绝不安装。
 * 配合 CODINGBOT_TEST_UPDATE_URL（本地起一个放了 latest.yml 和安装包的 http 服务）测打包后的程序。
 */
const UPDATE_TEST_DIR = process.argv.find((a) => a.startsWith('--update-test='))?.slice('--update-test='.length);
/** 开机自启动时带上它：只进托盘，不弹主窗口 */
const LOGIN_ARGS = ['--hidden'];
const START_HIDDEN = process.argv.includes('--hidden');
/** Windows 登记启动项时带了 --hidden，查的时候也要带上同样的参数，不然认不出是自己登记的 */
const loginItemOn = () => app.getLoginItemSettings(process.platform === 'win32' ? { args: LOGIN_ARGS } : undefined).openAtLogin;
/** macOS 的登录项带不了参数：被登录项拉起来的也只进托盘（菜单栏） */
const startHidden = () => START_HIDDEN || (process.platform === 'darwin' && app.isPackaged && app.getLoginItemSettings().wasOpenedAtLogin === true);

/**
 * 主题偏好：启动时从 settings.json 读 appearance.theme（窗口创建、启动页都要用），
 * 之后界面通过 IPC（app:theme）同步。这里只存偏好值，实际深浅由 nativeTheme.shouldUseDarkColors 决定。
 */
function readSavedTheme(dataDir: string): ThemePreference {
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as { appearance?: { theme?: unknown } };
    return isThemePreference(raw?.appearance?.theme) ? raw.appearance.theme : 'system';
  } catch {
    return 'system';
  }
}
let themePref: ThemePreference = readSavedTheme(DATA_DIR);

/** 按 nativeTheme 当前结果，统一刷新窗口底色、标题栏 overlay 和内嵌浏览器底色 */
function applyNativeTheme(): void {
  const colors = desktopThemeColors(nativeTheme.shouldUseDarkColors);
  if (win && !win.isDestroyed()) {
    win.setBackgroundColor(colors.window);
    if (process.platform !== 'darwin') {
      try {
        win.setTitleBarOverlay({ color: colors.titleBar, symbolColor: colors.symbol, height: 50 });
      } catch {
        /* 老平台或窗口还没创建完时忽略 */
      }
    }
  }
  browsers?.setBackgroundColor(colors.browser);
}
nativeTheme.on('updated', () => applyNativeTheme());
let win: BrowserWindow | null = null;
let server: UtilityProcess | null = null;
let port: number | null = null;
let quitting = false;
let cleanedUp = false;
let updates: UpdateManager | null = null;
const updateHistory: UpdateState[] = [];
let rebuildTray: (() => void) | null = null;
let logTail = '';
let logStream: WriteStream | null = null;
let logBytes = 0;
let startTimer: NodeJS.Timeout | null = null;
let startInFlight: Promise<void> | null = null;
let tray: Tray | null = null;
/** 应用内的退出确认发出去了还没答复（见 requestQuitConfirm） */
let quitPromptPending = false;
/** 界面卡住时弹的系统对话框；界面缓过来就关掉它 */
let uiHungDialog: AbortController | null = null;
/** 第一次藏到托盘时提示一次图标在哪 */
let trayHintShown = false;

// 更新自检用自己的 userData：单实例锁跟着它走，不会撞上正在用的码班（撞上的话自检直接退出，还会把那边的窗口叫出来）
if (UPDATE_TEST_DIR) app.setPath('userData', path.join(path.resolve(UPDATE_TEST_DIR), 'user-data'));
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
  if (process.platform === 'darwin' && !SELF_TEST) app.on('activate', showMainWindow);
}

// ------------------------------------------------------------------ 日志
const MAX_LOG_BYTES = 5 * 1024 * 1024;
function openLogStream() {
  mkdirSync(LOG_DIR, { recursive: true });
  try {
    const st = statSync(LOG_FILE);
    if (st.size > MAX_LOG_BYTES) {
      writeFileSync(LOG_FILE, '');
      logBytes = 0;
    } else {
      logBytes = st.size;
    }
  } catch {
    logBytes = 0;
  }
  logStream = createWriteStream(LOG_FILE, { flags: 'a', encoding: 'utf8' });
}
function initLog() {
  openLogStream();
}
function log(text: string) {
  logTail = (logTail + text).slice(-6000);
  if (!logStream) return;
  logBytes += Buffer.byteLength(text, 'utf8');
  if (logBytes > MAX_LOG_BYTES) {
    try {
      logStream.end();
      writeFileSync(LOG_FILE, '');
      logBytes = Buffer.byteLength(text, 'utf8');
      logStream = createWriteStream(LOG_FILE, { flags: 'a', encoding: 'utf8' });
    } catch {
      /* 忽略轮转失败 */
    }
  }
  try {
    logStream.write(text);
  } catch {
    /* 日志写不进去不影响运行 */
  }
}

// ------------------------------------------------------------------ 后端进程
function showError(message: string) {
  if (!win || quitting) return;
  void win.loadFile(path.join(STATIC_DIR, 'error.html'), { query: { msg: message, log: logTail.slice(-2500), logFile: LOG_FILE } });
}

/** 内置浏览器桥：给打工模型的 browser 工具用（应用自带 Chromium 截图） */
let browserBridge: BridgeHandle | null = null;
/** 会话浏览器：每个任务一个可见窗口，切会话跟着切 */
let browsers: SessionBrowserManager | null = null;
/** 操控电脑（Windows）：设置里打开以后，班头和工人能操作桌面上的软件 */
let computer: ComputerUse | null = null;
let computerEnabled: { at: number; on: boolean } = { at: 0, on: false };
/** 看文档：把 Office / WPS 文档和 PDF 画成图片给模型和用户看 */
let office: OfficeDocs | null = null;

/** 设置里有没有打开「操控电脑」：每次操作前问一下服务端（3 秒内的结果直接用） */
async function computerUseEnabled(): Promise<boolean> {
  if (Date.now() - computerEnabled.at < 3000) return computerEnabled.on;
  const s = await api<{ computerUse?: { enabled?: boolean } }>('/api/settings');
  computerEnabled = { at: Date.now(), on: s?.computerUse?.enabled === true };
  return computerEnabled.on;
}

/** 把浏览器的一步操作记进任务：浏览器面板的操作记录按它显示，刷新页面、重启后也看得到 */
async function reportBrowserAction(ev: SessionBrowserEvent): Promise<void> {
  if (port === null) return;
  try {
    await fetch(`http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(ev.taskId)}/browser-actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: ev.kind,
        detail: ev.detail,
        url: ev.url,
        ...(ev.title ? { title: ev.title } : {}),
        ...(ev.sender ? { sender: ev.sender } : {}),
        ...(ev.scope ? { scope: ev.scope } : {}),
        ...(ev.runId ? { runId: ev.runId } : {}),
        ...(ev.actor ? { actor: ev.actor } : {}),
        ...(ev.tabId ? { tabId: ev.tabId } : {}),
        ...(typeof ev.ok === 'boolean' ? { ok: ev.ok } : {}),
        ...(ev.intent ? { intent: ev.intent } : {}),
      }),
    });
  } catch {
    /* 服务还没起来 / 已经退出：浏览器本身照常工作，只是这条记录丢了 */
  }
}

async function ensureBrowserBridge(): Promise<void> {
  if (browserBridge) return;
  try {
    browsers = new SessionBrowserManager({
      onEvent: (ev) => void reportBrowserAction(ev),
      // 模型打开了网页：界面展开这个会话的浏览器面板，但不切换会话、不打断用户
      agentOpened: (taskId) => win?.webContents.send('browser:agentOpened', taskId),
    });
    browsers.bindMainWindow(() => win);
    // 创建时按当前主题设内嵌浏览器底色（亮色主题下别用深色底闪一下）
    browsers.setBackgroundColor(desktopThemeColors(nativeTheme.shouldUseDarkColors).browser);
    // 操作记录统一由会话浏览器管理器的 onEvent 上报（单一来源，避免同一动作记录两遍）
    const overlay = new ComputerOverlay((how) => computer?.stop(how));
    computer = new ComputerUse(new UiaHelper(helperPath(__dirname)), {
      enabled: computerUseEnabled,
      // 码班自己的窗口（主窗口、浏览器面板、提示条）都属于这些进程
      ownPids: () => [process.pid, ...app.getAppMetrics().map((m) => m.pid)],
      overlay,
    });
    office = new OfficeDocs(helperPath(__dirname), new PdfRenderer(STATIC_DIR));
    browserBridge = await startBrowserBridge({ browsers, computer, office });
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(
      path.join(DATA_DIR, 'browser-bridge.json'),
      JSON.stringify({ baseUrl: browserBridge.baseUrl, token: browserBridge.token, pid: process.pid }),
      'utf8',
    );
    log(`内置浏览器桥已启动：${browserBridge.baseUrl}`);
  } catch (e) {
    browserBridge = null;
    log(`内置浏览器桥启动失败（browser 工具将不可用）：${(e as Error).message}`);
  }
}

async function startServer(): Promise<void> {
  if (startInFlight) return startInFlight;
  startInFlight = (async () => {
    port = null;
    log(`\n===== ${new Date().toISOString()} 启动服务 =====\n`);
    if (!existsSync(SERVER_ENTRY)) {
      showError(tr('找不到服务程序：{SERVER_ENTRY}。开发模式下请先运行 npm run build -w server。', { SERVER_ENTRY }));
      return;
    }
    void win?.loadFile(path.join(STATIC_DIR, 'loading.html'));
    // 并行启动内置浏览器桥与解析系统代理（代理加 2 秒超时，避免 WPAD/PAC 卡住冷启动）
    const [, systemProxy] = await Promise.all([
      ensureBrowserBridge(),
      Promise.race([
        session.defaultSession.resolveProxy('https://api.anthropic.com').catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]),
    ]);
    const child = utilityProcess.fork(SERVER_ENTRY, [], {
      serviceName: tr('码班 服务'),
      stdio: 'pipe',
      env: {
        ...process.env,
        // Finder 启动时通常只有系统路径。保留用户已有的优先级，让检查命令也能找到 Homebrew 和 Node.js。
        ...(process.platform === 'darwin' ? {
          PATH: [...new Set([...(process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':'), '/opt/homebrew/bin', '/usr/local/bin'])].join(':'),
        } : {}),
        PORT: '0',
        CODINGBOT_HOME: DATA_DIR,
        CODINGBOT_WEB_DIR: WEB_DIR,
        ...(systemProxy !== null ? { CODINGBOT_SYSTEM_PROXY: systemProxy } : {}),
        ...(browserBridge ? { CODINGBOT_BROWSER_BRIDGE: browserBridge.baseUrl, CODINGBOT_BROWSER_TOKEN: browserBridge.token } : {}),
      },
    });
    server = child;
    child.stdout?.on('data', (d: Buffer) => log(d.toString()));
    child.stderr?.on('data', (d: Buffer) => log(d.toString()));
    child.on('message', (m: { type?: string; port?: number; message?: string }) => {
      if (server !== child) return;
      if (m?.type === 'ready' && typeof m.port === 'number') {
        if (startTimer) {
          clearTimeout(startTimer);
          startTimer = null;
        }
        port = m.port;
        void win?.loadURL(`http://127.0.0.1:${port}/`);
        startPresence();
      } else if (m?.type === 'fatal') {
        if (startTimer) {
          clearTimeout(startTimer);
          startTimer = null;
        }
        showError(m.message ?? tr('服务启动失败'));
      }
    });
    child.on('exit', (code) => {
      if (server !== child) return;
      server = null;
      port = null;
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      if (!quitting) showError(tr('服务意外退出（退出码 {code}）。', { code }));
    });
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => {
      if (port === null && server === child) showError(tr('服务 30 秒内没有启动完成。'));
    }, 30000);
  })().finally(() => {
    startInFlight = null;
  });
  return startInFlight;
}

function stopServer(): Promise<void> {
  const child = server;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };
    child.once('exit', done);
    try {
      child.postMessage({ type: 'shutdown' }); // 让服务先中止任务、保存状态
    } catch {
      /* 已退出 */
    }
    killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      forceTimer = setTimeout(done, 500);
    }, 5000);
  });
}

async function api<T>(urlPath: string): Promise<T | null> {
  if (port === null) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

async function apiSend<T>(method: 'POST' | 'PUT', urlPath: string, body: unknown): Promise<T | null> {
  if (port === null) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ 主动帮忙：用户回来了
// 只看系统多久没有鼠标键盘操作。开着「主动帮忙」时，回来那一下才截屏、读当前窗口标题，交给服务端转给模型。
interface ProactiveCfg {
  watch: boolean;
  screenshot: boolean;
  awayMinutes: number;
  quietMinutes: number;
}
let proactive: ProactiveCfg = { watch: false, screenshot: true, awayMinutes: 15, quietMinutes: 120 };
let presenceTimer: NodeJS.Timeout | null = null;

/** 从服务端读一遍主动帮忙的设置；变了就重建托盘菜单（菜单上有开关） */
async function refreshProactive(): Promise<ProactiveCfg> {
  const s = await api<{ proactive?: Partial<ProactiveCfg> }>('/api/settings');
  if (s?.proactive) {
    const next = { ...proactive, ...s.proactive };
    const changed = next.watch !== proactive.watch;
    proactive = next;
    if (changed) rebuildTray?.();
  }
  return proactive;
}

/** 鼠标所在那块屏幕的截图（JPEG，base64）；截不到就是 null */
async function captureScreen(): Promise<string | null> {
  try {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1600, height: 1000 } });
    const src = sources.find((s) => s.display_id === String(d.id)) ?? sources[0];
    if (!src || src.thumbnail.isEmpty()) return null;
    return src.thumbnail.toJPEG(70).toString('base64');
  } catch {
    return null;
  }
}

async function reportBack(awaySec: number): Promise<void> {
  const cfg = await refreshProactive();
  const body: Record<string, unknown> = { kind: 'back', awaySec };
  if (cfg.watch && awaySec >= cfg.awayMinutes * 60) {
    const [title, shot] = await Promise.all([foregroundTitle(), cfg.screenshot ? captureScreen() : Promise.resolve(null)]);
    if (title) body.windowTitle = title;
    if (shot) body.screenshot = shot;
  }
  await apiSend('POST', '/api/proactive/presence', body);
}

/** 服务起来以后开始看用户在不在（每 10 秒问一次系统空闲了多久） */
function startPresence(): void {
  if (presenceTimer || SELF_TEST || SHOTS_DIR || EMBED_SHOT || UPDATE_TEST_DIR) return;
  // 托盘菜单在服务起来前建的，开关是灰的：读到设置后重建一次
  void refreshProactive().then(() => rebuildTray?.());
  const tracker = new PresenceTracker(() => proactive.awayMinutes);
  presenceTimer = setInterval(() => {
    // 锁着屏不算回来：在锁屏上输密码也会让空闲时间归零。解锁以后下一次轮询（10 秒内）才算
    const locked = powerMonitor.getSystemIdleState(60) === 'locked';
    const r = tracker.step(powerMonitor.getSystemIdleTime(), Date.now(), locked);
    if (r) void reportBack(r.back);
  }, 10_000);
  presenceTimer.unref();
  // 设置可能在界面里改了：隔一会儿同步一次（托盘开关跟着变）
  setInterval(() => void refreshProactive(), 60_000).unref();
  const leave = () => tracker.leave(Date.now());
  powerMonitor.on('lock-screen', leave);
  powerMonitor.on('suspend', leave);
  // 电脑睡醒：错过的定时任务好补做。用户回没回来还是看轮询
  powerMonitor.on('resume', () => void apiSend('POST', '/api/proactive/presence', { kind: 'wake' }));
}

/** 托盘上的开关：打开 / 关掉「主动帮忙」 */
async function toggleWatch(): Promise<void> {
  const cfg = await refreshProactive();
  const saved = await apiSend<{ proactive?: ProactiveCfg }>('PUT', '/api/settings', { proactive: { ...cfg, watch: !cfg.watch } });
  if (saved?.proactive) proactive = { ...proactive, ...saved.proactive };
  rebuildTray?.();
  win?.webContents.send('app:settingsChanged');
}

// ------------------------------------------------------------------ IPC
function guard<A extends unknown[], R>(fn: (e: IpcMainInvokeEvent, ...args: A) => R) {
  return (e: IpcMainInvokeEvent, ...args: A): R => {
    if (!isTrustedSender(e.senderFrame?.url, { port, staticDir: STATIC_DIR })) throw new Error(tr('拒绝：调用来源不可信'));
    return fn(e, ...args);
  };
}

async function allowedOpenPaths(): Promise<string[]> {
  const tasks = (await api<Array<{ projectPath: string; workDir: string }>>('/api/tasks')) ?? [];
  const projects = (await api<Array<{ path: string }>>('/api/projects')) ?? [];
  return [LOG_DIR, ...tasks.flatMap((t) => [t.projectPath, t.workDir]), ...projects.map((p) => p.path)];
}

function registerIpc() {
  ipcMain.handle(
    'dialog:pickFolder',
    guard(async () => {
      if (!win) return null;
      const r = await dialog.showOpenDialog(win, { title: tr('选择项目文件夹'), properties: ['openDirectory'] });
      return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
    }),
  );
  ipcMain.handle(
    'shell:openPath',
    guard(async (_e, p: unknown) => {
      if (!isAllowedOpenPath(p, await allowedOpenPaths())) return { ok: false, error: tr('只能打开项目目录或任务目录') };
      const err = await shell.openPath(p);
      return err ? { ok: false, error: err } : { ok: true };
    }),
  );
  ipcMain.handle(
    'notify',
    guard((_e, o: { title?: unknown; body?: unknown; taskId?: unknown }) => {
      if (!Notification.isSupported()) return;
    const n = new Notification({ title: String(o?.title ?? tr('码班')).slice(0, 120), body: String(o?.body ?? '').slice(0, 300), silent: false });
      n.on('click', () => {
        if (!win) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        if (typeof o?.taskId === 'string') win.webContents.send('app:openTask', o.taskId);
      });
      n.show();
    }),
  );
  ipcMain.handle(
    'server:restart',
    guard(async () => {
      await stopServer();
      void startServer();
    }),
  );
  ipcMain.handle(
    'app:language',
    guard((_e, lang: unknown) => {
      if (isLang(lang)) setLang(lang);
      return getLang();
    }),
  );
  // 外观主题偏好（system/light/dark）：只收偏好值，不接收解析后的深浅，实际外观由 nativeTheme、窗口、标题栏统一跟随
  ipcMain.handle(
    'app:theme',
    guard((_e, theme: unknown) => {
      if (isThemePreference(theme)) {
        themePref = theme;
        nativeTheme.themeSource = theme;
        applyNativeTheme();
      }
      return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    }),
  );
  // 开机自启动：只在装好的程序里能开（开发时开了会把仓库里的 electron.exe 登记进系统启动项）
  ipcMain.handle(
    'app:autoStart',
    guard(() => ({ supported: app.isPackaged, on: app.isPackaged && loginItemOn() })),
  );
  ipcMain.handle(
    'app:setAutoStart',
    guard((_e, on: unknown) => {
      if (!app.isPackaged) return { ok: false, error: tr('开发版不能设开机自启动，装好的码班才行') };
      app.setLoginItemSettings({ openAtLogin: on === true, args: LOGIN_ARGS });
      return { ok: true, on: loginItemOn() };
    }),
  );
  // 界面里改了主动帮忙的设置：托盘上的开关跟着变
  ipcMain.handle('app:proactiveChanged', guard(() => void refreshProactive()));
  ipcMain.handle('update:state', guard(() => updates?.getState() ?? null));
  ipcMain.handle(
    'update:check',
    guard(async () => (updates ? await updates.check() : null)),
  );
  ipcMain.handle(
    'update:install',
    guard(async (_e, confirmed: unknown) => {
      if (!updates?.canInstall()) return { ok: false, error: tr('还没有下载好的更新') };
      // 有任务在跑：先让界面问用户，确认了再装（重启会中止这些任务）
      const busy = await busyTaskCount();
      if (busy > 0 && confirmed !== true) return { ok: false, busy };
      void installUpdateNow();
      return { ok: true };
    }),
  );
  ipcMain.handle(
    'app:openLogs',
    guard(async () => {
      mkdirSync(LOG_DIR, { recursive: true });
      await shell.openPath(LOG_DIR);
    }),
  );
  ipcMain.handle(
    'app:quitDecision',
    guard(async (_e, decision: unknown) => {
      quitPromptPending = false;
      if (decision === 'tray') {
        win?.hide();
        showTrayHint();
      } else if (decision === 'quit') {
        await doQuit();
      }
      // cancel：什么都不做，窗口保持原样
    }),
  );
  // 会话浏览器：状态 / 垫底画面 / 布局同步 / 地址栏 / 工具栏 / 标签栏
  const browserTaskId = (raw: unknown): string => {
    const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    return String((o ? o.taskId : raw) ?? '').trim();
  };
  ipcMain.handle(
    'browser:state',
    guard((_e, rawId: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const taskId = browserTaskId(rawId);
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      return browsers.getState(taskId);
    }),
  );
  ipcMain.handle(
    'browser:snapshot',
    guard(async (_e, rawId: unknown, rawOpts: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const taskId = browserTaskId(rawId);
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      const o = rawOpts && typeof rawOpts === 'object' ? (rawOpts as Record<string, unknown>) : {};
      try {
        const shot = await browsers.capture(taskId, { format: o.format === 'jpeg' ? 'jpeg' : 'png' });
        return shot ? { ok: true, ...shot } : { ok: false, error: tr('这个会话还没有打开过网页') };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  ipcMain.handle(
    'browser:close',
    guard((_e, rawId: unknown) => {
      const taskId = browserTaskId(rawId);
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      browsers?.close(taskId);
      return { ok: true };
    }),
  );
  /**
   * 界面布局同步：当前任务 / 浏览器面板是否显示 / 面板内容区（窗口内坐标）。
   * 面板显示且有内容区时才把当前标签页贴上去，否则设成不可见（页面状态保留，模型照样能操作）。
   */
  ipcMain.handle(
    'browser:scene',
    guard((_e, scene: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const o = scene && typeof scene === 'object' ? (scene as Record<string, unknown>) : {};
      const patch: { taskId?: string | null; visible?: boolean; bounds?: { x: number; y: number; width: number; height: number } | null } = {};
      if ('taskId' in o) patch.taskId = typeof o.taskId === 'string' && o.taskId && o.taskId !== 'new' ? o.taskId : null;
      if (typeof o.visible === 'boolean') patch.visible = o.visible;
      if ('bounds' in o) {
        const raw = o.bounds && typeof o.bounds === 'object' ? (o.bounds as Record<string, unknown>) : null;
        patch.bounds =
          raw && [raw.x, raw.y, raw.width, raw.height].every((n) => typeof n === 'number' && Number.isFinite(n))
            ? { x: Number(raw.x), y: Number(raw.y), width: Number(raw.width), height: Number(raw.height) }
            : null;
      }
      browsers.setScene(patch);
      return { ok: true };
    }),
  );
  ipcMain.handle('browser:active', guard(() => ({ taskId: browsers?.getActive() ?? null })));
  /** 地址栏回车：在用户自己的标签页里打开（只有 http/https），不等加载完 */
  ipcMain.handle(
    'browser:navigate',
    guard((_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      try {
        return browsers.navigateInput(taskId, String(o.url ?? ''));
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  ipcMain.handle(
    'browser:control',
    guard((_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      const action = String(o.action ?? '');
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      if (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'stop') {
        return { ok: false, error: tr('不认识的操作') };
      }
      return browsers.control(taskId, action);
    }),
  );
  /** 标签栏：切换 / 关闭 / 新建 */
  ipcMain.handle(
    'browser:tab',
    guard((_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      const op = String(o.op ?? '');
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      if (op !== 'select' && op !== 'close' && op !== 'new') return { ok: false, error: tr('不认识的操作') };
      try {
        return browsers.tabOp(taskId, op, typeof o.tabId === 'string' ? o.tabId : undefined);
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  /** 「我来接手」/「交还」：接手期间模型的浏览器操作一律被拒 */
  ipcMain.handle(
    'browser:takeover',
    guard((_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: tr('内置浏览器没有启动') };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      if (!taskId) return { ok: false, error: tr('缺少会话 id') };
      if (typeof o.on !== 'boolean') return { ok: false, error: tr('不认识的操作') };
      try {
        return browsers.setTakeover(taskId, o.on);
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  ipcMain.handle(
    'browser:drop',
    guard((_e, rawId: unknown) => {
      const taskId = browserTaskId(rawId);
      if (taskId) browsers?.close(taskId);
      return { ok: true };
    }),
  );
}

// ------------------------------------------------------------------ 窗口
function createWindow() {
  const initialColors = desktopThemeColors(nativeTheme.shouldUseDarkColors);
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: initialColors.window,
    title: tr('码班'),
    icon: path.join(STATIC_DIR, 'icon.png'),
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 18 } }
      : { titleBarOverlay: { color: initialColors.titleBar, symbolColor: initialColors.symbol, height: 50 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => {
    if (!SELF_TEST && !startHidden()) win?.show();
  });

  // 外部链接交给系统浏览器；页面本身不允许跳到别的地址
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isTrustedSender(url, { port, staticDir: STATIC_DIR })) e.preventDefault();
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && !app.isPackaged) win?.webContents.toggleDevTools();
  });

  win.webContents.on('render-process-gone', (_e, details) => {
    log(`主界面渲染进程异常退出：${details.reason}\n`);
    quitPromptPending = false;
    uiHungDialog?.abort();
    if (quitting || !win || win.isDestroyed()) return;
    if (port !== null) void win.loadURL(`http://127.0.0.1:${port}/`);
    else showError(tr('界面渲染进程意外退出（{reason}）', { reason: details.reason }));
  });
  win.webContents.on('did-finish-load', () => {
    quitPromptPending = false;
  });
  // 界面真的卡住（Chromium 约 15 秒收不到界面对输入的回应）：问用户要不要重新加载界面
  win.on('unresponsive', () => void onUiUnresponsive());
  win.on('responsive', () => uiHungDialog?.abort());
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    void requestQuitConfirm();
  });
  // 最小化就是普通的最小化（留在任务栏上）。以前这里把窗口藏进托盘：任务栏上找不到（issue #1），
  // 被系统直接恢复显示时界面还会卡住不动（issue #3，见 uiHealth.ts）。想放到托盘就点关闭，在确认弹窗里选。
  // 窗口刚恢复、刚拿到焦点时界面网页可能还没变回可见（实测从任务栏正常恢复也会先报一下 hidden），等一下再看
  const checkSoon = (why: string) => {
    if (uiGuard) setTimeout(() => void uiGuard.check(why), 800).unref();
  };
  win.on('restore', () => checkSoon('restore'));
  win.on('focus', () => checkSoon('focus'));
  win.on('closed', () => {
    win = null;
  });
}

/** 问界面网页的 document.visibilityState；卡住了（或者正在加载）在 ms 毫秒内答不上来，给 null */
function pageVisibility(ms: number): Promise<string | null> {
  const w = win;
  if (!w || w.isDestroyed()) return Promise.resolve(null);
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    w.webContents.executeJavaScript('document.visibilityState', false).then((v: unknown) => String(v)),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ms);
    }),
  ])
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

/** 窗口显示着、界面网页却「看不见」时把它救回来（issue #3）。Windows 才需要：别的系统上窗口被挡住时界面本来就该停画 */
const uiGuard: UiVisibilityGuard | null =
  process.platform === 'win32' ? new UiVisibilityGuard({ window: () => win, probe: pageVisibility, log: (line) => log(`${line}\n`) }) : null;

function startUiWatch(): void {
  if (!uiGuard || SELF_TEST || SHOTS_DIR || EMBED_SHOT || UPDATE_TEST_DIR) return;
  // 藏到托盘后被别的程序直接显示出来时连窗口事件都没有，只能隔一会儿看一眼
  setInterval(() => void uiGuard.check('timer'), 3000).unref();
}

async function onUiUnresponsive(): Promise<void> {
  if (!win || win.isDestroyed() || quitting || uiHungDialog || SELF_TEST || SHOTS_DIR || EMBED_SHOT || UPDATE_TEST_DIR) return;
  log('主界面没有响应\n');
  const ctl = new AbortController();
  uiHungDialog = ctl;
  try {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [tr('重新加载界面'), tr('再等等'), tr('退出码班')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: tr('界面没有响应'),
      message: tr('码班的界面卡住了'),
      detail: tr('重新加载界面不影响正在跑的任务，对话记录也都在；输入框里没发出去的字会丢。'),
      signal: ctl.signal,
    });
    if (ctl.signal.aborted || !win || win.isDestroyed()) return;
    if (r.response === 0) {
      log('重新加载卡住的界面\n');
      // 卡住的渲染进程自己刷新不了：先结束它，render-process-gone 里会重新加载界面
      win.webContents.forcefullyCrashRenderer();
    } else if (r.response === 2) {
      await doQuit();
    }
  } finally {
    if (uiHungDialog === ctl) uiHungDialog = null;
  }
}

/** 第一次藏到托盘时，从托盘图标弹一条提示：Windows 常把新图标收进「^」里，不说的话不好找 */
function showTrayHint(): void {
  if (trayHintShown || !tray || process.platform !== 'win32') return;
  trayHintShown = true;
  try {
    tray.displayBalloon({ iconType: 'info', title: tr('码班还在后台运行'), content: tr('点任务栏右下角的码班图标就能打开（图标可能收在「^」里）。') });
  } catch {
    /* 提示不出来不影响藏到托盘 */
  }
}

async function busyTaskCount(): Promise<number> {
  const tasks = (await api<Array<{ status: string }>>('/api/tasks')) ?? [];
  return tasks.filter((t) => t.status === 'running' || t.status === 'queued' || t.status === 'waiting').length;
}

function showMainWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** 关闭请求：优先用应用内弹窗确认（与界面同风格）；页面不是前端时退化为系统对话框，避免关不掉。 */
async function requestQuitConfirm() {
  if (!win) return;
  showMainWindow();
  // 先把网页设成不可见，避免挡住应用内退出确认弹窗（弹窗关掉后界面会重新报告布局）
  const browserWasVisible = browsers?.getScene().visible ?? false;
  browsers?.setScene({ visible: false });
  const busy = await busyTaskCount();
  if (!win || win.isDestroyed()) return;
  const url = win.webContents.getURL();
  const onAppPage = port !== null && url.startsWith(`http://127.0.0.1:${port}/`);
  // 应用内弹窗要界面答话才出得来：界面卡住、或者上次的弹窗没答复又点了关闭（多半是没显示出来），改用系统对话框，保证关得掉（issue #3）
  const answered = onAppPage && (await pageVisibility(1500)) !== null;
  if (!win || win.isDestroyed()) return;
  if (quitPromptKind({ onAppPage, answered, pending: quitPromptPending }) === 'in-app') {
    quitPromptPending = true;
    win.webContents.send('app:quitPrompt', { busy });
    return;
  }
  if (onAppPage) log(answered ? '上一次的退出确认没答复，改用系统对话框\n' : '界面没有答话，退出确认改用系统对话框\n');
  quitPromptPending = false;
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tr('退出'), tr('取消')],
    defaultId: 1,
    cancelId: 1,
    title: tr('确认退出'),
    message: busy > 0 ? tr('有 {busy} 个任务正在进行', { busy }) : tr('要退出码班吗？'),
    detail: tr('退出会中止正在运行的任务。对话记录会保留，下次打开后可以继续。'),
  });
  if (r.response === 0) void doQuit();
  // 取消了：界面不知道有过这个对话框，不会重新报告布局，这里把浏览器面板放回去
  else if (browserWasVisible) browsers?.setScene({ visible: true });
}

function cleanupSyncAndHandles(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  const handle = browserBridge;
  browserBridge = null;
  browsers?.closeAll();
  browsers = null;
  tray?.destroy();
  tray = null;
  try {
    rmSync(path.join(DATA_DIR, 'browser-bridge.json'), { force: true });
  } catch {
    /* 忽略 */
  }
  if (handle) void handle.close();
  try {
    logStream?.end();
  } catch {
    /* 忽略 */
  }
  logStream = null;
}

/**
 * 自动更新（见 updater.ts）。只在 Windows 安装版里检查；开发版、截图自检这些模式不检查。
 * 下载好的更新：用户点「重启并更新」时马上装，否则等下次正常退出时静默装。
 */
function setupUpdates(): void {
  // 本地更新源只给 --update-test 自检用，正常运行一律从 GitHub Release 取
  const testFeed = UPDATE_TEST_DIR ? process.env.CODINGBOT_TEST_UPDATE_URL : undefined;
  const enabled = app.isPackaged && process.platform === 'win32' && !SELF_TEST && !SHOTS_DIR && !EMBED_SHOT;
  let updater: UpdaterLike | null = null;
  if (enabled) {
    autoUpdater.logger = {
      info: (m: unknown) => log(`[update] ${String(m)}\n`),
      warn: (m: unknown) => log(`[update] ${String(m)}\n`),
      error: (m: unknown) => log(`[update] ${String(m)}\n`),
      debug: () => undefined,
    };
    // 只用完整安装包更新（不用 web 安装包），也免得每次检查都打一条警告
    autoUpdater.disableWebInstaller = true;
    // 本地更新源和 GitHub 一样一次只请求一段（GitHub 的下载不支持一次请求多段），差分下载走同一条路
    if (testFeed) autoUpdater.setFeedURL({ provider: 'generic', url: testFeed, useMultipleRangeRequest: false });
    updater = autoUpdater;
  }
  updates = new UpdateManager({
    updater,
    current: app.getVersion(),
    disabled: process.platform !== 'win32' ? 'platform' : 'dev',
    releaseUrl: releaseUrlOf,
    log,
    onState: (state) => {
      updateHistory.push(state);
      if (updateHistory.length > 50) updateHistory.shift();
      if (win && !win.isDestroyed()) win.webContents.send('update:state', state);
      rebuildTray?.();
    },
  });
  if (UPDATE_TEST_DIR) {
    // 自检只下载，不安装：退出时也别装
    if (updater) updater.autoInstallOnAppQuit = false;
    return;
  }
  updates.start();
}

/** 停服务、收尾，然后退出并静默安装，装完自动重新打开 */
async function installUpdateNow() {
  if (quitting || !updates?.canInstall()) return;
  quitting = true;
  await stopServer();
  cleanupSyncAndHandles();
  if (!updates.install()) app.quit();
}

async function trayInstallUpdate() {
  if (!updates?.canInstall()) return;
  const busy = await busyTaskCount();
  if (busy > 0) {
    const r = await dialog.showMessageBox({
      type: 'warning',
      buttons: [tr('重启并更新'), tr('取消')],
      defaultId: 1,
      cancelId: 1,
      title: tr('重启并更新'),
      message: tr('有 {busy} 个任务正在进行', { busy }),
      detail: tr('重启会中止正在运行的任务。对话记录会保留，重启后可以继续。'),
    });
    if (r.response !== 0) return;
  }
  void installUpdateNow();
}

async function runUpdateTest(dir: string) {
  mkdirSync(dir, { recursive: true });
  const result: Record<string, unknown> = { ok: false, current: app.getVersion(), feed: process.env.CODINGBOT_TEST_UPDATE_URL ?? null };
  const started = Date.now();
  if (updates) {
    await updates.check();
    while (Date.now() - started < 5 * 60_000) {
      const s = updates.getState();
      if (s.status === 'ready' || s.status === 'error' || s.status === 'none' || s.status === 'disabled') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    result.final = updates.getState();
    result.ok = updates.getState().status === 'ready';
  }
  result.history = updateHistory;
  result.ms = Date.now() - started;
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  quitting = true;
  await stopServer();
  cleanupSyncAndHandles();
  app.exit(result.ok ? 0 : 1);
}

async function doQuit() {
  if (quitting) return;
  quitting = true;
  await stopServer();
  cleanupSyncAndHandles();
  app.quit();
}

/** 系统托盘：关闭时选了「最小化到托盘」（或开机自启动只进托盘）后从这里恢复，右键可退出。 */
function createTray() {
  if (tray) return;
  const img = nativeImage.createFromPath(path.join(STATIC_DIR, 'icon.png'));
  const icon = process.platform === 'darwin' && !img.isEmpty() ? img.resize({ width: 18, height: 18 }) : img;
  tray = new Tray(icon);
  const build = () => {
    if (!tray) return;
    tray.setToolTip(tr('码班'));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: tr('显示主界面'), click: () => showMainWindow() },
        { label: tr('主动帮忙（看我在做什么）'), type: 'checkbox', checked: proactive.watch, enabled: port !== null, click: () => void toggleWatch() },
        ...(updates?.canInstall()
          ? [{ label: tr('重启并更新到 {version}', { version: updates.getState().latest ?? '' }), click: () => void trayInstallUpdate() }]
          : []),
        { type: 'separator' },
        { label: tr('退出码班'), click: () => void requestQuitConfirm() },
      ]),
    );
  };
  build();
  rebuildTray = build;
  // 换语言：托盘菜单重建；窗口标题跟着网页的 <title> 走，不用管
  onLangChange(build);
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

// ------------------------------------------------------------------ 自检：截图后退出（用于打包验证）
async function runSelfTest(out: string) {
  const deadline = Date.now() + 60000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
  const result: Record<string, unknown> = { ok: false, port, packaged: PACKAGED };
  if (port !== null && win) {
    await new Promise((r) => setTimeout(r, 3000));
    const img = await win.webContents.capturePage();
    writeFileSync(out.replace(/\.json$/, '') + '.png', img.toPNG());
    result.title = await win.webContents.executeJavaScript('document.title');
    result.hasRoot = await win.webContents.executeJavaScript('!!document.querySelector("#root")?.children.length');
    result.isDesktop = await win.webContents.executeJavaScript('!!window.codingbot?.isDesktop');
    result.settingsStatus = (await api('/api/settings')) ? 200 : 0;
    result.ok = result.hasRoot === true && result.isDesktop === true && result.settingsStatus === 200;
  }
  result.logTail = logTail.slice(-800);
  writeFileSync(out, JSON.stringify(result, null, 2));
  quitting = true;
  await stopServer();
  app.exit(result.ok ? 0 : 1);
}

/** 依次打开若干路由并截图，用于人工核对界面。 */
async function runShots(dir: string) {
  const deadline = Date.now() + 60000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
  const result: Record<string, unknown> = { ok: false, port };
  if (port !== null && win) {
    await new Promise((r) => setTimeout(r, 3000));
    mkdirSync(dir, { recursive: true });
    const tasks = (await api<Array<{ id: string; status: string }>>('/api/tasks')) ?? [];
    // 先确保首页稳定（also via about:blank so hash is honoured）
    await win.webContents.loadURL('about:blank').catch(() => undefined);
    await win.webContents.loadURL(`http://127.0.0.1:${port}/#/`).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2500));
    let idx = 0;
    const shoot = async (name: string) => {
      await new Promise((r) => setTimeout(r, 1200));
      await win!.webContents.executeJavaScript('window.getSelection()?.removeAllRanges()').catch(() => undefined);
      let png: Buffer | null = null;
      for (let i = 0; i < 4 && !png; i++) {
        try {
          png = (await win!.webContents.capturePage()).toPNG();
        } catch {
          await new Promise((r) => setTimeout(r, 1200));
        }
      }
      if (png) writeFileSync(path.join(dir, `${name}.png`), png);
      result[name] = await win!.webContents.executeJavaScript('document.body.innerText.slice(0, 500)');
    };
    await shoot('01-home');
    // 直接按任务 id 打开（列表顺序/标题不可靠）；先跳空白页再加载 hash
    const goto = async (hash: string) => {
      await win!.webContents.loadURL('about:blank').catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      await win!.webContents.loadURL(`http://127.0.0.1:${port}/${hash}`).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2600));
    };
    const order = ['waiting', 'running', 'idle', 'done', 'error'];
    const sorted = [...tasks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
    for (const t of sorted) {
      await goto(`#/task/${t.id}`);
      await shoot(`${String(++idx + 1).padStart(2, '0')}-task-${t.status}`);
      // 顺手截一张这个任务展开浏览器面板的样子：页面还没打开时是引导页，打开过就能看到内嵌网页和操作记录
      await win!.webContents
        .executeJavaScript(
          "(() => { const b = document.querySelector('[data-browser-toggle]'); if (b && b.getAttribute('aria-pressed') !== 'true') { b.click(); return true; } return false; })()",
        )
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 900));
      await shoot(`${String(++idx + 1).padStart(2, '0')}-task-${t.status}-browser`);
    }
    // 设置：重新加载到 #/settings（store 启动时会读 hash 打开对话框）
    await goto('#/settings');
    await shoot('09-settings');
    // 设置 → 关于：版本和自动更新状态（开发版里显示「开发版不检查更新」）
    await win.webContents
      .executeJavaScript("(() => { const b = document.querySelector('button[data-tab=about]'); b?.click(); return !!b; })()")
      .catch(() => undefined);
    await shoot('10-settings-about');
    result.ok = true;
  }
  result.logTail = logTail.slice(-1200);
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  quitting = true;
  await stopServer();
  app.exit(result.ok ? 0 : 1);
}

/** 验收用的演示会话 id（必须符合服务端任务 id 规则：t_ + 6~40 位小写字母或数字） */
const EMBED_TASK_ID = 't_demo4browser';

/** 验收前把演示会话写进数据目录：服务端启动时才会加载已有任务，所以要在启动服务之前写 */
function seedEmbedTask(): void {
  const taskId = EMBED_TASK_ID;
  const now = Date.now();
  const task = {
    id: taskId,
    title: '演示：浏览器面板和模型操作网页',
    projectPath: DATA_DIR,
    workDir: DATA_DIR,
    isolation: 'none',
    branch: null,
    status: 'idle',
    createdAt: now,
    updatedAt: now,
    models: { supervisor: { provider: 'demo', modelId: 'demo' }, worker: { provider: 'demo', modelId: 'demo' } },
    cost: { supervisor: 0, worker: 0 },
    supervisorSessionFile: null,
    workerRuns: [],
    pinned: false,
    archived: false,
    titleEdited: false,
    unread: false,
    permissionMode: 'full',
    baseCommit: null,
    mergedAt: null,
    mergeCommit: null,
  };
  const taskDir = path.join(DATA_DIR, 'tasks', taskId);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify(task, null, 2), 'utf8');
  writeFileSync(
    path.join(taskDir, 'events.jsonl'),
    [
      { seq: 1, ts: now - 60_000, event: { t: 'user', text: '打开本地的注册页，填一个邮箱提交，看看提示对不对' } },
      { seq: 2, ts: now - 59_000, event: { t: 'assistant_end', scope: 'supervisor', text: '好的，我在右边的浏览器里打开注册页，填邮箱后提交，再看页面给出的提示。' } },
    ]
      .map((e) => JSON.stringify({ taskId, ...e }))
      .join('\n') + '\n',
    'utf8',
  );
}

/**
 * 验收：浏览器面板 + 模型操作网页，真实渲染截图。
 * 用独立的数据目录跑（CODINGBOT_HOME 指向临时目录，不碰用户真实会话）：灌一个演示会话 →
 * 在本机起一个演示网页 → 走和模型同一条路径（会话浏览器的 act）打开、读页面、输入、点击、截图 →
 * 分别在几种窗口宽度下截主窗口，并在面板收起、窗口隐藏时再操作一次，确认后台也能用。
 */
async function runEmbedShot(dir: string) {
  const deadline = Date.now() + 60000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
  const result: Record<string, unknown> = { ok: false, port };
  mkdirSync(dir, { recursive: true });
  const finish = async () => {
    result.logTail = logTail.slice(-1200);
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
    quitting = true;
    await stopServer();
    app.exit(result.ok ? 0 : 1);
  };
  if (port === null || !win || !browsers) {
    result.error = '服务或会话浏览器没有起来';
    await finish();
    return;
  }
  const mgr = browsers;
  const base = `http://127.0.0.1:${port}`;
  const taskId = EMBED_TASK_ID;

  // 演示网页：一个表单、一个结果区、一个新窗口链接
  const page = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>注册 · 演示站</title>
<style>body{font:15px system-ui,'Microsoft YaHei';margin:0;background:#f6f7fb;color:#1f2430}main{max-width:520px;margin:48px auto;background:#fff;border-radius:14px;padding:28px 32px;box-shadow:0 8px 30px rgba(0,0,0,.08)}
h1{font-size:22px;margin:0 0 18px}label{display:block;margin:14px 0 6px;font-weight:600}input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cfd5e3;border-radius:8px;font-size:15px}
button{margin-top:18px;padding:10px 18px;border:0;border-radius:8px;background:#2d6cdf;color:#fff;font-size:15px;cursor:pointer}#msg{margin-top:16px;min-height:22px;color:#18794e}a{color:#2d6cdf}</style></head>
<body><main><h1>注册账号</h1><form id="f"><label for="email">邮箱</label><input id="email" placeholder="you@example.com">
<label for="name">昵称</label><input id="name" placeholder="怎么称呼你"><button type="submit">提交注册</button></form>
<div id="msg"></div><p><a href="/next" target="_blank">在新窗口打开下一页</a></p></main>
<script>document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();const v=document.getElementById('email').value;document.getElementById('msg').textContent=v.includes('@')?'注册成功：'+v:'邮箱格式不对';});</script></body></html>`;
  const next = `<!doctype html><html><head><meta charset="utf-8"><title>第二页 · 演示站</title></head><body style="font:15px system-ui;padding:40px"><h1>第二页</h1><p>新窗口链接在当前标签页打开了。</p></body></html>`;
  const demo = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/next' ? next : page);
  });
  await new Promise<void>((r) => demo.listen(0, '127.0.0.1', () => r()));
  const demoUrl = `http://127.0.0.1:${(demo.address() as AddressInfo).port}/`;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const js = <T>(code: string): Promise<T | null> => win!.webContents.executeJavaScript(code).catch(() => null) as Promise<T | null>;
  const shotWindow = async (): Promise<Buffer | null> => {
    try {
      const id = win!.getMediaSourceId();
      const b = win!.getBounds();
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: Math.round(b.width * 1.25), height: Math.round(b.height * 1.25) } });
      const src = sources.find((s) => s.id === id) ?? sources.find((s) => s.name.includes('码班') || s.name.includes('Maban'));
      if (src && !src.thumbnail.isEmpty()) return src.thumbnail.toPNG();
    } catch {
      /* 退回到 WebContents 截图（不含内嵌网页） */
    }
    try {
      return (await win!.webContents.capturePage()).toPNG();
    } catch {
      return null;
    }
  };
  const save = async (name: string) => {
    await sleep(700);
    const png = await shotWindow();
    if (png) writeFileSync(path.join(dir, `${name}.png`), png);
  };
  const steps: Array<Record<string, unknown>> = [];
  const act = async (label: string, req: Omit<Parameters<SessionBrowserManager['act']>[0], 'taskId' | 'actor'>) => {
    const t0 = Date.now();
    try {
      const out = await mgr.act({ taskId, actor: { scope: 'supervisor', label: tr('班头') }, ...req });
      if (out.shot) writeFileSync(path.join(dir, `agent-${label}.jpg`), out.shot.data);
      steps.push({
        label,
        ok: true,
        ms: Date.now() - t0,
        message: out.message,
        url: out.url,
        viewport: out.viewport,
        shot: out.shot ? `${out.shot.width}x${out.shot.height}${out.shotNote ? '（后台重开）' : ''}` : out.shotError ?? null,
      });
      return out;
    } catch (e) {
      steps.push({ label, ok: false, ms: Date.now() - t0, error: (e as Error).message });
      return null;
    }
  };

  try {
    if (!win.isVisible()) win.showInactive();
    win.setSize(1360, 860);
    await win.webContents.loadURL('about:blank').catch(() => undefined);
    await win.webContents.loadURL(`${base}/#/task/${taskId}`).catch(() => undefined);
    await sleep(2600);

    // 1) 模型打开网页：界面应该自己展开浏览器面板，对话仍在左边
    const opened = await act('open', { action: 'open', url: demoUrl });
    await sleep(800);
    result.paneAfterOpen = await js('!!document.querySelector("[data-browser-pane]")');
    const snap = await act('snapshot', { action: 'snapshot' });
    result.snapshotHead = snap?.page.split('\n').slice(0, 12).join('\n') ?? null;
    const emailRef = Number(/\[(\d+)\] textbox "邮箱"/.exec(snap?.page ?? '')?.[1] ?? NaN);
    await act('type-email', { action: 'type', target: Number.isFinite(emailRef) ? { ref: emailRef } : { label: '邮箱' }, text: 'demo@maban.dev', intent: '填邮箱' });
    await act('type-name', { action: 'type', target: { label: '昵称' }, text: '码班', intent: '填昵称' });
    const clicked = await act('click-submit', { action: 'click', target: { label: '提交注册' }, screenshot: true, intent: '提交注册，看提示对不对' });
    result.afterSubmit = /注册成功：demo@maban\.dev/.test(clicked?.page ?? '');
    result.changesAfterSubmit = clicked?.changes ?? null;
    await save('01-split-1360');

    // 1b) 用户在面板上点「我来接手」：模型的操作被拒（423），面板写明模型已暂停；点「交还」恢复
    const clickButton = (re: string) => js(`(() => { const b = [...document.querySelectorAll('[data-browser-pane] button')].find((x) => ${re}.test(x.textContent || '')); b?.click(); return !!b; })()`);
    result.takeoverButton = await clickButton('/我来接手|Take over/');
    await sleep(600);
    const refused = await mgr
      .act({ taskId, actor: { scope: 'supervisor' }, action: 'snapshot' })
      .then(() => 0, (e: { status?: number }) => e.status ?? -1);
    result.takeoverRefused = mgr.getState(taskId).takeover && refused === 423;
    await save('01b-takeover');
    result.handBackButton = await clickButton('/交还|Hand back/');
    await sleep(600);
    result.handedBack = !mgr.getState(taskId).takeover;

    // 1c) 窗口被别的窗口整个挡住时（你在用别的软件），面板里的网页照样收得到真实鼠标点击
    const wb = win.getBounds();
    const cover = new BrowserWindow({
      x: wb.x - 20,
      y: wb.y - 20,
      width: wb.width + 40,
      height: wb.height + 40,
      show: false,
      frame: false,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      backgroundColor: '#333333',
    });
    await cover.loadURL('about:blank').catch(() => undefined);
    cover.showInactive();
    await sleep(1500);
    await act('covered-type', { action: 'type', target: { label: '邮箱' }, text: 'covered@maban.dev' });
    const covered = await act('covered-click', { action: 'click', target: { label: '提交注册' } });
    result.coveredClick = { ok: /注册成功：covered@maban\.dev/.test(covered?.page ?? ''), trusted: !!covered && !/页面脚本模拟|page script/.test(covered.message) };
    cover.destroy();
    await sleep(500);
    // 1d) 窗口最小化时也一样
    win.minimize();
    await sleep(1200);
    await act('minimized-type', { action: 'type', target: { label: '邮箱' }, text: 'mini@maban.dev' });
    const mini = await act('minimized-click', { action: 'click', target: { label: '提交注册' } });
    result.minimizedClick = /注册成功：mini@maban\.dev/.test(mini?.page ?? '');
    win.restore();
    win.showInactive();
    await sleep(900);

    // 2) 几种窗口宽度
    for (const [w, h] of [[1280, 800], [1600, 900], [1920, 1080]] as const) {
      win.setSize(w, h);
      await sleep(900);
      await save(`02-split-${w}`);
    }
    win.setSize(1360, 860);
    await sleep(600);

    // 3) 窄窗口：浏览器盖在对话上
    win.setSize(1000, 760);
    await sleep(900);
    result.narrowMode = await js('document.querySelector("[data-browser-pane]")?.getAttribute("data-mode") ?? null');
    await save('03-overlay-1000');
    win.setSize(1360, 860);
    await sleep(800);

    // 4) 新窗口链接在当前标签页打开
    await act('click-new-window-link', { action: 'click', target: { label: '在新窗口打开下一页' } });
    await sleep(600);
    result.newWindowStayed = (await act('snapshot-after-link', { action: 'snapshot' }))?.url.endsWith('/next') ?? false;
    await act('back', { action: 'back' });

    // 5) 收起面板后模型照样能操作和截图
    await js('document.querySelector("[data-browser-toggle]")?.click()');
    await sleep(700);
    result.paneClosed = !(await js('!!document.querySelector("[data-browser-pane]")'));
    await act('hidden-type', { action: 'type', target: { label: '邮箱' }, text: 'hidden@maban.dev', submit: true });
    const hiddenShot = await act('hidden-screenshot', { action: 'screenshot' });
    result.hiddenWorks = /注册成功：hidden@maban\.dev/.test(hiddenShot?.page ?? '') && !!hiddenShot?.shot;
    // 面板收着时点击：页面不出画面，真实鼠标事件送不进去，改用页面脚本模拟
    await act('hidden-type-2', { action: 'type', target: { label: '邮箱' }, text: 'click@maban.dev' });
    const hiddenClick = await act('hidden-click', { action: 'click', target: { label: '提交注册' } });
    result.hiddenClickWorks = /注册成功：click@maban\.dev/.test(hiddenClick?.page ?? '') && /页面脚本模拟|page script/.test(hiddenClick?.message ?? '');
    await save('04-pane-closed');

    // 6) 窗口隐藏（相当于缩到托盘）时也能操作
    win.hide();
    await sleep(700);
    const trayShot = await act('tray-screenshot', { action: 'screenshot', width: 1280, height: 800 });
    result.trayWorks = !!trayShot?.shot;
    await act('tray-type', { action: 'type', target: { label: '邮箱' }, text: 'tray@maban.dev' });
    const trayClick = await act('tray-click', { action: 'click', target: { label: '提交注册' } });
    result.trayClickWorks = /注册成功：tray@maban\.dev/.test(trayClick?.page ?? '');
    win.showInactive();
    await sleep(800);
    await js('document.querySelector("[data-browser-toggle]")?.click()');
    await sleep(900);
    await save('05-pane-reopened');

    // 7) 面板重新显示后直接截图，以及临时按 375 宽的视口截一张（页面状态不丢）
    const shownShot = await act('shown-screenshot', { action: 'screenshot' });
    result.shownShotDirect = !!shownShot?.shot && !shownShot.shotNote;
    const narrowShot = await act('screenshot-375', { action: 'screenshot', width: 375, height: 812 });
    result.narrowShot = narrowShot?.shot ? `${narrowShot.shot.width}x${narrowShot.shot.height}` : narrowShot?.shotError ?? null;
    result.afterNarrowViewport = await mgr.act({ taskId, actor: { scope: 'supervisor' }, action: 'snapshot' }).then((o) => o.viewport).catch(() => null);

    // 8) 弹窗打开时网页换成静态画面，弹窗不会被网页盖住
    // 界面可能是中文也可能是英文
    await js('[...document.querySelectorAll("header button")].find((b) => /改动|Changes/.test(b.textContent || ""))?.click()');
    await sleep(900);
    result.sceneWithDialog = mgr.getScene();
    await save('06-dialog-over-pane');
    // 点弹窗外的遮罩关掉它（改动面板在遮罩上按下鼠标就关）
    await js('(() => { const m = document.querySelector(".fixed.inset-0"); m?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); return !!m; })()');
    await sleep(900);
    result.sceneAfterDialog = mgr.getScene();

    // 9) 拖分隔条：拖动期间网页换成静态画面（鼠标事件才不会被网页吃掉），松手后按新宽度贴回去
    const beforeDrag = mgr.getScene().bounds;
    await js(
      '(() => { const s = document.querySelector("[role=separator]"); if (!s) return false; const r = s.getBoundingClientRect(); window.__dragX = r.left + r.width / 2; s.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: window.__dragX, clientY: r.top + 200, pointerId: 1 })); return true; })()',
    );
    await sleep(500);
    const midDrag = mgr.getScene();
    await js('window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: window.__dragX - 160, clientY: 300, pointerId: 1 }))');
    await sleep(300);
    await js('window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: window.__dragX - 160, clientY: 300, pointerId: 1 }))');
    await sleep(900);
    const afterDrag = mgr.getScene();
    result.drag = { before: beforeDrag, midVisible: midDrag.visible, after: afterDrag.bounds, afterVisible: afterDrag.visible };
    await save('07-after-drag');

    // 10) 弹窗让开标题栏：设置窗口的顶边在标题栏（50px）下面，遮罩不可拖动。
    //     否则盖在标题栏上的下拉框、关闭按钮点上半截会变成拖窗口，落在右上角系统按钮下面的根本点不到
    await js('document.querySelector("button[title=\\"设置\\"], button[title=\\"Settings\\"]")?.click()');
    await sleep(1200);
    result.settingsDialog = await js<{ top: number; region: string } | null>(
      '(() => { const d = document.querySelector("[role=dialog][aria-modal=true]"); const b = d && d.closest(".modal-backdrop"); if (!d || !b) return null; return { top: Math.round(d.getBoundingClientRect().top), region: getComputedStyle(b).getPropertyValue("-webkit-app-region") || getComputedStyle(b).webkitAppRegion || "" }; })()',
    );
    await save('08-settings-dialog');
    await js('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    await sleep(500);

    result.opened = !!opened;
    result.steps = steps;
    result.state = mgr.getState(taskId);
    result.diag = mgr.debugState();
    result.actions = mgr.getActions(taskId).map((a) => `${a.kind}:${a.ok === false ? 'fail' : 'ok'}`);
    result.ok =
      !!opened &&
      result.paneAfterOpen === true &&
      result.afterSubmit === true &&
      result.takeoverRefused === true &&
      result.handedBack === true &&
      (result.coveredClick as { ok?: boolean; trusted?: boolean } | undefined)?.ok === true &&
      (result.coveredClick as { ok?: boolean; trusted?: boolean } | undefined)?.trusted === true &&
      result.minimizedClick === true &&
      result.hiddenWorks === true &&
      result.hiddenClickWorks === true &&
      result.trayWorks === true &&
      result.trayClickWorks === true &&
      ((result.settingsDialog as { top?: number } | null)?.top ?? 0) >= 50 &&
      (result.settingsDialog as { region?: string } | null)?.region === 'no-drag' &&
      result.shownShotDirect === true &&
      (result.sceneWithDialog as { visible?: boolean } | undefined)?.visible === false &&
      (result.sceneAfterDialog as { visible?: boolean } | undefined)?.visible === true &&
      midDrag.visible === false &&
      afterDrag.visible === true &&
      // 往左拖 160px，对话栏会停在最小宽度 360，所以浏览器至少变宽几十像素
      (afterDrag.bounds?.width ?? 0) > (beforeDrag?.width ?? 0) + 50;
  } catch (e) {
    result.error = (e as Error).stack ?? String(e);
    result.steps = steps;
  }
  demo.close();
  await finish();
}


if (gotSingleLock) {
  app.whenReady().then(() => {
    app.setAppUserModelId('com.codingbot.desktop');
    // 启动时按保存的主题偏好设系统外观（须在 ready 之后、创建窗口之前；窗口底色和启动页都靠它）
    nativeTheme.themeSource = themePref;
    // macOS 的复制、粘贴、撤销等快捷键由原生编辑菜单提供。
    Menu.setApplicationMenu(process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null);
    initLog();
    registerIpc();
    setupUpdates();
    createWindow();
    createTray();
    startUiWatch();
    if (EMBED_SHOT) seedEmbedTask();
    void startServer();
    if (SELF_TEST) void runSelfTest(SELF_TEST);
    else if (SHOTS_DIR) void runShots(SHOTS_DIR);
    else if (EMBED_SHOT) void runEmbedShot(EMBED_SHOT);
    else if (UPDATE_TEST_DIR) void runUpdateTest(UPDATE_TEST_DIR);
  });

  // 退出时收掉内置浏览器桥，并删掉发现文件，避免留下能连的端口
  app.on('will-quit', () => {
    computer?.dispose();
    office?.dispose();
    cleanupSyncAndHandles();
  });

  app.on('window-all-closed', () => {
    if (!quitting) return;
    app.quit();
  });
}

import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray, utilityProcess } from 'electron';
import type { IpcMainInvokeEvent, UtilityProcess } from 'electron';
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAllowedOpenPath, isExternalHttpUrl, isTrustedSender } from './security.js';
import type { BridgeHandle } from './browserBridge.js';
import { startBrowserBridge } from './browserBridge.js';
import { SessionBrowserManager } from './sessionBrowser.js';
import type { SessionBrowserEvent } from './sessionBrowser.js';

// ------------------------------------------------------------------ 布局：开发时在仓库里，打包后在 resources/app 里
// 截图自检在部分显卡上会因 GPU 合成报 UnknownVizError；关掉硬件加速最稳定（不影响正常使用）
if (process.argv.some((a) => a.startsWith('--shots='))) app.disableHardwareAcceleration();
const packagedServer = path.join(__dirname, '..', 'server', 'index.js');
const PACKAGED = existsSync(packagedServer);
const SERVER_ENTRY = PACKAGED ? packagedServer : path.join(__dirname, '..', '..', 'server', 'dist', 'index.js');
const WEB_DIR = PACKAGED ? path.join(__dirname, '..', 'web') : path.join(__dirname, '..', '..', 'web', 'dist');
const STATIC_DIR = path.join(__dirname, '..', 'static');
const DATA_DIR = process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const SELF_TEST = process.argv.find((a) => a.startsWith('--self-test='))?.slice('--self-test='.length);
const SHOTS_DIR = !app.isPackaged ? process.argv.find((a) => a.startsWith('--shots='))?.slice('--shots='.length) : undefined;
/** 验收用：用灌进去的会话把浏览器嵌进主界面截图（不会真去调用模型） */
const EMBED_SHOT = !app.isPackaged ? process.argv.find((a) => a.startsWith('--embed-shot='))?.slice('--embed-shot='.length) : undefined;

const BG = '#0c1118';
let win: BrowserWindow | null = null;
let server: UtilityProcess | null = null;
let port: number | null = null;
let quitting = false;
let cleanedUp = false;
let logTail = '';
let logStream: WriteStream | null = null;
let logBytes = 0;
let startTimer: NodeJS.Timeout | null = null;
let startInFlight: Promise<void> | null = null;
let tray: Tray | null = null;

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

/** 把浏览器的一步操作转成对话事件：用户能在时间线里看到「它打开了什么、加载完成没有」 */
async function reportBrowserAction(ev: SessionBrowserEvent): Promise<void> {
  if (port === null) return;
  try {
    await fetch(`http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(ev.taskId)}/browser-actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: ev.kind, detail: ev.detail, url: ev.url, ...(ev.title ? { title: ev.title } : {}) }),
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
      // 用户让模型打开网页时，主界面自动切到这个会话、这个标签，用户不会错过
      focusTask: (taskId) => win?.webContents.send('browser:focusTask', taskId),
    });
    browsers.bindMainWindow(() => win);
    // 操作记录统一由会话浏览器管理器的 onEvent 上报（单一来源，避免同一动作记录两遍）
    browserBridge = await startBrowserBridge({ browsers });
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
      showError(`找不到服务程序：${SERVER_ENTRY}。开发模式下请先运行 npm run build -w server。`);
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
      serviceName: '码班 服务',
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
      } else if (m?.type === 'fatal') {
        if (startTimer) {
          clearTimeout(startTimer);
          startTimer = null;
        }
        showError(m.message ?? '服务启动失败');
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
      if (!quitting) showError(`服务意外退出（退出码 ${code}）。`);
    });
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => {
      if (port === null && server === child) showError('服务 30 秒内没有启动完成。');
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

// ------------------------------------------------------------------ IPC
function guard<A extends unknown[], R>(fn: (e: IpcMainInvokeEvent, ...args: A) => R) {
  return (e: IpcMainInvokeEvent, ...args: A): R => {
    if (!isTrustedSender(e.senderFrame?.url, { port, staticDir: STATIC_DIR })) throw new Error('拒绝：调用来源不可信');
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
      const r = await dialog.showOpenDialog(win, { title: '选择项目文件夹', properties: ['openDirectory'] });
      return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
    }),
  );
  ipcMain.handle(
    'shell:openPath',
    guard(async (_e, p: unknown) => {
      if (!isAllowedOpenPath(p, await allowedOpenPaths())) return { ok: false, error: '只能打开项目目录或任务目录' };
      const err = await shell.openPath(p);
      return err ? { ok: false, error: err } : { ok: true };
    }),
  );
  ipcMain.handle(
    'notify',
    guard((_e, o: { title?: unknown; body?: unknown; taskId?: unknown }) => {
      if (!Notification.isSupported()) return;
    const n = new Notification({ title: String(o?.title ?? '码班').slice(0, 120), body: String(o?.body ?? '').slice(0, 300), silent: false });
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
    'app:openLogs',
    guard(async () => {
      mkdirSync(LOG_DIR, { recursive: true });
      await shell.openPath(LOG_DIR);
    }),
  );
  ipcMain.handle(
    'app:quitDecision',
    guard(async (_e, decision: unknown) => {
      if (decision === 'tray') {
        win?.hide();
      } else if (decision === 'quit') {
        await doQuit();
      }
      // cancel：什么都不做，窗口保持原样
    }),
  );
  // 会话浏览器：面板轮询取截图 / 用户在面板里关闭 / 主界面切到某个会话
  ipcMain.handle(
    'browser:state',
    guard((_e, rawId: unknown) => {
      if (!browsers) return { ok: false, error: '内置浏览器没有启动' };
      const taskId = String(rawId ?? '').trim();
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      return browsers.getState(taskId);
    }),
  );
  ipcMain.handle(
    'browser:snapshot',
    guard(async (_e, rawId: unknown) => {
      if (!browsers) return { ok: false, error: '内置浏览器没有启动' };
      const taskId = String(rawId ?? '').trim();
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      try {
        const shot = await browsers.capture(taskId);
        return shot ? { ok: true, ...shot } : { ok: false, error: '这个会话还没有打开过浏览器' };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  ipcMain.handle(
    'browser:close',
    guard((_e, rawId: unknown) => {
      const taskId = String(rawId ?? '').trim();
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      browsers?.close(taskId);
      return { ok: true };
    }),
  );
  /**
   * 界面布局同步：当前任务 / 当前标签（chat|browser|…）/ 浏览器内容区（窗口内坐标）。
   * 只有「浏览器标签 + 有内容区」时才把会话浏览器视图挂上去，切走就摘下来（状态保留）。
   */
  ipcMain.handle(
    'browser:scene',
    guard((_e, scene: unknown) => {
      if (!browsers) return { ok: false, error: '内置浏览器没有启动' };
      const o = scene && typeof scene === 'object' ? (scene as Record<string, unknown>) : {};
      const taskId = typeof o.taskId === 'string' && o.taskId && o.taskId !== 'new' ? o.taskId : null;
      const tab = typeof o.tab === 'string' ? o.tab.slice(0, 24) : 'chat';
      const raw = o.bounds && typeof o.bounds === 'object' ? (o.bounds as Record<string, unknown>) : null;
      const bounds =
        raw && [raw.x, raw.y, raw.width, raw.height].every((n) => typeof n === 'number' && Number.isFinite(n))
          ? { x: Number(raw.x), y: Number(raw.y), width: Number(raw.width), height: Number(raw.height) }
          : undefined;
      browsers.setScene({ taskId, tab, ...(bounds ? { bounds } : {}) });
      return { ok: true };
    }),
  );
  ipcMain.handle('browser:active', guard(() => ({ taskId: browsers?.getActive() ?? null })));
  /** 地址栏「打开」：在当前会话里导航（只有 http/https） */
  ipcMain.handle(
    'browser:navigate',
    guard(async (_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: '内置浏览器没有启动' };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      try {
        const out = await browsers.navigateInput(taskId, String(o.url ?? ''));
        return { ok: true, url: out.url, title: out.title };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }),
  );
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  ipcMain.handle(
    'browser:control',
    guard((_e, raw: unknown) => {
      if (!browsers) return { ok: false, error: '内置浏览器没有启动' };
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const taskId = String(o.taskId ?? '').trim();
      const action = String(o.action ?? '');
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      if (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'stop') {
        return { ok: false, error: '不认识的操作' };
      }
      return browsers.control(taskId, action);
    }),
  );
  ipcMain.handle(
    'browser:drop',
    guard((_e, rawId: unknown) => {
      const taskId = String(rawId ?? '').trim();
      if (taskId) browsers?.close(taskId);
      return { ok: true };
    }),
  );
}

// ------------------------------------------------------------------ 窗口
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: BG,
    title: '码班',
    icon: path.join(STATIC_DIR, 'icon.png'),
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 18 } }
      : { titleBarOverlay: { color: BG, symbolColor: '#d4d4d4', height: 50 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => {
    if (!SELF_TEST) win?.show();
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
    if (quitting || !win || win.isDestroyed()) return;
    if (port !== null) void win.loadURL(`http://127.0.0.1:${port}/`);
    else showError(`界面渲染进程意外退出（${details.reason}）`);
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    void requestQuitConfirm();
  });
  win.on('minimize', () => {
    if (quitting || process.platform === 'darwin') return;
    win?.hide();
  });
  win.on('closed', () => {
    win = null;
  });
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
  // 先摘下原生浏览器视图，避免挡住应用内退出确认弹窗
  browsers?.setScene({ taskId: null, tab: 'chat' });
  const busy = await busyTaskCount();
  const url = win.webContents.getURL();
  if (port !== null && url.startsWith(`http://127.0.0.1:${port}/`)) {
    win.webContents.send('app:quitPrompt', { busy });
    return;
  }
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['退出', '取消'],
    defaultId: 1,
    cancelId: 1,
    title: '确认退出',
    message: busy > 0 ? `有 ${busy} 个任务正在进行` : '要退出码班吗？',
    detail: '退出会中止正在运行的任务。对话记录会保留，下次打开后可以继续。',
  });
  if (r.response === 0) void doQuit();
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

async function doQuit() {
  if (quitting) return;
  quitting = true;
  await stopServer();
  cleanupSyncAndHandles();
  app.quit();
}

/** 系统托盘：关闭/最小化后从托盘恢复，右键可退出。 */
function createTray() {
  if (tray) return;
  const img = nativeImage.createFromPath(path.join(STATIC_DIR, 'icon.png'));
  const icon = process.platform === 'darwin' && !img.isEmpty() ? img.resize({ width: 18, height: 18 }) : img;
  tray = new Tray(icon);
  tray.setToolTip('码班');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主界面', click: () => showMainWindow() },
      { type: 'separator' },
      { label: '退出码班', click: () => void requestQuitConfirm() },
    ]),
  );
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
      // 顺手截一张这个任务的「浏览器」标签：页面还没打开时是引导页，打开过就能看到内嵌网页和步骤条
      await win!.webContents
        .executeJavaScript(
          "(() => { const btns = [...document.querySelectorAll('nav[aria-label=\"视图标签\"] button')]; const b = btns.find((x) => (x.textContent || '').includes('浏览器')); if (b && !b.disabled) { b.click(); return true; } return false; })()",
        )
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 900));
      await shoot(`${String(++idx + 1).padStart(2, '0')}-task-${t.status}-browser`);
    }
    // 设置：重新加载到 #/settings（store 启动时会读 hash 打开对话框）
    await goto('#/settings');
    await shoot('09-settings');
    result.ok = true;
  }
  result.logTail = logTail.slice(-1200);
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  quitting = true;
  await stopServer();
  app.exit(result.ok ? 0 : 1);
}

/**
 * 验收：把浏览器嵌进主界面截图。
 * 用独立的 HOME 跑（不碰用户真实会话）：灌一个演示会话 → 让服务端记浏览器事件 →
 * 通过会话浏览器（和模型走的同一条路径）打开一个真实网页 → 截主界面的「浏览器」标签。
 */
async function runEmbedShot(dir: string) {
  const deadline = Date.now() + 60000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
  const result: Record<string, unknown> = { ok: false, port };
  if (port === null || !win) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...result, error: '服务没有起来' }, null, 2));
    quitting = true;
    app.exit(1);
    return;
  }
  mkdirSync(dir, { recursive: true });
  const base = `http://127.0.0.1:${port}`;
  // 必须符合服务端任务 id 规则：t_ + 6~40 位小写字母或数字
  const taskId = 't_demo4browser';
  const now = Date.now();
  // 直接写成服务端 task.json 的形状（不跨包引用类型，免得 desktop 的 rootDir 被打穿）
  const task = {
    id: taskId,
    title: '演示：内置浏览器嵌在程序里',
    projectPath: 'C:\\Users\\Administrator\\Desktop\\codingBot',
    workDir: 'C:\\Users\\Administrator\\Desktop\\codingBot',
    isolation: 'none',
    branch: null,
    status: 'idle',
    createdAt: now,
    updatedAt: now,
    models: {
      supervisor: { provider: 'demo', modelId: 'demo' },
      worker: { provider: 'demo', modelId: 'demo' },
    },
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
    JSON.stringify({
      taskId,
      seq: 1,
      ts: now - 60_000,
      event: { t: 'user_message', text: '打开 https://www.baidu.com/ 看看页面对不对' },
    }) + '\n',
    'utf8',
  );

  const record = (kind: string, detail: string, url: string, title?: string) =>
    fetch(`${base}/api/tasks/${taskId}/browser-actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, detail, url, ...(title ? { title } : {}) }),
    }).catch(() => undefined);

  try {
    if (browsers) {
      await record('open', '正在打开 https://www.baidu.com/', 'https://www.baidu.com/');
      await browsers.open({ taskId, url: 'https://www.baidu.com/', waitMs: 1500, sender: 'agent' });
      await record('loaded', '加载完成：百度一下，你就知道', 'https://www.baidu.com/', '百度一下，你就知道');
    }
    // 主进程自己驱动：先确保页面加载完演示会话，再点真实的「浏览器」标签（与用户操作同一路径）
    const goto = async (hash: string) => {
      await win!.webContents.loadURL('about:blank').catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      await win!.webContents.loadURL(`${base}/${hash}`).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2600));
    };
    await goto(`#/task/${taskId}`);
    const tabResult = await win.webContents
      .executeJavaScript(
        "(() => { const b = [...document.querySelectorAll('nav[aria-label=\"视图标签\"] button')].find((x) => (x.textContent || '').includes('浏览器')); if (!b) return 'no-tab'; if (b.disabled) return 'disabled'; b.click(); return 'clicked'; })()",
      )
      .catch(() => 'error');
    result.tabClick = tabResult;
    await new Promise((r) => setTimeout(r, 4000));
    // 整窗（含内嵌视图）：截图模式的窗口是隐藏的，先无害显示，等系统合成出子视图（网页是白底，不是深色）
    let png: Buffer | null = null;
    if (!win.isVisible()) win.showInactive();
    const shotWindow = async (): Promise<Buffer | null> => {
      try {
        const id = win!.getMediaSourceId();
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1702, height: 1078 } });
        const src = sources.find((s) => s.id === id) ?? sources.find((s) => s.name.includes('码班'));
        if (src && !src.thumbnail.isEmpty()) return src.thumbnail.toPNG();
      } catch {
        /* 退回到下面的 WebContents 截图 */
      }
      try {
        return (await win!.webContents.capturePage()).toPNG();
      } catch {
        return null;
      }
    };
    // 最多等 12 秒：网页白底出现说明子视图已经合成进来
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 600));
      const shot = await shotWindow();
      if (!shot || shot.length < 200) continue;
      const p = nativeImage.createFromBuffer(shot);
      const size = p.getSize();
      const mid = p.crop({ x: Math.round(size.width * 0.55), y: Math.round(size.height * 0.3), width: 40, height: 40 }).toBitmap();
      // 中间偏右区域：百度页面是白色，没合成时是深色
      let bright = 0;
      for (let k = 0; k < mid.length; k += 4) bright += mid[k] + mid[k + 1] + mid[k + 2];
      if (bright / (mid.length / 4) > 380) {
        png = shot;
        break;
      }
      png = png ?? shot;
    }
    if (!SELF_TEST && !EMBED_SHOT) win.hide();
    if (png) writeFileSync(path.join(dir, 'browser-embed.png'), png);
    const snap = await browsers?.capture(taskId);
    if (snap?.png) writeFileSync(path.join(dir, 'browser-view.png'), Buffer.from(snap.png, 'base64'));
    const scene = browsers?.getScene();
    const diag = browsers?.debugState();
    result.view = snap ? { url: snap.url, title: snap.title, loading: snap.loading } : null;
    result.scene = scene ?? null;
    result.diag = diag ?? null;
    result.actions = browsers?.getActions(taskId).map((a) => a.kind) ?? [];
    result.ok = !!png && !!snap && scene?.tab === 'browser';
  } catch (e) {
    result.error = (e as Error).message;
  }
  result.logTail = logTail.slice(-1200);
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  quitting = true;
  await stopServer();
  app.exit(result.ok ? 0 : 1);
}


if (gotSingleLock) {
  app.whenReady().then(() => {
    app.setAppUserModelId('com.codingbot.desktop');
    // macOS 的复制、粘贴、撤销等快捷键由原生编辑菜单提供。
    Menu.setApplicationMenu(process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null);
    initLog();
    registerIpc();
    createWindow();
    createTray();
    void startServer();
    if (SELF_TEST) void runSelfTest(SELF_TEST);
    else if (SHOTS_DIR) void runShots(SHOTS_DIR);
    else if (EMBED_SHOT) void runEmbedShot(EMBED_SHOT);
  });

  // 退出时收掉内置浏览器桥，并删掉发现文件，避免留下能连的端口
  app.on('will-quit', () => {
    cleanupSyncAndHandles();
  });

  app.on('window-all-closed', () => {
    if (!quitting) return;
    app.quit();
  });
}

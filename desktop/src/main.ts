import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray, utilityProcess } from 'electron';
import type { IpcMainInvokeEvent, UtilityProcess } from 'electron';
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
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
const SHOTS_DIR = process.argv.find((a) => a.startsWith('--shots='))?.slice('--shots='.length);

const BG = '#0a0a0a';
let win: BrowserWindow | null = null;
let server: UtilityProcess | null = null;
let port: number | null = null;
let quitting = false;
let logTail = '';
let startTimer: NodeJS.Timeout | null = null;
let tray: Tray | null = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

// ------------------------------------------------------------------ 日志
function initLog() {
  mkdirSync(LOG_DIR, { recursive: true });
  try {
    if (statSync(LOG_FILE).size > 5 * 1024 * 1024) writeFileSync(LOG_FILE, '');
  } catch {
    /* 第一次运行 */
  }
}
function log(text: string) {
  logTail = (logTail + text).slice(-6000);
  try {
    appendFileSync(LOG_FILE, text);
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
    browsers = new SessionBrowserManager({ onEvent: (ev) => void reportBrowserAction(ev) });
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

async function startServer() {
  await ensureBrowserBridge();
  port = null;
  log(`\n===== ${new Date().toISOString()} 启动服务 =====\n`);
  if (!existsSync(SERVER_ENTRY)) {
    showError(`找不到服务程序：${SERVER_ENTRY}。开发模式下请先运行 npm run build -w server。`);
    return;
  }
  void win?.loadFile(path.join(STATIC_DIR, 'loading.html'));
  // 后端是 Node，不读系统代理：这里用 Chromium 解析一次（含 PAC 脚本），交给后端在「跟随系统」时使用
  const systemProxy = await session.defaultSession.resolveProxy('https://api.anthropic.com').catch(() => null);
  const child = utilityProcess.fork(SERVER_ENTRY, [], {
  serviceName: '码班 服务',
    stdio: 'pipe',
    env: {
      ...process.env,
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
    if (m?.type === 'ready' && typeof m.port === 'number') {
      if (startTimer) clearTimeout(startTimer);
      port = m.port;
      void win?.loadURL(`http://127.0.0.1:${port}/`);
    } else if (m?.type === 'fatal') {
      showError(m.message ?? '服务启动失败');
    }
  });
  child.on('exit', (code) => {
    if (server === child) server = null;
    port = null;
    if (!quitting) showError(`服务意外退出（退出码 ${code}）。`);
  });
  if (startTimer) clearTimeout(startTimer);
  startTimer = setTimeout(() => {
    if (port === null && server === child) showError('服务 30 秒内没有启动完成。');
  }, 30000);
}

function stopServer(): Promise<void> {
  const child = server;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    child.once('exit', done);
    try {
      child.postMessage({ type: 'shutdown' }); // 让服务先中止任务、保存状态
    } catch {
      /* 已退出 */
    }
    setTimeout(() => {
      child.kill();
      setTimeout(done, 500);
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
  ipcMain.handle(
    'browser:show',
    guard((_e, rawId: unknown) => {
      const taskId = String(rawId ?? '').trim();
      if (!taskId) return { ok: false, error: '缺少会话 id' };
      if (!browsers?.has(taskId)) return { ok: false, error: '这个会话还没有打开过浏览器' };
      browsers.showOnly(taskId);
      return { ok: true };
    }),
  );
  ipcMain.handle('browser:active', guard(() => ({ taskId: browsers?.getActive() ?? null })));
  /**
   * 主界面切到了某个会话：只显示这个会话的浏览器，其它已打开的收起来（不销毁）。
   * 这是「切会话浏览器跟着变」的执行点。taskId 为空表示回到首页，全部收起。
   */
  ipcMain.handle(
    'browser:focus',
    guard((_e, rawId: unknown) => {
      const taskId = typeof rawId === 'string' && rawId && rawId !== 'new' ? rawId : null;
      browsers?.showOnly(taskId);
      return { ok: true, taskId };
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
    titleBarOverlay: { color: BG, symbolColor: '#d4d4d4', height: 36 },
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

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    void requestQuitConfirm();
  });
  win.on('minimize', () => {
    if (quitting) return;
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

async function doQuit() {
  if (quitting) return;
  quitting = true;
  await stopServer();
  app.exit(0);
}

/** 系统托盘：关闭/最小化后从托盘恢复，右键可退出。 */
function createTray() {
  if (tray) return;
  const img = nativeImage.createFromPath(path.join(STATIC_DIR, 'icon.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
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


app.whenReady().then(() => {
  app.setAppUserModelId('com.codingbot.desktop');
  Menu.setApplicationMenu(null);
  initLog();
  registerIpc();
  createWindow();
  createTray();
  void startServer();
  if (SELF_TEST) void runSelfTest(SELF_TEST);
  else if (SHOTS_DIR) void runShots(SHOTS_DIR);
});

// 退出时收掉内置浏览器桥，并删掉发现文件，避免留下能连的端口
app.on('will-quit', () => {
  const handle = browserBridge;
  browserBridge = null;
  browsers?.closeAll();
  browsers = null;
  tray?.destroy();
  tray = null;
  try {
    writeFileSync(path.join(DATA_DIR, 'browser-bridge.json'), JSON.stringify({ baseUrl: '', token: '' }), 'utf8');
  } catch {
    /* 忽略 */
  }
  if (handle) void handle.close();
});

app.on('window-all-closed', () => {
  if (!quitting) return;
  app.quit();
});

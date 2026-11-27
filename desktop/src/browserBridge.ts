// 内置浏览器桥：主进程里跑一个只监听 127.0.0.1 的小服务，用应用自带的 Chromium（Electron）开隐藏窗口截图。
// 服务端（打工模型）通过这个桥打开链接/本地页面并拿回截图，用来做真实的界面验证。
// 安全：只监听回环地址；必须带一次性 token；只允许 http/https；不开 nodeIntegration；禁止弹新窗口。
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrowserWindow } from 'electron';

export interface BridgeHandle {
  baseUrl: string;
  token: string;
  close: () => Promise<void>;
}

interface ShotBody {
  url?: unknown;
  width?: unknown;
  height?: unknown;
  waitMs?: unknown;
}

const MAX_BODY = 8 * 1024;
const DEFAULT_WAIT_MS = 800;
const MAX_WAIT_MS = 15_000;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 打开网址、等一会儿、截图 + 抓标题和正文 */
async function shoot(body: ShotBody): Promise<{ url: string; title: string; text: string; png: Buffer }> {
  const url = String(body.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('网址必须是 http:// 或 https://'), { status: 400 });
  const width = num(body.width, 1280, 320, 2400);
  const height = num(body.height, 900, 240, 2400);
  const waitMs = num(body.waitMs, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);

  const win = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, target) => {
      if (!/^https?:\/\//i.test(target)) e.preventDefault();
    });
    await win.loadURL(url);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const title = String(await win.webContents.executeJavaScript('document.title').catch(() => ''));
    const text = String(
      await win.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => ''),
    );
    const finalUrl = win.webContents.getURL() || url;
    const image = await win.capturePage();
    return { url: finalUrl, title, text, png: image.toPNG() };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

export async function startBrowserBridge(): Promise<BridgeHandle> {
  const token = randomBytes(16).toString('hex');

  const server = http.createServer((req, res) => {
    const send = (status: number, payload: unknown) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };

    if (req.method !== 'POST' || req.url !== '/shot') return send(404, { error: '没有这个接口' });
    if (req.headers['x-bridge-token'] !== token) return send(403, { error: '令牌不对' });

    void (async () => {
      try {
        const raw = await readBody(req);
        let parsed: ShotBody = {};
        try {
          parsed = JSON.parse(raw) as ShotBody;
        } catch {
          return send(400, { error: '请求体不是合法 JSON' });
        }
        const out = await shoot(parsed);
        return send(200, { ok: true, url: out.url, title: out.title, text: out.text, png: out.png.toString('base64') });
      } catch (e) {
        const err = e as Error & { status?: number };
        return send(err.status ?? 500, { error: err.message.slice(0, 300) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

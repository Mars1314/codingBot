/**
 * 模型请求走什么网络：直连，还是经过代理。
 *
 * 为什么要管：Node 不读系统代理。用户开着代理软件（系统代理指向 127.0.0.1:7897 之类）时，
 * 浏览器、PowerShell 都能上网，后端却直连出去，结果是「网络明明是好的，工具一直在重连」。
 *
 * 做法和 pi 自己的命令行一致（pi-coding-agent/dist/core/http-dispatcher.js）：
 * 用 undici 的 EnvHttpProxyAgent 设成全局 dispatcher，并让 fetch 用同一份 undici 实现。
 * 本机地址（127.0.0.1 / localhost）永远直连：内置浏览器桥、测试用的本地服务都不能绕到代理上去。
 */
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, install, setGlobalDispatcher } from 'undici';
import type { Dispatcher } from 'undici';
import type { ProxySettings } from '../types.js';

import { tr } from '../i18n.js';
export interface ResolvedProxy {
  /** custom=设置里填的；env=环境变量；electron=桌面版取到的系统代理；windows=Windows Internet 设置；none=直连 */
  source: 'custom' | 'env' | 'electron' | 'windows' | 'none';
  url: string | null;
}

const LOCAL_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]'];
const IDLE_TIMEOUT_MS = 300_000;
// Node 默认 250ms 就放弃一个地址族，高延迟线路上会把正常的连接掐掉（pi 用的也是 2 秒）
const FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;
const WIN_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** Windows「Internet 设置」里的 ProxyServer：`127.0.0.1:7897` 或 `http=a:1;https=b:2;socks=c:3` */
export function parseWindowsProxyServer(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  if (!s.includes('=')) return /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
  const parts = new Map<string, string>();
  for (const seg of s.split(';')) {
    const i = seg.indexOf('=');
    if (i > 0) parts.set(seg.slice(0, i).trim().toLowerCase(), seg.slice(i + 1).trim());
  }
  const pick = parts.get('https') || parts.get('http');
  if (!pick) return null; // 只配了 socks：undici 用不了
  return /^[a-z]+:\/\//i.test(pick) ? pick : `http://${pick}`;
}

/** Electron session.resolveProxy 的结果：`PROXY 127.0.0.1:7897; DIRECT`、`HTTPS h:p`、`DIRECT`、`SOCKS5 h:p` */
export function parseElectronProxy(v: string): string | null {
  for (const raw of v.split(';')) {
    const [kind, hostPort] = raw.trim().split(/\s+/, 2);
    const k = (kind ?? '').toUpperCase();
    if (k === 'DIRECT') return null;
    if (k === 'PROXY' && hostPort) return `http://${hostPort}`;
    if (k === 'HTTPS' && hostPort) return `https://${hostPort}`;
    // SOCKS / SOCKS5：undici 不支持，接着看下一项
  }
  return null;
}

function regQuery(name: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('reg', ['query', WIN_INTERNET_SETTINGS, '/v', name], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith(name));
      const m = line?.trim().match(/^\S+\s+REG_\w+\s+(.*)$/);
      resolve(m ? m[1].trim() : null);
    });
  });
}

async function readWindowsProxy(): Promise<string | null> {
  const enabled = await regQuery('ProxyEnable');
  if (!enabled || !/^0x0*1$/i.test(enabled)) return null;
  const server = await regQuery('ProxyServer');
  return server ? parseWindowsProxyServer(server) : null;
}

/** 按设置和环境决定代理。`readWindows` 只在测试里替换。 */
export async function resolveProxy(
  p: ProxySettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readWindows: () => Promise<string | null> = readWindowsProxy,
  platform: NodeJS.Platform = process.platform,
): Promise<ResolvedProxy> {
  const mode = p?.mode ?? 'system';
  if (mode === 'none') return { source: 'none', url: null };
  if (mode === 'custom') return p?.url ? { source: 'custom', url: p.url } : { source: 'none', url: null };
  const fromEnv = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (fromEnv) return { source: 'env', url: fromEnv };
  // 桌面版主进程用 Chromium 解析过系统代理（含 PAC），通过这个变量传进来；空字符串表示系统设置是直连
  if (env.CODINGBOT_SYSTEM_PROXY !== undefined) {
    const url = parseElectronProxy(env.CODINGBOT_SYSTEM_PROXY);
    return url ? { source: 'electron', url } : { source: 'none', url: null };
  }
  if (platform === 'win32') {
    const url = await readWindows().catch(() => null);
    if (url) return { source: 'windows', url };
  }
  return { source: 'none', url: null };
}

/** 本机地址加进 NO_PROXY，用户自己配的 NO_PROXY 保留 */
export function noProxyList(env: NodeJS.ProcessEnv = process.env): string {
  const user = (env.NO_PROXY || env.no_proxy || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...LOCAL_NO_PROXY, ...user])].join(',');
}

const MASK = '***';

/** 给人看的代理地址：密码换成 *** */
export function maskProxyUrl(url: string | null): string | null {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (u.password) u.password = MASK;
    return u.toString().replace(/\/$/, '');
  } catch {
    return url.replace(/\/\/([^:/@]+):[^@]*@/, `//$1:${MASK}@`);
  }
}

/** 接口返回的设置：代理密码打码（API Key 本来就不在设置里） */
export function publicSettings<T extends { proxy?: ProxySettings }>(s: T): T {
  if (!s.proxy?.url) return s;
  return { ...s, proxy: { ...s.proxy, url: maskProxyUrl(s.proxy.url) } };
}

/**
 * 界面拿到的是打过码的设置，原样存回来时把密码还原：
 * 主机、端口、用户名都没变、密码还是 *** 的，就沿用原来的密码。
 */
export function restoreProxyPassword(input: unknown, current: { proxy?: ProxySettings } | undefined): unknown {
  const inc = input as { proxy?: { url?: unknown } } | null;
  const url = inc?.proxy?.url;
  const cur = current?.proxy?.url;
  if (typeof url !== 'string' || !cur) return input;
  try {
    const a = new URL(url.trim());
    const b = new URL(cur);
    if (decodeURIComponent(a.password) !== MASK || a.host !== b.host || a.username !== b.username || a.protocol !== b.protocol) return input;
    return { ...(input as object), proxy: { ...(inc!.proxy as object), url: cur } };
  } catch {
    return input;
  }
}

// undici 中途终止流式响应时可能在 Client 上发 error 事件；不挂监听会让整个进程崩掉（pi 也这么处理）
function quiet<T extends Dispatcher>(d: T): T {
  if (d instanceof EventEmitter) EventEmitter.prototype.on.call(d, 'error', () => undefined);
  return d;
}

export function makeDispatcher(url: string | null, env: NodeJS.ProcessEnv = process.env): Dispatcher {
  const common = {
    allowH2: false,
    bodyTimeout: IDLE_TIMEOUT_MS,
    headersTimeout: IDLE_TIMEOUT_MS,
    connect: { autoSelectFamilyAttemptTimeout: FAMILY_ATTEMPT_TIMEOUT_MS },
  };
  if (!url) return quiet(new Agent(common));
  return quiet(new EnvHttpProxyAgent({ ...common, httpProxy: url, httpsProxy: url, noProxy: noProxyList(env), proxyTunnel: true }));
}

let installed = false;

/** 设成全局：之后所有模型请求（pi 和各家 SDK 都用全局 fetch）都按这个走 */
export function applyProxy(r: ResolvedProxy, env: NodeJS.ProcessEnv = process.env): void {
  setGlobalDispatcher(makeDispatcher(r.url, env));
  if (!installed) {
    // fetch 和 dispatcher 用同一份 undici 实现，避免 Node 自带 fetch 配 npm 版 dispatcher 时压缩响应解不开
    install();
    installed = true;
  }
}

export interface ConnectivityResult {
  ok: boolean;
  /** 收到的 HTTP 状态码。能收到任何状态码都说明网络是通的（401/404 也算通） */
  status: number | null;
  ms: number;
  /** 走的哪条路：「直连」或打过码的代理地址 */
  via: string;
  error: string | null;
}

/** 把底层错误翻成人话；via 是代理时，连接被拒基本就是代理软件没开 */
export function describeNetError(e: unknown, viaProxy: boolean): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code ?? '';
  const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
  if (err?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || /timeout/i.test(msg)) {
    return viaProxy ? tr('连接超时：代理没有响应，检查代理软件是否在运行、端口是否正确') : tr('连接超时：直连不通。如果你用代理软件，把网络代理设成「跟随系统」或填代理地址');
  }
  if (code === 'ECONNREFUSED') return viaProxy ? tr('连接被拒绝：代理软件没开，或代理端口写错了') : tr('连接被拒绝：目标地址没有服务在监听');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return tr('域名解析失败：检查地址是否写对，或网络/DNS 是否正常');
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return tr('连接被中途断开：网络不稳定，或代理/防火墙拦截了');
  if (/certificate|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(`${code} ${msg}`)) return tr('证书校验失败：代理或网络在替换 HTTPS 证书');
  return tr('连接失败：{p}', { p: (code || err?.message || String(e)).slice(0, 200) });
}

/** 用指定的代理设置实际请求一次 url，不改全局设置（设置页的「测试连接」用） */
export async function testConnectivity(url: string, r: ResolvedProxy, timeoutMs = 10_000): Promise<ConnectivityResult> {
  const via = r.url ? (maskProxyUrl(r.url) ?? tr('代理')) : tr('直连');
  const dispatcher = makeDispatcher(r.url);
  const t0 = Date.now();
  try {
    const res = await undiciFetch(url, { method: 'GET', redirect: 'manual', dispatcher, signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 407) return { ok: false, status: 407, ms: Date.now() - t0, via, error: tr('代理要求认证（407）：在代理地址里带上用户名和密码') };
    return { ok: true, status: res.status, ms: Date.now() - t0, via, error: null };
  } catch (e) {
    return { ok: false, status: null, ms: Date.now() - t0, via, error: describeNetError(e, !!r.url) };
  } finally {
    await dispatcher.close().catch(() => undefined);
  }
}

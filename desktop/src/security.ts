// 纯函数，不依赖 electron，便于单元测试。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** IPC 只接受来自本应用页面的调用：本机后端页面，或打包在应用里的本地静态页面。 */
export function isTrustedSender(url: string | undefined | null, opts: { port: number | null; staticDir: string }): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'http:') {
    return opts.port !== null && u.hostname === '127.0.0.1' && u.port === String(opts.port) && u.username === '' && u.password === '';
  }
  if (u.protocol === 'file:') {
    const base = pathToFileURL(path.resolve(opts.staticDir) + path.sep).href.toLowerCase();
    return u.href.toLowerCase().startsWith(base);
  }
  return false;
}

/** 只有 http/https 链接交给系统浏览器打开，其它协议（file:、javascript: 等）一律拒绝。 */
export function isExternalHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function normalizePath(p: string, platform: NodeJS.Platform = process.platform): string {
  let n = (platform === 'win32' ? path.win32 : path.posix).resolve(p).replace(/[\\/]+$/, '');
  if (platform === 'win32') n = n.toLowerCase();
  return n;
}

/** 只允许打开后端登记过的目录（项目目录、任务工作目录、日志目录），防止页面被注入后打开任意路径。 */
export function isAllowedOpenPath(target: unknown, allowed: Iterable<string>, platform: NodeJS.Platform = process.platform): target is string {
  if (typeof target !== 'string' || target.trim() === '' || target.includes('\0')) return false;
  const t = normalizePath(target, platform);
  for (const a of allowed) if (a && normalizePath(a, platform) === t) return true;
  return false;
}

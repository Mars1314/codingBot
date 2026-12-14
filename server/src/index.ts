import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildApp } from './api/app.js';
import { acquireDataDirLock } from './lock.js';
import { dataDir, paths } from './paths.js';
import { Services } from './services.js';

const HOST = '127.0.0.1'; // 只监听本机
const PORT = Number(process.env.PORT ?? 3737); // 0 表示随机空闲端口（桌面版使用）

/** 由 Electron 的 utilityProcess 启动时存在，用来和桌面主进程通信。 */
interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
}
const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
const tell = (m: Record<string, unknown>) => parentPort?.postMessage(m);

async function main() {
  await acquireDataDirLock(dataDir());
  const svc = await Services.create();
  // 模型请求按设置走直连或代理（Node 不读系统代理，开着代理软件时不接管就会一直连不上）
  const net = await svc.manageNetwork().catch((e) => {
    console.error('网络代理设置没生效，先按直连：', e instanceof Error ? e.message : String(e));
    return null;
  });
  if (net) console.log(`模型请求：${net.url ? `经代理（${net.source}）` : '直连'}`);
  const app = await buildApp(svc, { logger: true });
  await app.listen({ host: HOST, port: PORT });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : PORT;
  const serverFile = paths.serverFile();
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(
      serverFile,
      JSON.stringify({ pid: process.pid, port, baseUrl: `http://${HOST}:${port}`, startedAt: Date.now() }, null, 2),
      'utf8',
    );
  } catch {
    /* 发现文件写失败不影响服务本身 */
  }
  console.log(`codingBot 已启动：http://${HOST}:${port}  数据目录：${dataDir()}`);
  tell({ type: 'ready', port });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('正在关闭…');
    try {
      const cur = JSON.parse(readFileSync(serverFile, 'utf8')) as { pid?: number };
      if (cur.pid === process.pid) rmSync(serverFile, { force: true });
    } catch {
      /* 忽略 */
    }
    await svc.shutdown().catch(() => undefined);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  parentPort?.on('message', (e) => {
    if ((e.data as { type?: string } | null)?.type === 'shutdown') void shutdown();
  });
}

main().catch((e) => {
  const message = e instanceof Error ? e.message : String(e);
  console.error('启动失败：', message);
  tell({ type: 'fatal', message });
  process.exit(1);
});

import { buildApp } from './api/app.js';
import { dataDir } from './paths.js';
import { Services } from './services.js';

const HOST = '127.0.0.1'; // 只监听本机
const PORT = Number(process.env.PORT ?? 3737);

async function main() {
  const svc = await Services.create();
  const app = await buildApp(svc, { logger: true });
  await app.listen({ host: HOST, port: PORT });
  console.log(`codingBot 已启动：http://${HOST}:${PORT}  数据目录：${dataDir()}`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('正在关闭…');
    await svc.shutdown().catch(() => undefined);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((e) => {
  console.error('启动失败：', e instanceof Error ? e.message : e);
  process.exit(1);
});

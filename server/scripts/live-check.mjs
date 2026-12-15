// 启动自检：真的把服务跑起来，访问接口，并确认只监听 127.0.0.1。
// 用法（在 server 目录）：node scripts/live-check.mjs
// 数据目录用临时目录，不会碰 ~/.codingbot。
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.PORT ?? '3737';
const home = mkdtempSync(path.join(tmpdir(), 'cb-live-'));
const results = [];
const check = (name, pass, detail = '') => {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

function request(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
  cwd: serverDir,
  env: { ...process.env, CODINGBOT_HOME: home, PORT: port },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      up = (await request('/api/settings')).status === 200;
    } catch {
      /* 还没起来 */
    }
  }
  check('服务启动并响应 /api/settings', up, up ? '' : `日志：${log.slice(0, 400)}`);
  if (up) {
    const settings = JSON.parse((await request('/api/settings')).body);
    check('默认设置', settings.maxConcurrentTasks === 3 && settings.maxParallelWorkers === 6 &&
      settings.maxTotalWorkers === 12 && settings.supervisor === null, JSON.stringify(settings).slice(0, 120));
    // 模型下拉只列用户自己配过的供应商；新数据目录里一个都没配时，退回「这台机器上能用的」（环境变量等）。
    // 有几条取决于这台机器，所以只断言：返回的是数组，而且列出来的都能用。
    const models = JSON.parse((await request('/api/models')).body);
    check('/api/models 只列能用的模型', Array.isArray(models) && models.every((m) => m.hasAuth === true), `${models.length} 个模型`);
    const providers = JSON.parse((await request('/api/providers')).body);
    check('/api/providers 列出内置 provider', providers.length > 20, `${providers.length} 个`);
    check('非本机 Host 被拒绝', (await request('/api/settings', { host: 'evil.example.com' })).status === 403);
    check('陌生 Origin 被拒绝', (await request('/api/settings', { origin: 'http://evil.example.com' })).status === 403);
    const addrs = process.platform === 'win32'
      ? execFileSync('netstat', ['-ano'], { encoding: 'utf8' }).split('\n')
        .filter((l) => l.includes('LISTENING') && new RegExp(`[:\\]]${port}\\s`).test(l))
        .map((l) => l.trim().split(/\s+/)[1])
      : execFileSync('lsof', ['-nP', '-a', '-p', String(child.pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' })
        .split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1));
    check('只监听 127.0.0.1', addrs.length > 0 && addrs.every((a) => a === `127.0.0.1:${port}`), `监听地址：${addrs.join(', ')}`);
  }
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 500));
  rmSync(home, { recursive: true, force: true });
}
console.log(results.every(Boolean) ? 'RESULT: 全部 PASS' : 'RESULT: 有失败项');
process.exit(results.every(Boolean) ? 0 : 1);

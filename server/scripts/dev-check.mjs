// 开发模式自检：演示后端(3737) + vite(5173)，验证浏览器会走的这条路：页面、/api 代理、/ws 代理。
// 用法（在 server 目录）：node scripts/dev-check.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(path.join(tmpdir(), 'cb-devcheck-'));
const idsFile = path.join(home, 'ids.json');
const children = [];
const results = [];
const check = (name, pass, detail = '') => {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};
const spawnLogged = (cmd, args, opts) => {
  const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  c.log = '';
  c.stdout.on('data', (d) => (c.log += d));
  c.stderr.on('data', (d) => (c.log += d));
  children.push(c);
  return c;
};
const get = (port, p, headers = {}) =>
  new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, headers, timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.on('timeout', () => req.destroy());
  });
const waitUp = async (port, p, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if ((await get(port, p)).status === 200) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
};

try {
  const demo = spawnLogged(process.execPath, ['--import', 'tsx', 'scripts/demo-server.ts'], {
    cwd: path.join(root, 'server'),
    env: { ...process.env, CODINGBOT_HOME: home, DEMO_IDS_FILE: idsFile },
  });
  const vite = spawnLogged(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { cwd: path.join(root, 'web') });
  const backendUp = await waitUp(3737, '/api/settings', 60000);
  const viteUp = await waitUp(5173, '/', 60000);
  check('演示后端启动', backendUp, backendUp ? '' : demo.log.slice(-700));
  check('vite 启动', viteUp, viteUp ? '' : vite.log.slice(-500));
  if (backendUp && viteUp) {
    for (let i = 0; i < 80 && !existsSync(idsFile); i++) await new Promise((r) => setTimeout(r, 500));
    const ids = existsSync(idsFile) ? JSON.parse(readFileSync(idsFile, 'utf8')) : null;
    check('演示数据准备好', !!ids, ids ? '' : demo.log.slice(-700));

    const page = await get(5173, '/');
    check('页面入口可访问', page.body.includes('<div id="root">'));
    const css = await get(5173, '/src/styles.css');
    check('Tailwind 样式能编译', css.status === 200 && css.body.includes('--color-app'), `status ${css.status}`);

    const tasksRes = await get(5173, '/api/tasks');
    const tasks = tasksRes.status === 200 ? JSON.parse(tasksRes.body) : [];
    check('经 vite 代理访问 /api/tasks', tasks.length === 2, `status ${tasksRes.status}，${tasks.length} 个任务`);
    const done = tasks.find((t) => t.id === ids?.done);
    const running = tasks.find((t) => t.id === ids?.running);
    check('已完成任务的状态和费用', done?.status === 'idle' && Math.abs(done.cost.supervisor - 0.0131) < 1e-9 && Math.abs(done.cost.worker - 0.0015) < 1e-9, JSON.stringify(done && { s: done.status, c: done.cost }));
    check('慢任务保持运行中', running?.status === 'running', running?.status);
    check('主、工模型快照互不相同', done?.models.supervisor.provider !== running?.models.supervisor.provider && done?.models.worker.provider !== running?.models.worker.provider);

    const detail = JSON.parse((await get(5173, `/api/tasks/${ids?.done}`)).body);
    const types = new Set(detail.events.map((e) => e.event.t));
    check('已完成任务的事件齐全', ['user', 'tool_start', 'worker_run', 'check', 'assistant_end', 'cost', 'status'].every((t) => types.has(t)), [...types].join(','));

    const evil = await get(5173, '/api/settings', { origin: 'http://evil.example.com' });
    check('经代理时陌生 Origin 仍被拒绝', evil.status === 403, `status ${evil.status}`);

    // WebSocket 走代理，带浏览器会带的 Origin
    const got = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:5173/ws', { headers: { origin: 'http://127.0.0.1:5173' } });
      const msgs = [];
      const timer = setTimeout(() => { ws.terminate(); resolve({ msgs, err: 'timeout' }); }, 8000);
      ws.on('open', () => ws.send(JSON.stringify({ subscribe: ids.done, since: 0 })));
      ws.on('message', (d) => {
        msgs.push(JSON.parse(d.toString()));
        if (msgs.length >= detail.events.length) { clearTimeout(timer); ws.close(); resolve({ msgs }); }
      });
      ws.on('error', (e) => { clearTimeout(timer); resolve({ msgs, err: String(e.message ?? e) }); });
      ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); resolve({ msgs, err: `HTTP ${res.statusCode}` }); });
    });
    check('经 vite 代理的 WebSocket 能补发全部事件', got.msgs.length === detail.events.length && !got.err, `${got.msgs.length}/${detail.events.length} ${got.err ?? ''}`);
    check('WebSocket 事件的 seq 与接口一致', JSON.stringify(got.msgs.map((m) => m.seq)) === JSON.stringify(detail.events.map((e) => e.seq)));
  }
} finally {
  for (const c of children) c.kill();
  await new Promise((r) => setTimeout(r, 800));
  rmSync(home, { recursive: true, force: true });
}
console.log(results.every(Boolean) ? 'RESULT: 全部 PASS' : 'RESULT: 有失败项');
process.exit(results.every(Boolean) ? 0 : 1);

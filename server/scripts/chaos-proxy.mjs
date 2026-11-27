// S4a 混沌代理：放在中转站前面，按设定注入故障，用来验证断线自愈。
// 只依赖 node 内置模块，不新增依赖。
//
// 用法：
//   node scripts/chaos-proxy.mjs --target https://relay.example.com --port 8899 \
//        [--delay-ms 0] [--down-prob 0] [--fail-prob 0] [--fail-status 502] [--truncate-prob 0]
//   GET http://127.0.0.1:8899/__chaos?down=60   接下来 60 秒内所有请求直接断连（模拟断网）
//   GET http://127.0.0.1:8899/__chaos?down=0    立刻恢复
//   node scripts/chaos-proxy.mjs --self-test    只跑代理自测，不接触任何外部网络
//
// 注意：本脚本不会读取、打印任何密钥；它只是原样转发请求头（包括鉴权头）。
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const out = { port: 0, delayMs: 0, downProb: 0, failProb: 0, failStatus: 502, truncateProb: 0, selfTest: false };
  for (const a of argv) {
    if (a === '--self-test') out.selfTest = true;
    else if (a.startsWith('--target=')) out.target = a.slice('--target='.length);
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length));
    else if (a.startsWith('--delay-ms=')) out.delayMs = Number(a.slice('--delay-ms='.length));
    else if (a.startsWith('--down-prob=')) out.downProb = Number(a.slice('--down-prob='.length));
    else if (a.startsWith('--fail-prob=')) out.failProb = Number(a.slice('--fail-prob='.length));
    else if (a.startsWith('--fail-status=')) out.failStatus = Number(a.slice('--fail-status='.length));
    else if (a.startsWith('--truncate-prob=')) out.truncateProb = Number(a.slice('--truncate-prob='.length));
  }
  return out;
}

/** 起一个代理，返回 { server, port, close }。target 形如 https://host[:port] */
export async function startChaosProxy(opts) {
  const target = new URL(opts.target);
  const isHttps = target.protocol === 'https:';
  const agentLib = isHttps ? https : http;
  let downUntil = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');

    // 控制接口
    if (u.pathname === '/__chaos') {
      const sec = Number(u.searchParams.get('down') ?? '0');
      downUntil = sec > 0 ? Date.now() + sec * 1000 : 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, downUntil }));
      return;
    }

    // 处于“断网”窗口：直接掐掉连接
    if (Date.now() < downUntil) {
      req.socket.destroy();
      return;
    }
    if (opts.downProb > 0 && Math.random() < opts.downProb) {
      req.socket.destroy();
      return;
    }
    if (opts.failProb > 0 && Math.random() < opts.failProb) {
      res.writeHead(opts.failStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `chaos injected ${opts.failStatus}`, type: 'chaos' } }));
      return;
    }

    const forward = () => {
      const headers = { ...req.headers, host: target.host };
      const proxied = agentLib.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          method: req.method,
          path: req.url,
          headers,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          if (opts.truncateProb > 0 && Math.random() < opts.truncateProb) {
            let sent = 0;
            up.on('data', (chunk) => {
              if (sent === 0 && chunk.length > 4) {
                res.write(chunk.subarray(0, Math.floor(chunk.length / 2)));
                sent = 1;
                up.destroy();
                res.destroy();
              }
            });
            up.on('end', () => {
              if (!sent) res.end();
            });
            return;
          }
          up.pipe(res);
        },
      );
      proxied.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'chaos proxy upstream error', type: 'chaos' } }));
      });
      req.pipe(proxied);
    };

    if (opts.delayMs > 0) setTimeout(forward, opts.delayMs);
    else forward();
  });

  await new Promise((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    close: () => new Promise((r) => server.close(() => r())),
    setDown(sec) {
      downUntil = sec > 0 ? Date.now() + sec * 1000 : 0;
    },
  };
}

// ---------------- 自测 ----------------
async function selfTest() {
  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  };

  // 假上游：返回固定 JSON
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: body.slice(0, 40), path: req.url }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const target = `http://127.0.0.1:${upPort}`;

  const get = (port, path = '/x') =>
    new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, data }));
        res.on('aborted', () => resolve({ status: res.statusCode, data, aborted: true }));
        res.on('error', () => resolve({ status: res.statusCode, data, aborted: true }));
      });
      req.on('error', (e) => resolve({ error: e.code || e.message }));
    });

  // 1+2：断网窗口内请求失败，之后恢复
  const p1 = await startChaosProxy({ target, port: 0 });
  p1.setDown(2);
  const during = await get(p1.port);
  check('断网窗口内请求被断开', !!during.error || during.aborted === true, JSON.stringify(during).slice(0, 80));
  await new Promise((r) => setTimeout(r, 2200));
  const after = await get(p1.port);
  check('断网窗口结束后恢复正常', after.status === 200 && JSON.parse(after.data).ok === true);
  await p1.close();

  // 3：固定延迟
  const p2 = await startChaosProxy({ target, port: 0, delayMs: 400 });
  const t0 = Date.now();
  const delayed = await get(p2.port);
  const elapsed = Date.now() - t0;
  check('按设定延迟（≥350ms）', delayed.status === 200 && elapsed >= 350, `${elapsed}ms`);
  await p2.close();

  // 4：随机 5xx
  const p3 = await startChaosProxy({ target, port: 0, failProb: 1, failStatus: 502 });
  const failed = await get(p3.port);
  check('按设定返回 502', failed.status === 502);
  await p3.close();

  // 5：截断
  const big = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('x'.repeat(2000));
  });
  await new Promise((r) => big.listen(0, '127.0.0.1', r));
  const p4 = await startChaosProxy({ target: `http://127.0.0.1:${big.address().port}`, port: 0, truncateProb: 1 });
  const trunc = await get(p4.port);
  check('截断模式下响应不完整', (trunc.data ?? '').length < 2000, `${(trunc.data ?? '').length} 字节`);
  await p4.close();
  await new Promise((r) => big.close(r));

  await new Promise((r) => upstream.close(r));
  const okAll = results.every((r) => r.ok);
  console.log(`\n${okAll ? 'ALL PASS' : 'SOME FAILED'} (${results.filter((r) => r.ok).length}/${results.length})`);
  process.exit(okAll ? 0 : 1);
}

// 只有直接运行本文件时才执行入口逻辑；被 e2e-chaos.mjs 导入时不执行
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    await selfTest();
  } else {
    if (!args.target) {
      console.error('缺少 --target（或 --self-test）');
      process.exit(1);
    }
    const p = await startChaosProxy(args);
    console.log(JSON.stringify({ listening: p.port, target: args.target, delayMs: args.delayMs, downProb: args.downProb, failProb: args.failProb, failStatus: args.failStatus, truncateProb: args.truncateProb }));
  }
}

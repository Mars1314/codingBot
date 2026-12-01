import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.js';
import {
  describeNetError,
  maskProxyUrl,
  noProxyList,
  parseElectronProxy,
  parseWindowsProxyServer,
  publicSettings,
  resolveProxy,
  restoreProxyPassword,
  testConnectivity,
} from '../src/engine/network.js';
import { Services } from '../src/services.js';
import { validateProxy } from '../src/storage/settingsStore.js';
import { useTempHome } from './helpers.js';

const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const close = (s: net.Server) => new Promise<void>((r) => s.close(() => r()));

describe('代理设置解析（纯函数）', () => {
  it('Windows Internet 设置的两种写法', () => {
    expect(parseWindowsProxyServer('127.0.0.1:7897')).toBe('http://127.0.0.1:7897');
    expect(parseWindowsProxyServer('http=10.0.0.1:8080;https=10.0.0.1:8443;socks=10.0.0.1:1080')).toBe('http://10.0.0.1:8443');
    expect(parseWindowsProxyServer('http=10.0.0.1:8080')).toBe('http://10.0.0.1:8080');
    expect(parseWindowsProxyServer('socks=10.0.0.1:1080')).toBeNull();
    expect(parseWindowsProxyServer('')).toBeNull();
  });

  it('Electron 解析出的系统代理', () => {
    expect(parseElectronProxy('PROXY 127.0.0.1:7897; DIRECT')).toBe('http://127.0.0.1:7897');
    expect(parseElectronProxy('HTTPS proxy.corp:443')).toBe('https://proxy.corp:443');
    expect(parseElectronProxy('SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:7897')).toBe('http://127.0.0.1:7897');
    expect(parseElectronProxy('DIRECT')).toBeNull();
    expect(parseElectronProxy('')).toBeNull();
  });

  it('优先级：自定义 > 环境变量 > 桌面版系统代理 > Windows 设置；直连模式什么都不用', async () => {
    const win = async () => 'http://127.0.0.1:7897';
    expect(await resolveProxy({ mode: 'none', url: null }, { HTTPS_PROXY: 'http://e:1' }, win, 'win32')).toEqual({ source: 'none', url: null });
    expect(await resolveProxy({ mode: 'custom', url: 'http://c:2' }, { HTTPS_PROXY: 'http://e:1' }, win, 'win32')).toEqual({ source: 'custom', url: 'http://c:2' });
    expect(await resolveProxy({ mode: 'system', url: null }, { HTTPS_PROXY: 'http://e:1' }, win, 'win32')).toEqual({ source: 'env', url: 'http://e:1' });
    expect(await resolveProxy(undefined, { CODINGBOT_SYSTEM_PROXY: 'PROXY 1.2.3.4:5' }, win, 'win32')).toEqual({ source: 'electron', url: 'http://1.2.3.4:5' });
    // 桌面版说系统是直连，就不再去读注册表
    expect(await resolveProxy(undefined, { CODINGBOT_SYSTEM_PROXY: 'DIRECT' }, win, 'win32')).toEqual({ source: 'none', url: null });
    expect(await resolveProxy(undefined, {}, win, 'win32')).toEqual({ source: 'windows', url: 'http://127.0.0.1:7897' });
    expect(await resolveProxy(undefined, {}, win, 'linux')).toEqual({ source: 'none', url: null });
  });

  it('本机地址永远直连，用户自己的 NO_PROXY 保留', () => {
    const list = noProxyList({ NO_PROXY: 'corp.local, 10.*' }).split(',');
    for (const h of ['localhost', '127.0.0.1', '::1', 'corp.local', '10.*']) expect(list).toContain(h);
  });

  it('设置校验：只认 http / https，自定义必须填地址', () => {
    expect(validateProxy(undefined)).toEqual({ mode: 'system', url: null });
    expect(validateProxy({ mode: 'none', url: 'http://x:1' })).toEqual({ mode: 'none', url: null });
    expect(validateProxy({ mode: 'custom', url: ' http://u:p@127.0.0.1:7890 ' })).toEqual({ mode: 'custom', url: 'http://u:p@127.0.0.1:7890' });
    expect(() => validateProxy({ mode: 'custom', url: '' })).toThrow(/代理地址/);
    expect(() => validateProxy({ mode: 'custom', url: 'socks5://127.0.0.1:1080' })).toThrow(/socks/);
    expect(() => validateProxy({ mode: 'custom', url: '127.0.0.1:7890' })).toThrow();
    expect(() => validateProxy({ mode: 'auto' })).toThrow(/代理模式/);
  });

  it('密码打码，原样存回时还原；改了主机就不还原', () => {
    expect(maskProxyUrl('http://alice:s3cret@10.0.0.1:8080')).toBe('http://alice:***@10.0.0.1:8080');
    expect(maskProxyUrl('http://10.0.0.1:8080')).toBe('http://10.0.0.1:8080');
    const current = { proxy: { mode: 'custom' as const, url: 'http://alice:s3cret@10.0.0.1:8080' } };
    const shown = publicSettings(current);
    expect(JSON.stringify(shown)).not.toContain('s3cret');
    expect((restoreProxyPassword(shown, current) as typeof current).proxy.url).toBe('http://alice:s3cret@10.0.0.1:8080');
    const moved = { proxy: { mode: 'custom', url: 'http://alice:***@10.0.0.2:8080' } };
    expect((restoreProxyPassword(moved, current) as typeof moved).proxy.url).toBe('http://alice:***@10.0.0.2:8080');
  });

  it('网络错误翻成人话：经代理时连接被拒说的是代理软件', () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(describeNetError(refused, true)).toContain('代理软件没开');
    expect(describeNetError(refused, false)).not.toContain('代理软件');
    const timeout = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    expect(describeNetError(timeout, false)).toContain('跟随系统');
    const dns = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    expect(describeNetError(dns, false)).toContain('域名解析失败');
  });
});

describe('经过真实的本地代理发请求', () => {
  let target: http.Server;
  let targetPort = 0;
  let proxy: net.Server;
  let proxyPort = 0;
  const connects: string[] = [];

  beforeAll(async () => {
    target = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    targetPort = await listen(target);
    // 只支持 CONNECT 的最小代理：把任何目标都接到本地 target 上（目标域名根本解析不了，能通就证明走了代理）
    const p = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    p.on('connect', (req, socket: net.Socket, head) => {
      connects.push(req.url ?? '');
      const up = net.connect(targetPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on('error', () => socket.destroy());
      socket.on('error', () => up.destroy());
    });
    proxy = p;
    proxyPort = await listen(proxy);
  });
  afterAll(async () => {
    await close(target);
    await close(proxy);
  });
  beforeEach(() => {
    connects.length = 0;
  });

  it('设了代理：请求经过它（目标域名只有代理能「解析」）', async () => {
    const r = await testConnectivity(`http://cb-target.invalid:${targetPort}/`, { source: 'custom', url: `http://127.0.0.1:${proxyPort}` });
    expect(r).toMatchObject({ ok: true, status: 204, error: null, via: `http://127.0.0.1:${proxyPort}` });
    expect(connects).toEqual([`cb-target.invalid:${targetPort}`]);
  });

  it('本机地址不走代理', async () => {
    const r = await testConnectivity(`http://127.0.0.1:${targetPort}/`, { source: 'custom', url: `http://127.0.0.1:${proxyPort}` });
    expect(r.ok).toBe(true);
    expect(connects).toEqual([]);
  });

  it('直连时同一个地址不通；代理端口没开时报「代理软件没开」', async () => {
    // 具体报什么错取决于这台机器的 DNS（开着代理软件的 fake-ip 模式会解析成假地址再被断开），只断言不通
    const direct = await testConnectivity(`http://cb-target.invalid:${targetPort}/`, { source: 'none', url: null }, 5_000);
    expect(direct.ok).toBe(false);
    expect(direct.via).toBe('直连');
    expect(direct.error).toBeTruthy();

    const dead = net.createServer();
    const deadPort = await listen(dead);
    await close(dead);
    const viaDead = await testConnectivity(`http://cb-target.invalid:${targetPort}/`, { source: 'custom', url: `http://127.0.0.1:${deadPort}` });
    expect(viaDead.ok).toBe(false);
    expect(viaDead.error).toContain('代理软件没开');
  });
});

describe('网络相关接口', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  beforeEach(async () => {
    home = useTempHome();
    svc = await Services.create();
    app = await buildApp(svc, { webDir: null });
  });
  afterEach(async () => {
    await app.close();
    await svc.shutdown();
    home.cleanup();
  });

  it('设置接口不返回代理密码；界面原样存回时密码不丢', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { ...svc.settings, proxy: { mode: 'custom', url: 'http://alice:s3cret@10.0.0.1:8080' } },
    });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain('s3cret');
    const got = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(got.body).not.toContain('s3cret');
    expect(got.json().proxy.url).toBe('http://alice:***@10.0.0.1:8080');
    // 界面把拿到的（打过码的）设置原样存回
    await app.inject({ method: 'PUT', url: '/api/settings', payload: got.json() });
    expect(svc.settings.proxy?.url).toBe('http://alice:s3cret@10.0.0.1:8080');
  });

  it('测试连接：参数校验；测试里不接管全局网络', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/network/test', payload: { url: 'ftp://x' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/network/test', payload: { url: 'not a url' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/network/test', payload: {} })).statusCode).toBe(400); // 没选主模型
    expect((await app.inject({ method: 'POST', url: '/api/network/test', payload: { proxy: { mode: 'custom', url: 'socks5://x:1' }, url: 'http://127.0.0.1:1' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/network' })).json()).toMatchObject({ managed: false });
  });
});

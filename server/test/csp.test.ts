import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';

/**
 * 页面 CSP 必须放行 blob:，否则粘贴/选择的图片缩略图全是破图。
 *
 * 用户反馈过「复制过来的图片展示不出来」：缩略图是 URL.createObjectURL 生成的 blob: 地址，
 * 而 CSP 的 img-src 只允许 'self' data:，浏览器直接拦掉。
 */

describe('页面安全头', () => {
  let svc: Services;
  let app: FastifyInstance;
  let home: string;

  beforeEach(async () => {
    home = mkdtempSync(path.join(os.tmpdir(), 'cb-csp-'));
    process.env.CODINGBOT_HOME = home;
    svc = await Services.create();
    app = await buildApp(svc);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
    delete process.env.CODINGBOT_HOME;
  });

  it('img-src 放行 blob:（本地图片预览要用），同时保留 self 和 data:', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    const csp = String(res.headers['content-security-policy'] ?? '');
    expect(csp).toContain('img-src');
    const imgSrc = csp.split(';').find((p) => p.trim().startsWith('img-src')) ?? '';
    expect(imgSrc).toContain("'self'");
    expect(imgSrc).toContain('data:');
    expect(imgSrc, 'blob: 不放行的话，粘贴的图片缩略图会全部变成破图').toContain('blob:');
  });

  it('脚本仍然只允许同源（没有为了修图片把整体安全放开）', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    const csp = String(res.headers['content-security-policy'] ?? '');
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-eval'");
  });
});

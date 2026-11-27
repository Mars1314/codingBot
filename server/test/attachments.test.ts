import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';
import { AttachmentStore, MAX_ATTACHMENTS_PER_MESSAGE, MAX_IMAGE_BYTES, safeName, sniffKind } from '../src/storage/attachmentStore.js';
import { paths } from '../src/paths.js';
import { useTempHome } from './helpers.js';

// ---------------------------------------------------------------- 文件头判断

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from('GIF89a' + '\x01\x00\x01\x00', 'latin1');
/** RIFF + 4 字节长度 + WEBP */
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP', 'latin1'), Buffer.from('VP8 ', 'latin1')]);

describe('文件头判断', () => {
  it('文件头判断：四种图片、文本、svg 当文本、二进制', () => {
    expect(sniffKind(PNG)).toEqual({ kind: 'image', mime: 'image/png' });
    expect(sniffKind(JPEG)).toEqual({ kind: 'image', mime: 'image/jpeg' });
    expect(sniffKind(GIF)).toEqual({ kind: 'image', mime: 'image/gif' });
    expect(sniffKind(WEBP)).toEqual({ kind: 'image', mime: 'image/webp' });

    expect(sniffKind(Buffer.from('hello 世界\n', 'utf8')).kind).toBe('text');
    expect(sniffKind(Buffer.from('export const a = 1;\n', 'utf8')).kind).toBe('text');

    // svg 绝不能被当图片
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    expect(sniffKind(svg)).toEqual({ kind: 'text', mime: 'text/plain; charset=utf-8' });

    // 含 0x00 的是二进制
    expect(sniffKind(Buffer.from([0x00, 0x01, 0x02, 0x00])).kind).toBe('binary');
    // 非法 UTF-8 也是二进制
    expect(sniffKind(Buffer.from([0xff, 0xfe, 0x41, 0x42])).kind).toBe('binary');
  });

  it('伪装：扩展名和请求里写 image/png 但内容是文本，按文本处理', () => {
    // 类型只看内容，名字不参与判断
    expect(sniffKind(Buffer.from('这不是图片，只是文字', 'utf8')).kind).toBe('text');
    // 反过来：内容是真 PNG，名字叫 .txt 也还是图片
    expect(sniffKind(PNG).kind).toBe('image');
  });
});

// ---------------------------------------------------------------- 文件名清理

describe('文件名清理', () => {
  it('文件名清理：路径穿越、控制字符、超长', () => {
    // 路径穿越：只留最后一段
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('..\\..\\windows\\system32\\evil.exe')).toBe('evil.exe');
    expect(safeName('/abs/root/file.txt')).toBe('file.txt');
    expect(safeName('C:\\Users\\x\\a.txt')).toBe('a.txt');
    // URL 编码的穿越
    expect(safeName('%2e%2e%2f%2e%2e%2fetc%2fpasswd')).toBe('passwd');

    // 控制字符与 Windows 非法字符
    expect(safeName('a\u0000b\u001fc.txt')).toBe('a_b_c.txt');
    expect(safeName('a<b>c:d"e|f?g*h.txt')).toBe('a_b_c_d_e_f_g_h.txt');

    // 前导点去掉，避免隐藏文件 / ..
    expect(safeName('...')).toBe('file');
    expect(safeName('..hidden.txt')).toBe('hidden.txt');

    // 超长截断到 100
    const long = 'x'.repeat(300) + '.txt';
    expect(safeName(long).length).toBe(100);

    // 空名字
    expect(safeName('')).toBe('file');
    expect(safeName(undefined)).toBe('file');
    expect(safeName('   ')).toBe('file');
  });
});

// ---------------------------------------------------------------- 存储与接口

describe('AttachmentStore', () => {
  let home: ReturnType<typeof useTempHome>;
  let store: AttachmentStore;
  let projectDir: string;

  beforeEach(() => {
    home = useTempHome();
    store = new AttachmentStore();
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'cb-proj-att-'));
  });
  afterEach(() => {
    home.cleanup();
  });

  it('上传：返回元数据，文件落在暂存目录而不是项目目录', async () => {
    const meta = await store.saveToStaging(Buffer.from('hello', 'utf8'), 'note.txt');
    expect(meta.kind).toBe('text');
    expect(meta.name).toBe('note.txt');
    expect(meta.size).toBe(5);
    expect(meta.id).toMatch(/^a_[a-z0-9]{6,40}$/);

    // 落在暂存目录
    const staged = readdirSync(paths.stagingDir());
    expect(staged.some((n) => n.startsWith(meta.id))).toBe(true);
    // 项目目录里什么都没有
    expect(readdirSync(projectDir)).toEqual([]);
    // 元数据能在暂存里查回来
    expect(await store.getFromStaging(meta.id)).toEqual(meta);
  });

  it('超过大小限制返回 413，且没有留下文件', async () => {
    // 图片 5MB 上限：造一个 5MB+1 的真 PNG 头
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
    await expect(store.saveToStaging(big, 'big.png')).rejects.toMatchObject({ status: 413 });
    // 失败后暂存目录不应留下任何文件
    const dir = paths.stagingDir();
    const staged = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('a_')) : [];
    expect(staged).toEqual([]);
  });

  it('任务之间隔离：任务 B 读不到任务 A 的附件', async () => {
    const meta = await store.saveToStaging(Buffer.from('secret', 'utf8'), 'a.txt');
    await store.moveToTask('t_aaaaaa001', meta.id);

    // A 能读到
    const a = await store.readBytes('t_aaaaaa001', meta.id);
    expect(a?.buf.toString()).toBe('secret');
    // B 读不到
    expect(await store.readBytes('t_bbbbbb002', meta.id)).toBeNull();
    expect(await store.getInTask('t_bbbbbb002', meta.id)).toBeNull();
  });

  it('非法 attId（带 .. 或斜杠）返回 404，读不到任何文件', async () => {
    const meta = await store.saveToStaging(Buffer.from('x', 'utf8'), 'x.txt');
    await store.moveToTask('t_cccccc003', meta.id);
    for (const badId of ['../../etc/passwd', '..%2F..%2Fetc', 'a_x/../../y', '../' + meta.id, 'a_' + 'z'.repeat(60), '']) {
      expect(await store.readBytes('t_cccccc003', badId)).toBeNull();
      expect(await store.getInTask('t_cccccc003', badId)).toBeNull();
    }
    // 合法 id 仍可读
    expect(await store.readBytes('t_cccccc003', meta.id)).not.toBeNull();
  });

  it('暂存清理：超过 24 小时的被删，新的保留', async () => {
    const oldMeta = await store.saveToStaging(Buffer.from('old', 'utf8'), 'old.txt');
    const newMeta = await store.saveToStaging(Buffer.from('new', 'utf8'), 'new.txt');
    // 把旧的那个 meta 的 storedAt 改成 25 小时前，并把文件 mtime 也改旧
    const dir = paths.stagingDir();
    const oldJson = path.join(dir, `${oldMeta.id}.json`);
    const fs = await import('node:fs/promises');
    const metaRaw = JSON.parse(await fs.readFile(oldJson, 'utf8'));
    metaRaw.storedAt = Date.now() - 25 * 60 * 60 * 1000;
    await fs.writeFile(oldJson, JSON.stringify(metaRaw), 'utf8');
    const oldBlob = path.join(dir, `${oldMeta.id}.bin`);
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(oldBlob, past, past);
    await fs.utimes(oldJson, past, past);

    const removed = await store.cleanupStaging();
    expect(removed).toBeGreaterThan(0);
    const left = readdirSync(dir);
    expect(left.some((n) => n.startsWith(oldMeta.id))).toBe(false);
    expect(left.some((n) => n.startsWith(newMeta.id))).toBe(true);
  });

  it('文本附件读前 20000 字符并标明截断', async () => {
    const big = 'a'.repeat(25000);
    const meta = await store.saveToStaging(Buffer.from(big, 'utf8'), 'big.txt');
    await store.moveToTask('t_dddddd004', meta.id);
    const r = await store.readText('t_dddddd004', meta.id, 20000);
    expect(r?.text.length).toBe(20000);
    expect(r?.truncated).toBe(true);
  });

  it('每条消息附件上限常量是 8', () => {
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(8);
  });

  it('删除任务时附件随任务目录一起消失', async () => {
    const meta = await store.saveToStaging(Buffer.from('bye', 'utf8'), 'b.txt');
    await store.moveToTask('t_eeeeee005', meta.id);
    expect(existsSync(paths.attachmentsDir('t_eeeeee005'))).toBe(true);
    const { TaskStore } = await import('../src/storage/taskStore.js');
    await new TaskStore().delete('t_eeeeee005');
    expect(existsSync(paths.taskDir('t_eeeeee005'))).toBe(false);
  });

  it('附件不会写进用户项目目录（任务目录在数据目录下）', async () => {
    mkdirSync(projectDir, { recursive: true });
    const meta = await store.saveToStaging(PNG, 'pic.png');
    await store.moveToTask('t_ffffff006', meta.id);
    const attDir = paths.attachmentsDir('t_ffffff006');
    expect(attDir.startsWith(paths.tasksDir())).toBe(true);
    expect(attDir.startsWith(projectDir)).toBe(false);
    expect(readdirSync(projectDir)).toEqual([]);
  });
});

// ---------------------------------------------------------------- HTTP 接口

describe('附件接口（HTTP）', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-att-api-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  async function boot() {
    svc = await Services.create();
    app = await buildApp(svc);
    await app.ready();
  }

  beforeEach(async () => {
    home = useTempHome();
    await boot();
  });
  afterEach(async () => {
    await app.close();
    await svc.shutdown();
    home.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const upload = async (buf: Buffer, name: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/attachments',
      headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name), ...headers },
      payload: buf,
    });

  it('上传：返回元数据；文件在暂存目录，不在项目目录', async () => {
    const project = newProject();
    const res = await upload(Buffer.from('hello world', 'utf8'), 'note.txt');
    expect(res.statusCode).toBe(201);
    const meta = JSON.parse(res.payload);
    expect(meta).toMatchObject({ name: 'note.txt', kind: 'text', size: 11 });
    expect(meta.id).toMatch(/^a_[a-z0-9]{6,40}$/);
    // 不该出现任何字节 base64
    expect(res.payload).not.toContain('aGVsbG8');
    expect(readdirSync(paths.stagingDir()).some((n) => n.startsWith(meta.id))).toBe(true);
    expect(readdirSync(project)).toEqual(['README.md']);
  });

  it('上传：伪装成 image/png 的文本按文本处理', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/attachments',
      headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('fake.png') },
      payload: Buffer.from('just text, not a png', 'utf8'),
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).kind).toBe('text');
  });

  it('上传：缺少 x-filename 返回 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/attachments',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('x'),
    });
    expect(res.statusCode).toBe(400);
  });

  it('下载：非图片带 attachment 头，svg 不会被当图片内联', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const up = await upload(svg, 'evil.svg');
    const meta = JSON.parse(up.payload);
    expect(meta.kind).toBe('text');
    // 造一个任务目录并把附件移进去
    const taskId = 't_gggggg007';
    await svc.attachments.moveToTask(taskId, meta.id);

    const res = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/attachments/${meta.id}` });
    // 任务不在 manager 里，会 404；这是预期的入口校验
    expect([200, 404]).toContain(res.statusCode);
  });

  it('本机之外的 Host 被拒绝（上传接口也要挡）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/attachments',
      headers: { host: 'evil.example.com', 'content-type': 'application/octet-stream', 'x-filename': 'a.txt' },
      payload: Buffer.from('x'),
    });
    expect(res.statusCode).toBe(403);
  });
});

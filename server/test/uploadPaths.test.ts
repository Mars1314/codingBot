import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveUploadPaths } from '../src/engine/uploadPaths.js';
import type { UploadScope } from '../src/engine/uploadPaths.js';

/**
 * 浏览器 upload 能把哪些文件交给网页：网页拿到文件就能传走，所以按任务的工作目录和权限模式核对。
 * 工作目录、项目目录、这个任务的附件随时能传；别处只有完全访问模式能传；数据目录里的密钥、网络共享路径一律不传。
 */

const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'maban-upload-scope-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const work = path.join(base, 'project');
const outside = path.join(base, 'elsewhere');
const data = path.join(base, 'data');
const attach = path.join(data, 'tasks', 't_upload01', 'attachments');
const stage = path.join(data, 'tasks', 't_upload01', 'browser-uploads');
for (const d of [path.join(work, 'fixtures'), outside, attach]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(work, 'fixtures', 'cover.png'), 'png');
writeFileSync(path.join(outside, 'secret.txt'), 'secret');
writeFileSync(path.join(data, 'secrets.json'), '{}');
writeFileSync(path.join(attach, 'a_abc12345.bin'), 'resume');
writeFileSync(path.join(attach, 'a_abc12345.json'), JSON.stringify({ id: 'a_abc12345', name: '简历.pdf', mime: 'application/pdf', size: 6, kind: 'binary' }));
writeFileSync(path.join(attach, 'a_img12345.png'), 'img');
writeFileSync(path.join(attach, 'a_img12345.json'), JSON.stringify({ id: 'a_img12345', name: 'pasted image', mime: 'image/png', size: 3, kind: 'image' }));

const scope = (over: Partial<UploadScope> = {}): UploadScope => ({
  cwd: work,
  roots: [work, work, attach],
  dataDir: data,
  dataAllow: [work, attach],
  attachments: { dir: attach, stageDir: stage },
  allowOutside: false,
  ...over,
});

describe('resolveUploadPaths', () => {
  it('工作目录里的文件：相对路径按工作目录算，交出去的是绝对路径；单个字符串也认', () => {
    expect(resolveUploadPaths(['fixtures/cover.png'], scope())).toEqual([path.join(work, 'fixtures', 'cover.png')]);
    expect(resolveUploadPaths(path.join(work, 'fixtures'), scope())).toEqual([path.join(work, 'fixtures')]);
  });

  it('附件按用户上传时的文件名交给网页（存储里叫编号），没有扩展名的图片补上扩展名', () => {
    const [pdf, img] = resolveUploadPaths([path.join(attach, 'a_abc12345.bin'), path.join(attach, 'a_img12345.png')], scope());
    expect(pdf).toBe(path.join(stage, 'a_abc12345', '简历.pdf'));
    expect(readFileSync(pdf, 'utf8')).toBe('resume');
    expect(img).toBe(path.join(stage, 'a_img12345', 'pasted image.png'));
    // 再传一次用同一份副本
    expect(resolveUploadPaths([path.join(attach, 'a_abc12345.bin')], scope())).toEqual([pdf]);
  });

  it('别处的文件：平时不让传，告诉模型请用户在对话里附上；完全访问模式下能传', () => {
    const file = path.join(outside, 'secret.txt');
    expect(() => resolveUploadPaths([file], scope())).toThrow(/请用户把文件在对话里附上/);
    expect(() => resolveUploadPaths(['../elsewhere/secret.txt'], scope())).toThrow(/只能上传工作目录、项目目录里的文件/);
    expect(resolveUploadPaths([file], scope({ allowOutside: true }))).toEqual([file]);
  });

  it('应用数据目录里的密钥、设置：完全访问模式也不让传', () => {
    expect(() => resolveUploadPaths([path.join(data, 'secrets.json')], scope({ allowOutside: true }))).toThrow(/应用数据目录/);
    // 项目目录把数据目录包在里面（比如项目选成了用户目录）也一样
    expect(() => resolveUploadPaths([path.join(data, 'secrets.json')], scope({ roots: [base, attach] }))).toThrow(/应用数据目录/);
  });

  it('工作目录里的链接指到外面：按真实位置算，平时不让传', () => {
    const link = path.join(work, 'linked');
    symlinkSync(outside, link, 'junction');
    expect(() => resolveUploadPaths([path.join(link, 'secret.txt')], scope())).toThrow(/只能上传工作目录/);
    expect(resolveUploadPaths([path.join(link, 'secret.txt')], scope({ allowOutside: true }))).toEqual([path.join(outside, 'secret.txt')]);
  });

  it.runIf(process.platform === 'win32')('网络共享路径：不去碰它（Windows 会自动发登录凭据），完全访问模式也不让传', () => {
    expect(() => resolveUploadPaths(['\\\\203.0.113.9\\share\\a.png'], scope({ allowOutside: true }))).toThrow(/网络共享/);
    expect(() => resolveUploadPaths(['//203.0.113.9/share/a.png'], scope({ allowOutside: true }))).toThrow(/网络共享/);
  });

  it('参数不对、文件不在：报出来让模型改', () => {
    expect(() => resolveUploadPaths(undefined, scope())).toThrow(/upload 要传 paths/);
    expect(() => resolveUploadPaths([], scope())).toThrow(/upload 要传 paths/);
    expect(() => resolveUploadPaths([3], scope())).toThrow(/每一项都要是/);
    expect(() => resolveUploadPaths(Array(21).fill('fixtures/cover.png'), scope())).toThrow(/最多选 20 个/);
    expect(() => resolveUploadPaths(['fixtures/nope.png'], scope())).toThrow(/找不到要上传的文件/);
  });
});

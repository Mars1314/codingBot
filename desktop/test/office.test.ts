// 看文档（desktop/src/office.ts）：导出程序和 pdf.js 都用假的，核对页码、排队、超时收场、各种出错；
// 最后一条在装了 Office 或 WPS 的 Windows 上真的导出一份 PPT（CI 上跳过）。
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

import { MAX_RENDER_PAGES, OfficeDocs, parsePages } from '../src/office';
import type { PdfLike } from '../src/office';

const dir = mkdtempSync(path.join(os.tmpdir(), 'maban-office-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const file = (name: string) => {
  const p = path.join(dir, name);
  writeFileSync(p, 'x');
  return p;
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD/ALX0ZQAAAABJRU5ErkJggg==', 'base64');

/** 假的导出程序：按参数写出文件，再按 lines 回话；hang 就一直不退出 */
function fakeExporter(behave: (args: string[]) => { lines: Array<Record<string, unknown>>; hang?: boolean }) {
  const calls: string[][] = [];
  const impl = ((_exe: string, args: string[]) => {
    calls.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => void };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => setImmediate(() => child.emit('close', null));
    const b = behave(args);
    setImmediate(() => {
      for (const l of b.lines) child.stdout.write(`${JSON.stringify(l)}\n`);
      if (!b.hang) {
        child.stdout.end();
        setImmediate(() => child.emit('close', 0));
      }
    });
    return child;
  }) as never;
  return { impl, calls };
}

function fakePdf(): PdfLike & { calls: Array<{ file: string; pages: number[]; width: number; trim?: boolean }> } {
  const calls: Array<{ file: string; pages: number[]; width: number; trim?: boolean }> = [];
  return {
    calls,
    async render(f, pages, width, trim) {
      calls.push({ file: f, pages, width, trim });
      return { total: 3, pages: pages.filter((n) => n <= 3).map((n) => ({ n, width, height: Math.round(width * 1.414), png: PNG.toString('base64') })) };
    },
    async text(_f, pages) {
      return { total: 3, pages: pages.filter((n) => n <= 3).map((n) => ({ n, text: `第 ${n} 页的字` })) };
    },
    dispose: vi.fn(),
  };
}

const exe = file('maban-uia.exe');

describe('看文档：页码', () => {
  it('"1-3,5" 这样的写法；不写就是前几页；超过上限截断；写错了说清楚', () => {
    expect(parsePages('1-3,5', 6)).toEqual([1, 2, 3, 5]);
    expect(parsePages(' 3 ', 6)).toEqual([3]);
    expect(parsePages('5-3', 6)).toEqual([3, 4, 5]);
    expect(parsePages(undefined, MAX_RENDER_PAGES)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parsePages('1-100', 6)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(() => parsePages('第一页', 6)).toThrow('页码写法不对');
  });
});

describe('看文档：渲染', () => {
  it('演示：导出程序把要的页导出成 PNG，返回图片和一句话说明', async () => {
    const e = fakeExporter((args) => {
      const out = args[3];
      const files = [1, 2].map((n) => {
        const f = path.join(out, `slide-${n}.png`);
        writeFileSync(f, PNG);
        return { page: n, file: f, width: 1280, height: 720 };
      });
      return { lines: [{ stage: 'started', pids: [11], app: 'WPS' }, { ok: true, app: 'WPS', kind: 'slides', format: 'png', total: 2, files }] };
    });
    const docs = new OfficeDocs(exe, fakePdf(), { platform: 'win32', spawnImpl: e.impl });
    const r = await docs.handle({ action: 'render', path: file('汇报.pptx'), pages: '1-2' });
    expect(r.status).toBe(200);
    expect(e.calls[0].slice(0, 2)).toEqual(['--office', 'slides']);
    expect(e.calls[0].slice(4)).toEqual(['1280', '1', '2']);
    expect(r.body).toMatchObject({ ok: true, app: 'WPS', total: 2 });
    expect((r.body.pages as Array<{ n: number; png: string }>).map((p) => p.n)).toEqual([1, 2]);
    expect(String(r.body.message)).toContain('用 WPS 把「汇报.pptx」画成了图片：第 1、2 页（共 2 页）');
  });

  it('文字文档先导出 PDF 再画；表格画大一点再裁掉白边；PDF 直接画（哪个系统都行）', async () => {
    const pdf = fakePdf();
    const e = fakeExporter((args) => {
      const out = path.join(args[3], 'document.pdf');
      mkdirSync(args[3], { recursive: true });
      writeFileSync(out, '%PDF');
      return { lines: [{ stage: 'started', pids: [], app: 'Microsoft Office' }, { ok: true, app: 'Microsoft Office', kind: args[1], format: 'pdf', pdf: out }] };
    });
    const docs = new OfficeDocs(exe, pdf, { platform: 'win32', spawnImpl: e.impl });
    const doc = await docs.handle({ action: 'render', path: file('总结.docx'), pages: '2-5' });
    expect(doc.body).toMatchObject({ ok: true, app: 'Microsoft Office', total: 3 });
    expect((doc.body.pages as Array<{ n: number }>).map((p) => p.n)).toEqual([2, 3]);
    expect(pdf.calls[0]).toMatchObject({ pages: [2, 3, 4, 5], width: 1000 });
    await docs.handle({ action: 'render', path: file('销售.xlsx') });
    expect(pdf.calls[1]).toMatchObject({ width: 1600, trim: true });
    const mac = new OfficeDocs(exe, pdf, { platform: 'darwin', spawnImpl: e.impl });
    expect((await mac.handle({ action: 'render', path: file('合同.pdf') })).body).toMatchObject({ ok: true, app: 'pdf.js' });
    expect((await mac.handle({ action: 'render', path: file('总结2.docx') })).status).toBe(503);
  });

  it('取文字：PDF 直接取，老格式先导出 PDF；演示文稿交给服务端的 inspect', async () => {
    const e = fakeExporter((args) => {
      const out = path.join(args[3], 'document.pdf');
      writeFileSync(out, '%PDF');
      return { lines: [{ ok: true, app: 'WPS', kind: 'doc', format: 'pdf', pdf: out }] };
    });
    const docs = new OfficeDocs(exe, fakePdf(), { platform: 'win32', spawnImpl: e.impl });
    const pdf = await docs.handle({ action: 'text', path: file('合同.pdf'), pages: '1' });
    expect(pdf.body).toMatchObject({ ok: true, total: 3, pages: [{ n: 1, text: '第 1 页的字' }] });
    const old = await docs.handle({ action: 'text', path: file('老文档.doc') });
    expect(old.body).toMatchObject({ ok: true, app: 'WPS' });
    expect(e.calls).toHaveLength(1);
    expect((await docs.handle({ action: 'text', path: file('汇报2.pptx') })).status).toBe(400);
  });

  it('Office / WPS 正开着用户的文档、没装：说清楚；卡住了就结束导出程序和它开出来的进程', async () => {
    const busy = fakeExporter(() => ({ lines: [{ stage: 'started', pids: [], app: 'Microsoft Office' }, { ok: false, code: 'busy', error: 'Office / WPS 正开着你的文档，为了不打扰你，这次先不渲染' }] }));
    const r1 = await new OfficeDocs(exe, fakePdf(), { platform: 'win32', spawnImpl: busy.impl }).handle({ action: 'render', path: file('a.docx') });
    expect(r1.status).toBe(409);
    expect(String(r1.body.error)).toContain('正开着你的文档');

    const killed: number[] = [];
    const hang = fakeExporter(() => ({ lines: [{ stage: 'started', pids: [101, 102], app: 'WPS' }], hang: true }));
    const docs = new OfficeDocs(exe, fakePdf(), { platform: 'win32', spawnImpl: hang.impl, exportTimeoutMs: 200, killPid: (pid) => killed.push(pid) });
    const r2 = await docs.handle({ action: 'render', path: file('b.xlsx') });
    expect(r2.status).toBe(504);
    expect(String(r2.body.error)).toContain('已经结束了它');
    expect(killed).toEqual([101, 102]);
  });

  it('不认识的文件、相对路径、不存在的文件、没有帮手程序', async () => {
    const docs = new OfficeDocs(exe, fakePdf(), { platform: 'win32' });
    expect((await docs.handle({ action: 'render', path: file('a.js') })).status).toBe(400);
    expect((await docs.handle({ action: 'render', path: 'a.pptx' })).status).toBe(400);
    expect((await docs.handle({ action: 'render', path: path.join(dir, '没有.pptx') })).body).toMatchObject({ code: 'no_file' });
    const noHelper = new OfficeDocs(path.join(dir, 'missing.exe'), fakePdf(), { platform: 'win32' });
    expect((await noHelper.handle({ action: 'render', path: file('c.pptx') })).status).toBe(503);
  });
});

// ---------------------------------------------------------------- 真的导出（装了 Office 或 WPS 的 Windows）

const here = path.dirname(fileURLToPath(import.meta.url));
const realExe = path.resolve(here, '..', 'dist', 'native', 'maban-uia.exe');
const hasPresentationApp = (() => {
  if (process.platform !== 'win32' || process.env.CI || !existsSync(realExe)) return false;
  try {
    execFileSync('reg', ['query', 'HKCR\\PowerPoint.Application\\CLSID'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasPresentationApp)('看文档：真的用本机的 PowerPoint / WPS 导出', () => {
  it('pptxgenjs 做的两页 PPT 导出成 1280×720 的 PNG', async () => {
    const pptxgen = (await import('pptxgenjs')).default as unknown as new () => { layout: string; addSlide(): { addText(t: string, o: object): void }; writeFile(o: { fileName: string }): Promise<string> };
    const pptx = new pptxgen();
    pptx.layout = 'LAYOUT_WIDE';
    pptx.addSlide().addText('第一页', { x: 1, y: 1, w: 8, h: 1, fontSize: 32 });
    pptx.addSlide().addText('第二页', { x: 1, y: 1, w: 8, h: 1, fontSize: 32 });
    const deck = path.join(dir, '真导出.pptx');
    await pptx.writeFile({ fileName: deck });
    const docs = new OfficeDocs(realExe, fakePdf());
    const r = await docs.handle({ action: 'render', path: deck });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    expect(r.body.total).toBe(2);
    const pages = r.body.pages as Array<{ n: number; width: number; height: number; png: string }>;
    expect(pages.map((p) => [p.n, p.width, p.height])).toEqual([
      [1, 1280, 720],
      [2, 1280, 720],
    ]);
    expect(Buffer.from(pages[0].png, 'base64').subarray(1, 4).toString('latin1')).toBe('PNG');
  }, 120_000);
});

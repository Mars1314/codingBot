// 「看文档」：把 Office / WPS 文档和 PDF 画成图片给模型和用户看，或者取出 PDF 里的文字。服务端的 office 工具经本机桥接调到这里。
// 演示文稿由这台电脑上的 PowerPoint / WPS 演示直接导出成 PNG；文字、表格先导出成 PDF，再用 pdf.js 在一个隐藏窗口里画成 PNG；
// PDF 直接画。导出由 maban-uia.exe --office 做（见 desktop/native/uia/OfficeExport.cs），一次一个进程，做完就退。
// 一次只做一份（同时开几个 Office 实例很占内存）；卡住了（文件要密码、弹了对话框）就结束它和它开出来的程序。
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable } from 'node:stream';
import { BrowserWindow } from 'electron';
import { tr } from './i18n.js';

export const SLIDE_EXT = /\.(pptx|ppt|pptm|ppsx|pps|potx|pot|dps|dpt)$/i;
export const DOC_EXT = /\.(docx|doc|docm|dotx|dot|rtf|odt|wps|wpt)$/i;
export const SHEET_EXT = /\.(xlsx|xls|xlsm|xlsb|csv|et|ett|ods)$/i;
export const PDF_EXT = /\.pdf$/i;

/** 一次最多画几页（每页都要作为图片交给模型） */
export const MAX_RENDER_PAGES = 6;
/** 一次最多取几页的文字 */
export const MAX_TEXT_PAGES = 40;
const MAX_PDF_BYTES = 60 * 1024 * 1024;

export interface OfficeReply {
  status: number;
  body: Record<string, unknown>;
}

export interface RenderedPage {
  n: number;
  width: number;
  height: number;
  /** PNG，base64 */
  png: string;
}

/** PDF 画图、取文字的那一层（测试里换成假的） */
export interface PdfLike {
  /** trim：裁掉四周的白边（表格导出的 PDF 只占一页纸的一角） */
  render(file: string, pages: number[], width: number, trim?: boolean): Promise<{ total: number; pages: RenderedPage[] }>;
  text(file: string, pages: number[]): Promise<{ total: number; pages: Array<{ n: number; text: string }> }>;
  dispose(): void;
}

/** 导出一次的结果（maban-uia.exe --office 最后一行） */
interface ExportResult {
  ok: boolean;
  error?: string;
  code?: string;
  app?: string;
  format?: 'png' | 'pdf';
  total?: number;
  files?: Array<{ page: number; file: string; width: number; height: number }>;
  pdf?: string;
  ms?: number;
}

export interface OfficeHooks {
  /** 测试注入：当成哪个系统 */
  platform?: string;
  /** 测试注入：怎么启动导出程序 */
  spawnImpl?: typeof spawn;
  /** 导出最多等多久（毫秒，默认 90 秒：冷启动 Office / WPS 要好几秒，大文档导出 PDF 更久） */
  exportTimeoutMs?: number;
  /** 结束导出程序开出来、卡住的 Office / WPS 进程 */
  killPid?: (pid: number) => void;
}

class OfficeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code = 'error',
  ) {
    super(message);
  }
}

/** "1-3,5" → [1,2,3,5]；不写就是前几页 */
export function parsePages(spec: unknown, max: number): number[] {
  const s = typeof spec === 'string' ? spec.trim() : typeof spec === 'number' ? String(spec) : '';
  if (!s || s === 'all') return Array.from({ length: max }, (_, i) => i + 1);
  const out: number[] = [];
  for (const part of s.split(/[,，\s]+/)) {
    const m = /^(\d+)(?:\s*[-~～]\s*(\d+))?$/.exec(part.trim());
    if (!m) throw new OfficeError(tr('页码写法不对：{spec}（写成 1-3,5 这样）', { spec: s.slice(0, 40) }), 400, 'bad_request');
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let n = Math.min(a, b); n <= Math.max(a, b) && out.length < max; n++) if (n >= 1 && !out.includes(n)) out.push(n);
    if (out.length >= max) break;
  }
  return out.sort((x, y) => x - y);
}

export class OfficeDocs {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly exe: string,
    private readonly pdf: PdfLike,
    private readonly hooks: OfficeHooks = {},
  ) {}

  dispose(): void {
    this.pdf.dispose();
  }

  async handle(raw: unknown): Promise<OfficeReply> {
    try {
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const action = o.action === 'text' ? 'text' : o.action === 'render' ? 'render' : null;
      if (!action) throw new OfficeError(tr('action 只能是 render 或 text'), 400, 'bad_request');
      const file = typeof o.path === 'string' ? o.path : '';
      if (!file || !path.isAbsolute(file)) throw new OfficeError(tr('要给文件的完整路径'), 400, 'bad_request');
      if (!existsSync(file) || !statSync(file).isFile()) throw new OfficeError(tr('没有这个文件：{path}', { path: file }), 400, 'no_file');
      // 不写宽度就按文档类型给（演示 1280，文字和表格的页面 1000）
      const width = Number(o.width) > 0 ? Math.max(320, Math.min(2000, Math.round(Number(o.width)))) : 0;
      // 一次一份：几个工人同时要看文档时排队
      const run = this.chain.then(() => (action === 'render' ? this.render(file, o.pages, width) : this.text(file, o.pages)));
      this.chain = run.catch(() => undefined);
      return { status: 200, body: { ok: true, ...(await run) } };
    } catch (e) {
      const err = e as OfficeError;
      return { status: err.status ?? 500, body: { ok: false, error: String(err.message).slice(0, 800), code: err.code ?? 'error' } };
    }
  }

  private needWindows(): void {
    if ((this.hooks.platform ?? process.platform) !== 'win32') throw new OfficeError(tr('把 Office 文档画成图片目前只支持装了 Office 或 WPS 的 Windows；PDF 可以直接看'), 503, 'unsupported');
  }

  private async render(file: string, spec: unknown, width: number): Promise<Record<string, unknown>> {
    const name = path.basename(file);
    if (PDF_EXT.test(file)) {
      const r = await this.pdf.render(file, parsePages(spec, MAX_RENDER_PAGES), width || 1000);
      return { app: 'pdf.js', kind: 'pdf', total: r.total, pages: r.pages, message: pagesNote(name, r.total, r.pages.map((p) => p.n), '') };
    }
    const kind = SLIDE_EXT.test(file) ? 'slides' : DOC_EXT.test(file) ? 'doc' : SHEET_EXT.test(file) ? 'sheet' : null;
    if (!kind) throw new OfficeError(tr('{name} 不是能渲染的文档（支持 pptx / docx / xlsx 这些 Office 和 WPS 格式，以及 pdf）', { name }), 400, 'unsupported');
    this.needWindows();
    if (!existsSync(this.exe)) throw new OfficeError(tr('没找到渲染文档用的帮手程序（maban-uia.exe），这个版本渲染不了文档'), 503, 'no_helper');
    const wanted = parsePages(spec, MAX_RENDER_PAGES);
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'maban-render-'));
    try {
      if (kind === 'slides') {
        const w = width || 1280;
        const r = await this.exportWith(kind, file, tmp, w, wanted[0] ?? 1, wanted[wanted.length - 1] ?? 1);
        const pages = (r.files ?? [])
          .filter((f) => wanted.includes(f.page))
          .map((f) => ({ n: f.page, width: f.width, height: f.height, png: readFileSync(f.file).toString('base64') }));
        return { app: r.app, kind, total: r.total ?? pages.length, pages, message: pagesNote(name, r.total ?? pages.length, pages.map((p) => p.n), r.app ?? '') };
      }
      const r = await this.exportWith(kind, file, tmp, width || 1000, 1, 1);
      if (!r.pdf || !existsSync(r.pdf)) throw new OfficeError(tr('{app} 没有导出 PDF', { app: r.app ?? 'Office' }), 422, 'no_output');
      // 表格只占一页纸的一角：画大一点再裁掉白边，字看得清
      const out = kind === 'sheet' ? await this.pdf.render(r.pdf, wanted, width || 1600, true) : await this.pdf.render(r.pdf, wanted, width || 1000);
      return { app: r.app, kind, total: out.total, pages: out.pages, message: pagesNote(name, out.total, out.pages.map((p) => p.n), r.app ?? '') };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async text(file: string, spec: unknown): Promise<Record<string, unknown>> {
    const name = path.basename(file);
    if (PDF_EXT.test(file)) {
      const r = await this.pdf.text(file, parsePages(spec, MAX_TEXT_PAGES));
      return { kind: 'pdf', total: r.total, pages: r.pages, message: tr('读了「{name}」的 {n} 页文字（共 {total} 页）', { name, n: r.pages.length, total: r.total }) };
    }
    // 老格式（doc / ppt / xls）读不了 XML：让 Office / WPS 导出 PDF，再取文字
    const kind = SLIDE_EXT.test(file) ? 'slides' : DOC_EXT.test(file) ? 'doc' : SHEET_EXT.test(file) ? 'sheet' : null;
    if (!kind || kind === 'slides') throw new OfficeError(tr('{name} 取不了文字：PDF、文字文档和表格可以；演示文稿用服务端的 inspect', { name }), 400, 'unsupported');
    this.needWindows();
    if (!existsSync(this.exe)) throw new OfficeError(tr('没找到渲染文档用的帮手程序（maban-uia.exe），这个版本渲染不了文档'), 503, 'no_helper');
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'maban-render-'));
    try {
      const r = await this.exportWith(kind, file, tmp, 1000, 1, 1);
      if (!r.pdf || !existsSync(r.pdf)) throw new OfficeError(tr('{app} 没有导出 PDF', { app: r.app ?? 'Office' }), 422, 'no_output');
      const out = await this.pdf.text(r.pdf, parsePages(spec, MAX_TEXT_PAGES));
      return { app: r.app, kind, total: out.total, pages: out.pages, message: tr('读了「{name}」的 {n} 页文字（共 {total} 页）', { name, n: out.pages.length, total: out.total }) };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** 跑一次 maban-uia.exe --office；超时就结束它和它开出来的 Office / WPS */
  private exportWith(kind: string, file: string, outDir: string, width: number, first: number, last: number): Promise<ExportResult> {
    return new Promise<ExportResult>((resolve, reject) => {
      const args = ['--office', kind, file, outDir, String(width), String(first), String(last)];
      const child = (this.hooks.spawnImpl ?? spawn)(this.exe, args, { cwd: path.dirname(this.exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) as ChildProcessByStdio<null, Readable, Readable>;
      let started: number[] = [];
      let result: ExportResult | null = null;
      let stderr = '';
      const timeoutMs = this.hooks.exportTimeoutMs ?? 90_000;
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* 已经退出 */
        }
        for (const pid of started) (this.hooks.killPid ?? killQuietly)(pid);
        reject(new OfficeError(tr('{s} 秒内没导出来（文件可能要密码，或者 Office / WPS 弹了对话框），已经结束了它', { s: Math.round(timeoutMs / 1000) }), 504, 'timeout'));
      }, timeoutMs);
      child.stderr.on('data', (d: Buffer) => {
        stderr = (stderr + d.toString('utf8')).slice(-2000);
      });
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.stage === 'started') started = Array.isArray(msg.pids) ? (msg.pids as unknown[]).map(Number).filter((n) => n > 0) : [];
        else if (typeof msg.ok === 'boolean') result = msg as unknown as ExportResult;
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new OfficeError(tr('渲染文档的帮手程序起不来：{err}', { err: e.message }), 503, 'no_helper'));
      });
      child.on('close', () => {
        clearTimeout(timer);
        const r = result as ExportResult | null;
        if (!r) return reject(new OfficeError(stderr ? tr('渲染文档的帮手程序没说结果就退出了：{err}', { err: stderr.trim().slice(0, 300) }) : tr('渲染文档的帮手程序没说结果就退出了'), 500, 'error'));
        if (!r.ok) return reject(new OfficeError(String(r.error ?? tr('导出没成功')), r.code === 'no_app' || r.code === 'busy' ? 409 : 422, r.code ?? 'error'));
        resolve(r);
      });
    });
  }
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid);
  } catch {
    /* 已经退出 */
  }
}

/** 给模型看的一句话（不翻译） */
function pagesNote(name: string, total: number, shown: number[], app: string): string {
  const by = app ? `用 ${app} ` : '';
  if (shown.length === 0) return `「${name}」共 ${total} 页，要的页码都超出了范围`;
  const range = shown.length === 1 ? `第 ${shown[0]} 页` : `第 ${shown.join('、')} 页`;
  return `${by}把「${name}」画成了图片：${range}（共 ${total} 页）`;
}

/** pdf.js 跑在一个隐藏窗口里（desktop/static/pdf-render.html）：画 PNG、取文字 */
export class PdfRenderer implements PdfLike {
  private win: BrowserWindow | null = null;
  private ready: Promise<BrowserWindow> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly staticDir: string) {}

  async render(file: string, pages: number[], width: number, trim = false): Promise<{ total: number; pages: RenderedPage[] }> {
    const w = await this.window();
    const b64 = readPdf(file);
    return (await w.webContents.executeJavaScript(`mabanPdf.render(${JSON.stringify(b64)}, ${JSON.stringify(pages)}, ${Math.round(width)}, ${trim})`)) as { total: number; pages: RenderedPage[] };
  }

  async text(file: string, pages: number[]): Promise<{ total: number; pages: Array<{ n: number; text: string }> }> {
    const w = await this.window();
    const b64 = readPdf(file);
    return (await w.webContents.executeJavaScript(`mabanPdf.text(${JSON.stringify(b64)}, ${JSON.stringify(pages)})`)) as { total: number; pages: Array<{ n: number; text: string }> };
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const w = this.win;
    this.win = null;
    this.ready = null;
    if (w && !w.isDestroyed()) w.destroy();
  }

  private window(): Promise<BrowserWindow> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // 3 分钟不用就关掉，省内存
    this.idleTimer = setTimeout(() => this.dispose(), 3 * 60_000);
    this.idleTimer.unref?.();
    if (this.win && !this.win.isDestroyed() && this.ready) return this.ready;
    const win = new BrowserWindow({
      show: false,
      width: 800,
      height: 600,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    this.win = win;
    this.ready = (async () => {
      await win.loadFile(path.join(this.staticDir, 'pdf-render.html'));
      for (let i = 0; i < 100; i++) {
        if (await win.webContents.executeJavaScript('window.mabanPdfReady === true')) return win;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new OfficeError(tr('画 PDF 的窗口没有准备好'), 500, 'error');
    })();
    this.ready.catch(() => this.dispose());
    return this.ready;
  }
}

function readPdf(file: string): string {
  const size = statSync(file).size;
  if (size > MAX_PDF_BYTES) throw new OfficeError(tr('PDF 太大了（{mb} MB），最多 60 MB', { mb: Math.round(size / 1024 / 1024) }), 413, 'too_large');
  return readFileSync(file).toString('base64');
}

// 文档：做 PPT、Word、Excel，看已有的文档。
//   guide   几个库的用法和做文档的要点（要用时才看，不常驻在工具说明里）；
//   script  在码班自带的 Node 里跑一段 JS 生成或修改文档（pptxgenjs / docx / exceljs / jszip，见 officeScript.ts）；
//   inspect 读出文档的结构和文字（pptx / docx / xlsx 在这里读，PDF 和老格式交给桌面版）；
//   render  把文档画成图片：本机的 Office / WPS 打开导出，和用户看到的一样（桌面版做，见 desktop/src/office.ts）。
// 能读哪些文件和浏览器上传的规矩一样（工作目录、项目、附件；完全访问模式下别处的也行；数据目录里的密钥不碰）。
// 给模型看的文字不翻译。
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AttachmentMeta, Scope, UiEvent } from '../types.js';
import { findBrowserBridge } from './browserTool.js';
import type { BrowserBridge } from './browserTool.js';
import { resolveToolPath } from './fileCoord.js';
import { GUIDE_TOPICS, guideText } from './officeGuides.js';
import type { GuideTopic } from './officeGuides.js';
import { INSPECT_EXT, inspectOffice } from './officeInspect.js';
import { OFFICE_LIBS, runOfficeScript } from './officeScript.js';
import { UploadPathError, resolveUploadPaths } from './uploadPaths.js';
import type { UploadScope } from './uploadPaths.js';

export const OFFICE_ACTIONS = ['guide', 'script', 'inspect', 'render'] as const;
type Action = (typeof OFFICE_ACTIONS)[number];
/** 只看不改的动作：权限审批按读文件处理 */
export const OFFICE_READ_ACTIONS = new Set<string>(['guide', 'inspect', 'render']);

const RENDER_EXT = /\.(pptx|ppt|pptm|ppsx|pps|potx|pot|dps|dpt|docx|doc|docm|dotx|dot|rtf|odt|wps|wpt|xlsx|xls|xlsm|xlsb|csv|et|ett|ods|pdf)$/i;
/** 桌面版能取文字的（PDF；老格式和 WPS 格式先导出成 PDF） */
const DESKTOP_TEXT_EXT = /\.(pdf|doc|rtf|odt|wps|wpt|dot|xls|xlsb|et|ett|ods)$/i;

export interface OfficeToolCtx {
  taskId: () => string;
  scope: () => { scope: Scope; runId?: string };
  actorLabel?: () => string;
  /** 能读哪些文件：和浏览器上传同一套（工作目录 cwd、项目、附件；完全访问时别处也行） */
  pathScope: () => UploadScope;
  saveShot: (taskId: string, image: Buffer, name: string) => Promise<AttachmentMeta>;
  onEvent: (e: UiEvent) => void;
  imagesOk?: () => boolean;
  /** 带队的班头：只能看（guide / inspect / render），生成和修改交给工人 */
  readOnly?: boolean;
  bridge?: () => BrowserBridge | null;
  /** 桥接请求最多等多久（渲染要冷启动 Office / WPS，默认 120 秒） */
  timeoutMs?: number;
}

const DESCRIPTION = `做 PPT、Word、Excel 文档，看已有的文档（pptx / docx / xlsx / pdf，也认 WPS 和老的 doc / xls / ppt）。用户的电脑上不用装 Python 或 Node。
- guide：先看用法和要点，topic = pptx / docx / xlsx / edit（改已有文档），里面有能直接改着用的代码。第一次做某种文档时先看。
- script：在码班自带的 Node 里跑一段 JS（CommonJS，可以直接 await），能 require('pptxgenjs')（PPT）、require('docx')（Word）、require('exceljs')（Excel）、require('jszip')（改已有 docx / pptx 的 XML）。当前目录就是工作目录；只能往工作目录写，能读工作目录、项目目录和附件，别处的文件写进 inputs；不能运行命令、不能装别的包。console.log 的内容会返回给你。
- inspect：读出文档的结构和文字：pptx 每页的标题、文本、表格、图表；docx 的标题层级、段落、表格；xlsx 每张表的单元格和公式；pdf 每页的文字。改已有的文档之前先看。
- render：把文档画成图片（pages 写页码如 "1-3"，一次最多 6 页），用这台电脑上的 Office 或 WPS 打开导出，和用户看到的一样；图片也显示给用户。PDF 直接画。
做法：script 生成 → render 逐页看（文字有没有溢出、重叠、被截断，图表、表格对不对）→ 改脚本重跑，直到看着没问题。看不了图的模型用 inspect 核对。文件生成在工作目录，最后告诉用户文件在哪。`;

const READONLY_NOTE = `\n带队时你只能看：guide / inspect / render 验收；生成和修改文档派给工人（工人有 script）。`;

const ACTION_TEXT: Record<Action, string> = { guide: '看用法', script: '跑文档脚本', inspect: '读文档', render: '画文档' };

interface BridgeReply {
  ok?: boolean;
  error?: string;
  message?: string;
  app?: string;
  total?: number;
  pages?: Array<{ n: number; width: number; height: number; png?: string; text?: string }>;
}

export function createOfficeTool(ctx: OfficeToolCtx) {
  return defineTool({
    name: 'office',
    label: '文档',
    description: ctx.readOnly ? DESCRIPTION + READONLY_NOTE : DESCRIPTION,
    parameters: Type.Object({
      action: Type.Union(
        OFFICE_ACTIONS.map((a) => Type.Literal(a)),
        { description: '要做的事' },
      ),
      topic: Type.Optional(Type.String({ description: 'guide：pptx / docx / xlsx / edit' })),
      code: Type.Optional(Type.String({ description: 'script：要跑的 JS（CommonJS，可以 await）' })),
      inputs: Type.Optional(Type.Array(Type.String(), { description: 'script：工作目录、项目、附件以外要读的文件（完全访问模式下才能读别处的）' })),
      outputs: Type.Optional(Type.Array(Type.String(), { description: 'script：工作目录以外要写的文件（例如用户要求覆盖原文件时写原文件路径）' })),
      timeoutMs: Type.Optional(Type.Number({ description: 'script：最多跑多久，默认 60000，最多 180000' })),
      path: Type.Optional(Type.String({ description: 'inspect / render：文档路径（绝对路径，或相对工作目录）' })),
      pages: Type.Optional(Type.String({ description: 'render：页码，如 "1-3,5"，不写就是前 6 页；inspect 读 PDF 时也用' })),
      width: Type.Optional(Type.Number({ description: 'render：图片宽度（像素），演示默认 1280，文档页面默认 1000' })),
      sheet: Type.Optional(Type.String({ description: 'inspect xlsx：只看这张表' })),
      rows: Type.Optional(Type.Number({ description: 'inspect xlsx：每张表列多少行，默认 40，最多 500' })),
      offset: Type.Optional(Type.Number({ description: 'inspect：内容太长时从第几个字接着看' })),
      intent: Type.Optional(Type.String({ description: '这一步要做什么，一句话（用户在审批卡片和进度里看得到）' })),
    }),
    executionMode: 'sequential',
    execute: async (_id, params, signal) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });
      const ok = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
      const p = params as Record<string, unknown>;
      const action = String(p.action ?? '') as Action;
      if (!(OFFICE_ACTIONS as readonly string[]).includes(action)) return fail(`action 只能是 ${OFFICE_ACTIONS.join(' / ')}`);
      try {
        if (action === 'guide') {
          const topic = String(p.topic ?? '').toLowerCase() as GuideTopic;
          if (!(GUIDE_TOPICS as readonly string[]).includes(topic)) return fail(`guide 要写 topic：${GUIDE_TOPICS.join(' / ')}`);
          return ok(guideText(topic));
        }
        if (action === 'script') {
          if (ctx.readOnly) return fail('带队时不能跑文档脚本：派一张工单让工人做（工人有 office 的 script），你用 inspect / render 验收。');
          return ok(await script(ctx, p, signal));
        }
        const file = readablePath(ctx, p.path);
        if (action === 'inspect') return ok(await inspect(ctx, file, p, signal));
        return await render(ctx, file, p, signal);
      } catch (e) {
        if (signal?.aborted) return fail(`${ACTION_TEXT[action]}被中止了`);
        return fail(`${ACTION_TEXT[action]}没成功：${e instanceof Error ? e.message : String(e)}`);
      }
    },
  });
}

/** 文档路径 → 核对过范围的真实路径（和浏览器上传同一套规矩） */
function readablePath(ctx: OfficeToolCtx, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('要写 path：文档的路径（绝对路径，或者相对工作目录）');
  let file: string;
  try {
    [file] = resolveUploadPaths([raw.trim()], ctx.pathScope(), '读');
  } catch (e) {
    if (e instanceof UploadPathError) throw new Error(e.message);
    throw e;
  }
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${raw} 不是文件`);
  return file;
}

async function script(ctx: OfficeToolCtx, p: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const code = typeof p.code === 'string' ? p.code : '';
  if (!code.trim()) throw new Error('script 要写 code：要跑的 JS');
  if (code.length > 300_000) throw new Error('code 太长了（最多 30 万字）：把数据放进工作目录里的文件，脚本里再读');
  const scope = ctx.pathScope();
  const inputs = Array.isArray(p.inputs) ? (p.inputs as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  const readable = [...scope.roots, ...(inputs.length ? resolveInputs(inputs, scope) : [])];
  const outputs = Array.isArray(p.outputs) ? (p.outputs as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  const writable = outputs.map((o) => writablePath(o, scope));
  const timeoutMs = Math.max(5_000, Math.min(180_000, Number(p.timeoutMs) || 60_000));
  // 完全访问模式也不放开「哪里都能读」：那样脚本就能读到数据目录里的密钥。别处的文件按 inputs 一个个放行
  const r = await runOfficeScript({ code, cwd: scope.cwd, readable, writable, timeoutMs, signal });
  const lines: string[] = [];
  if (r.aborted) lines.push('脚本被中止了。');
  else if (r.timedOut) lines.push(`脚本跑了 ${Math.round(timeoutMs / 1000)} 秒还没完，已经结束它（死循环，或者在等什么）。`);
  else lines.push(r.exitCode === 0 ? `脚本跑完了（${(r.ms / 1000).toFixed(1)} 秒）。` : `脚本出错退出（退出码 ${r.exitCode ?? '无'}，${(r.ms / 1000).toFixed(1)} 秒）。`);
  if (r.files.length) lines.push(`工作目录里新写的文件：${r.files.map((f) => `${f.path}（${formatSize(f.size)}）`).join('、')}`);
  else if (r.exitCode === 0) lines.push('工作目录里没有新写的文件（要保存文件，用相对路径写在当前目录下）。');
  if (r.stdout.trim()) lines.push(`输出：\n${r.stdout.trim()}`);
  if (r.stderr.trim()) lines.push(`错误输出：\n${cleanStack(r.stderr).trim()}`);
  if (/ERR_ACCESS_DENIED|Access to this API has been restricted/.test(r.stderr)) {
    lines.push(`（脚本只能往工作目录 ${scope.cwd} 写；能读工作目录、项目目录和附件，别处的文件要写进 inputs，要写到别处写进 outputs；不能运行命令、不能起子进程。）`);
  }
  if (/Cannot find module '([^']+)'/.test(r.stderr)) lines.push(`（脚本里能 require 的只有 Node 自带的模块和 ${OFFICE_LIBS.join('、')}。）`);
  if (r.exitCode === 0 && r.files.some((f) => /\.(pptx|docx|xlsx)$/i.test(f.path))) lines.push('下一步：用 render 看生成的文档。');
  return lines.join('\n');
}

/** 报错的调用栈只留模型自己写的那几行：Node 内部的帧去掉，临时文件的路径换成 script.cjs */
function cleanStack(stderr: string): string {
  return stderr
    .split('\n')
    .filter((l) => !/^\s+at .*(\(node:|\bnode:internal|^\s+at node:)/.test(l) && !/^\s+at (Module\.|Function\.|TracingChannel\.|wrapModuleLoad|Object\.\.js)/.test(l))
    .map((l) => l.replace(/[A-Za-z]:[\\/][^\s()]*?maban-doc-[^\\/\s]+[\\/]script\.cjs/g, 'script.cjs').replace(/\/[^\s()]*?maban-doc-[^/\s]+\/script\.cjs/g, 'script.cjs'))
    .join('\n');
}

function resolveInputs(inputs: string[], scope: UploadScope): string[] {
  try {
    return resolveUploadPaths(inputs, scope, '读');
  } catch (e) {
    if (e instanceof UploadPathError) throw new Error(e.message);
    throw e;
  }
}

/** outputs：工作目录以外要写的文件。只能是项目目录里的，完全访问模式下才能写别处；数据目录和网络路径不行 */
function writablePath(raw: string, scope: UploadScope): string {
  const abs = resolveToolPath(raw.trim(), scope.cwd);
  const under = (dir: string) => {
    const rel = path.relative(path.resolve(dir), abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  if (process.platform === 'win32' && /^[\\/]{2}/.test(abs)) throw new Error(`不能写网络共享上的文件：${raw}`);
  if (under(scope.dataDir) && !scope.dataAllow.some(under)) throw new Error(`不能写应用数据目录里的文件：${raw}`);
  if (!scope.allowOutside && !scope.roots.some(under)) throw new Error(`不能写 ${raw}：当前权限模式下只能写工作目录和项目目录里的文件`);
  return abs;
}

async function inspect(ctx: OfficeToolCtx, file: string, p: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const opts = { offset: num(p.offset), sheet: typeof p.sheet === 'string' ? p.sheet : undefined, rows: num(p.rows) };
  if (INSPECT_EXT.test(file)) return inspectOffice(file, opts);
  if (!DESKTOP_TEXT_EXT.test(file)) throw new Error(`${path.basename(file)} 读不了：inspect 认 pptx / docx / xlsx / csv / pdf，以及 doc / xls 这些老格式（要装 Office 或 WPS）`);
  const r = await callBridge(ctx, { action: 'text', path: file, pages: typeof p.pages === 'string' ? p.pages : undefined }, signal);
  const pages = r.pages ?? [];
  const body = pages.map((pg) => `--- 第 ${pg.n} 页 ---\n${(pg.text ?? '').trim() || '（这一页没有文字，可能是扫描的图片：用 render 看）'}`).join('\n');
  const head = `${path.basename(file)}：共 ${r.total ?? pages.length} 页，这里是第 ${pages.map((x) => x.n).join('、') || '—'} 页的文字${r.app ? `（用 ${r.app} 转成 PDF 后取的）` : ''}`;
  const all = `${head}\n${body}`;
  const max = 15_000;
  const from = Math.max(0, num(p.offset) ?? 0);
  if (from === 0 && all.length <= max) return all;
  const part = all.slice(from, from + max);
  return `${part}\n……（第 ${from + 1}～${from + part.length} 字，共 ${all.length} 字；接着看用 offset=${from + part.length}，或者用 pages 指定页码）`;
}

async function render(ctx: OfficeToolCtx, file: string, p: Record<string, unknown>, signal?: AbortSignal) {
  if (!RENDER_EXT.test(file)) throw new Error(`${path.basename(file)} 画不了：render 认 pptx / docx / xlsx / pdf 这些文档（也认 WPS 和老的 doc / xls / ppt）`);
  const r = await callBridge(ctx, { action: 'render', path: file, pages: typeof p.pages === 'string' ? p.pages : undefined, ...(num(p.width) ? { width: num(p.width) } : {}) }, signal);
  const pages = (r.pages ?? []).filter((pg) => typeof pg.png === 'string' && pg.png.length > 0);
  const name = path.basename(file);
  const scope = ctx.scope();
  const withImages = ctx.imagesOk?.() === true;
  const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
  const lines = [String(r.message ?? `把「${name}」画成了 ${pages.length} 张图片`)];
  for (const pg of pages) {
    const png = Buffer.from(pg.png as string, 'base64');
    const meta = await ctx.saveShot(ctx.taskId(), png, `render-${name.replace(/\.[^.]+$/, '')}-p${pg.n}.png`);
    ctx.onEvent({ t: 'browser_shot', ...scope, url: '', title: `${name} · 第 ${pg.n} 页`, attachment: meta, text: '' });
    if (withImages) content.push({ type: 'image', data: pg.png as string, mimeType: 'image/png' });
  }
  if (pages.length) {
    lines.push(
      withImages
        ? '图片也显示在对话里给用户看了。逐页看有没有文字溢出、重叠、被截断，图表和表格对不对；有问题改了再 render。'
        : '图片显示在对话里给用户看了；当前模型收不了图片，用 inspect 核对文字和结构。',
    );
  }
  if ((r.total ?? 0) > Math.max(0, ...pages.map((x) => x.n))) lines.push(`还有后面的页没画：pages 写页码接着看（一次最多 6 页）。`);
  return { content: [{ type: 'text' as const, text: lines.join('\n') }, ...content], details: {} };
}

async function callBridge(ctx: OfficeToolCtx, body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeReply> {
  const bridge = ctx.bridge ? ctx.bridge() : findBrowserBridge();
  if (!bridge) throw new Error('这台机器上没有桌面版在运行：渲染文档、读 PDF 要桌面版（pptx / docx / xlsx 的文字可以直接 inspect）');
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => controller.abort(), ctx.timeoutMs ?? 120_000);
  try {
    const res = await fetch(`${bridge.baseUrl}/office`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-token': bridge.token },
      body: JSON.stringify({ taskId: ctx.taskId(), ...body }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let data: BridgeReply = {};
    try {
      data = JSON.parse(raw) as BridgeReply;
    } catch {
      /* 下面按原文报 */
    }
    if (res.status === 404) throw new Error('这个版本的桌面版还不会渲染文档，更新一下码班');
    if (!res.ok || data.ok === false) throw new Error(data.error ?? raw.slice(0, 300));
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

function formatSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

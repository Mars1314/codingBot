import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GUIDE_CODE, GUIDE_TOPICS } from '../src/engine/officeGuides.js';
import { inspectOffice } from '../src/engine/officeInspect.js';
import { runOfficeScript, sandboxArgs } from '../src/engine/officeScript.js';
import { createOfficeTool } from '../src/engine/officeTool.js';
import { describeToolCall, toolKind } from '../src/engine/permissions.js';
import type { UploadScope } from '../src/engine/uploadPaths.js';
import type { AttachmentMeta, UiEvent } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';

/**
 * 文档工具 office：脚本真的在一个关起来的 Node 子进程里跑（生成 pptx / docx / xlsx，写不了工作目录外面），
 * inspect 读出结构和文字，render 经桌面版（这里用桩）把文档画成图片、存成附件给用户看。
 */

type ExecResult = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
const run = (tool: unknown, params: Record<string, unknown>): Promise<ExecResult> =>
  (tool as { execute: (...a: unknown[]) => Promise<ExecResult> }).execute.call(tool, 'c1', params, undefined, undefined, undefined);
const textOf = (r: ExecResult) => r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');

let root = '';
let work = '';
let project = '';
let attach = '';
let data = '';
let outside = '';

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cb-office-')));
  data = path.join(root, 'data');
  work = path.join(data, 'worktrees', 't1');
  attach = path.join(data, 'tasks', 't1', 'attachments');
  project = path.join(root, 'project');
  outside = path.join(root, 'elsewhere');
  for (const d of [work, attach, project, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(data, 'secrets.json'), '{"key":"sk-secret"}');
  writeFileSync(path.join(project, '数据.csv'), '月份,销量\n10月,120\n');
  writeFileSync(path.join(outside, '外面.txt'), '外面的文件');
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function scope(allowOutside = false): UploadScope {
  return { cwd: work, roots: [work, project, attach], dataDir: data, dataAllow: [work, attach], allowOutside };
}

function ctx(opts: { allowOutside?: boolean; imagesOk?: boolean; readOnly?: boolean; bridge?: () => { baseUrl: string; token: string } | null } = {}) {
  const events: UiEvent[] = [];
  const saved: Array<{ name: string; bytes: number }> = [];
  const tool = createOfficeTool({
    taskId: () => 't_office01',
    scope: () => ({ scope: 'worker' as const, runId: 'r1' }),
    actorLabel: () => '工人·做汇报',
    pathScope: () => scope(opts.allowOutside),
    saveShot: async (_taskId: string, img: Buffer, name: string): Promise<AttachmentMeta> => {
      saved.push({ name, bytes: img.length });
      return { id: `a_shot${saved.length}aaaa`, name, mime: 'image/png', size: img.length, kind: 'image' };
    },
    onEvent: (e) => events.push(e),
    imagesOk: () => opts.imagesOk !== false,
    readOnly: opts.readOnly,
    bridge: opts.bridge ?? (() => null),
    timeoutMs: 10_000,
  });
  return { tool, events, saved };
}

describe('office：脚本（关在工作目录里跑）', () => {
  it('guide 里的示例代码都能跑：生成 PPT、Word、Excel，再改一份', async () => {
    const t = ctx();
    for (const topic of GUIDE_TOPICS) {
      const g = textOf(await run(t.tool, { action: 'guide', topic }));
      expect(g).toContain('```js');
      const r = await run(t.tool, { action: 'script', code: GUIDE_CODE[topic] });
      expect(r.isError, `${topic}: ${textOf(r)}`).toBeFalsy();
      expect(textOf(r)).toContain('脚本跑完了');
    }
    for (const f of ['季度汇报.pptx', '工作总结.docx', '销售统计.xlsx', '销售统计-改.xlsx', '工作总结-改.docx']) expect(existsSync(path.join(work, f)), f).toBe(true);
    const last = textOf(await run(t.tool, { action: 'script', code: "require('fs').writeFileSync('a.txt', 'x'); console.log('hi');" }));
    expect(last).toContain('a.txt');
    expect(last).toContain('输出：\nhi');
  }, 60_000);

  it('写不了工作目录外面、读不了数据目录里的密钥、起不了子进程；报错带行号和提示', async () => {
    const t = ctx();
    const code = `
const fs = require('fs');
const tryIt = (label, f) => { try { f(); console.log(label, 'OK'); } catch (e) { console.log(label, e.code); } };
tryIt('写外面', () => fs.writeFileSync(${JSON.stringify(path.join(outside, 'x.txt'))}, 'x'));
tryIt('读密钥', () => fs.readFileSync(${JSON.stringify(path.join(data, 'secrets.json'))}, 'utf8'));
tryIt('读外面', () => fs.readFileSync(${JSON.stringify(path.join(outside, '外面.txt'))}, 'utf8'));
tryIt('读项目', () => fs.readFileSync(${JSON.stringify(path.join(project, '数据.csv'))}, 'utf8'));
tryIt('子进程', () => require('child_process').execSync('echo hi'));
fs.writeFileSync(${JSON.stringify(path.join(outside, 'y.txt'))}, 'x');
`;
    const out = textOf(await run(t.tool, { action: 'script', code }));
    expect(out).toContain('写外面 ERR_ACCESS_DENIED');
    expect(out).toContain('读密钥 ERR_ACCESS_DENIED');
    expect(out).toContain('读外面 ERR_ACCESS_DENIED');
    expect(out).toContain('读项目 OK');
    expect(out).toContain('子进程 ERR_ACCESS_DENIED');
    expect(out).toContain('脚本出错退出');
    expect(out).toContain('script.cjs:9'); // 报错的行号就是模型写的第 9 行
    expect(out).toContain('脚本只能往工作目录');
    expect(existsSync(path.join(outside, 'x.txt'))).toBe(false);
  }, 30_000);

  it('inputs 点名要读的文件：别处的只有完全访问模式下能读；数据目录一律不行；outputs 同理', async () => {
    const readOutside = `console.log(require('fs').readFileSync(${JSON.stringify(path.join(outside, '外面.txt'))}, 'utf8'))`;
    const denied = await run(ctx().tool, { action: 'script', code: readOutside, inputs: [path.join(outside, '外面.txt')] });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain('不能读');
    const full = await run(ctx({ allowOutside: true }).tool, { action: 'script', code: readOutside, inputs: [path.join(outside, '外面.txt')] });
    expect(textOf(full)).toContain('外面的文件');
    const secret = await run(ctx({ allowOutside: true }).tool, { action: 'script', code: '1', inputs: [path.join(data, 'secrets.json')] });
    expect(textOf(secret)).toContain('应用数据目录');
    const writeOut = await run(ctx().tool, { action: 'script', code: '1', outputs: [path.join(outside, 'z.txt')] });
    expect(textOf(writeOut)).toContain('只能写工作目录和项目目录');
    const fullWrite = await run(ctx({ allowOutside: true }).tool, { action: 'script', code: `require('fs').writeFileSync(${JSON.stringify(path.join(outside, 'z.txt'))}, 'ok')`, outputs: [path.join(outside, 'z.txt')] });
    expect(fullWrite.isError).toBeFalsy();
    expect(readFileSync(path.join(outside, 'z.txt'), 'utf8')).toBe('ok');
  }, 30_000);

  it('临时目录的上级有 node_modules（例如 C:\\Users\\<名字>\\node_modules）也能 require 到库', async () => {
    const deep = path.join(root, 'deep');
    mkdirSync(path.join(deep, 'node_modules', 'pptxgenjs'), { recursive: true });
    mkdirSync(path.join(deep, 'tmp'), { recursive: true });
    writeFileSync(path.join(deep, 'node_modules', 'pptxgenjs', 'package.json'), '{"name":"pptxgenjs","main":"index.js"}');
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(deep, 'tmp');
    try {
      const r = await runOfficeScript({ code: "console.log(typeof require('pptxgenjs'), typeof require('exceljs').Workbook);", cwd: work, readable: [], timeoutMs: 20_000 });
      expect(r.stderr).toBe('');
      expect(r.stdout.trim()).toBe('function function');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 30_000);

  it('装好的程序里库在 app.asar 里：放行归档文件本身、里面的所有路径和 app.asar.unpacked', () => {
    const res = path.join(root, 'Programs', '码班', 'resources');
    const args = sandboxArgs({ libs: path.join(res, 'app.asar', 'node_modules'), tmp: 'T', cwd: 'W', readable: ['P', 'W'], writable: [] });
    const reads = args.filter((a) => a.startsWith('--allow-fs-read=')).map((a) => a.slice('--allow-fs-read='.length));
    expect(args[0]).toBe('--permission');
    expect(reads).toEqual([path.join(res, 'app.asar'), path.join(res, 'app.asar', '*'), path.join(res, 'app.asar.unpacked'), 'T', 'W', 'P']);
    expect(args.filter((a) => a.startsWith('--allow-fs-write='))).toEqual(['--allow-fs-write=W', '--allow-fs-write=T']);
    // 开发时库就在仓库的 node_modules 里（磁盘上的目录，Node 自己会放行下面的路径）
    const dev = sandboxArgs({ libs: path.join(root, 'node_modules'), tmp: 'T', cwd: 'W', readable: [], writable: ['O'] });
    expect(dev).toContain(`--allow-fs-read=${path.join(root, 'node_modules')}`);
    expect(dev).toContain('--allow-fs-write=O');
  });

  it('跑太久就结束它；带队的班头不能跑脚本', async () => {
    const slow = textOf(await run(ctx().tool, { action: 'script', code: 'while (true) {}', timeoutMs: 5000 }));
    expect(slow).toContain('已经结束它');
    const lead = await run(ctx({ readOnly: true }).tool, { action: 'script', code: '1' });
    expect(lead.isError).toBe(true);
    expect(textOf(lead)).toContain('派一张工单');
  }, 30_000);
});

describe('office：inspect', () => {
  it('读出 PPT 每页的文字、表格、图表和备注，Word 的标题和表格，Excel 的单元格和公式', async () => {
    const t = ctx();
    const ppt = textOf(await run(t.tool, { action: 'inspect', path: '季度汇报.pptx' }));
    expect(ppt).toContain('演示文稿：2 页');
    expect(ppt).toContain('16:9');
    expect(ppt).toContain('第 2 页');
    expect(ppt).toContain('表格（3 行 2 列）：指标 | 数值');
    expect(ppt).toContain('图表 1 个');
    expect(ppt).toContain('备注：讲这一页时先说结论');
    const doc = textOf(await run(t.tool, { action: 'inspect', path: path.join(work, '工作总结.docx') }));
    expect(doc).toContain('# 一、主要成绩');
    expect(doc).toContain('- 用户增长主要来自老用户推荐');
    expect(doc).toContain('| 新增用户 | 410 |');
    const xls = textOf(await run(t.tool, { action: 'inspect', path: '销售统计.xlsx', rows: 3 }));
    expect(xls).toContain('【销售】A1:D5');
    expect(xls).toContain('2: 10月 | 120 | 9.9 | =B2*C2');
    expect(xls).toContain('还有 2 行有内容');
  }, 30_000);

  it('工作簿里有图表时提醒：exceljs 另存会丢掉它', async () => {
    const zip = await JSZip.loadAsync(readFileSync(path.join(work, '销售统计.xlsx')));
    zip.file('xl/charts/chart1.xml', '<c:chartSpace/>');
    const withChart = path.join(work, '带图表.xlsx');
    writeFileSync(withChart, await zip.generateAsync({ type: 'nodebuffer' }));
    expect(await inspectOffice(withChart)).toContain('里有图表。exceljs 读进来再另存会把它们丢掉');
  });

  it('读不了的：工作目录外面的（不是完全访问）、数据目录里的、不认识的格式', async () => {
    const t = ctx();
    expect(textOf(await run(t.tool, { action: 'inspect', path: path.join(outside, '外面.txt') }))).toContain('不能读');
    expect(textOf(await run(ctx({ allowOutside: true }).tool, { action: 'inspect', path: path.join(data, 'secrets.json') }))).toContain('应用数据目录');
    writeFileSync(path.join(work, 'x.bin'), 'x');
    expect(textOf(await run(t.tool, { action: 'inspect', path: 'x.bin' }))).toContain('读不了');
    // PDF 要桌面版
    writeFileSync(path.join(work, 'a.pdf'), '%PDF-1.4');
    expect(textOf(await run(t.tool, { action: 'inspect', path: 'a.pdf' }))).toContain('没有桌面版在运行');
  });
});

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

async function stubBridge(reply: (body: Record<string, unknown>) => { status?: number; body: Record<string, unknown> }) {
  const seen: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.headers['x-bridge-token'] !== 'tk' || req.url !== '/office') return send(404, { error: 'no' });
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      seen.push(body);
      const r = reply(body);
      send(r.status ?? 200, r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'tk', seen };
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD/ALX0ZQAAAABJRU5ErkJggg==';

describe('office：render（桌面版用桩）', () => {
  it('每页存成附件、在对话里显示给用户；能看图的模型同时拿到图片；还有后面的页时提示', async () => {
    const b = await stubBridge(() => ({
      body: { ok: true, app: 'WPS', total: 9, message: '用 WPS 把「季度汇报.pptx」画成了图片：第 1、2 页（共 9 页）', pages: [{ n: 1, width: 1280, height: 720, png: PNG }, { n: 2, width: 1280, height: 720, png: PNG }] },
    }));
    const t = ctx({ bridge: () => b });
    const r = await run(t.tool, { action: 'render', path: '季度汇报.pptx', pages: '1-2' });
    expect(r.isError).toBeFalsy();
    expect(b.seen[0]).toMatchObject({ taskId: 't_office01', action: 'render', path: path.join(work, '季度汇报.pptx'), pages: '1-2' });
    expect(r.content.filter((c) => c.type === 'image')).toHaveLength(2);
    expect(t.saved.map((s) => s.name)).toEqual(['render-季度汇报-p1.png', 'render-季度汇报-p2.png']);
    expect(t.events.filter((e) => e.t === 'browser_shot').map((e) => ('title' in e ? e.title : ''))).toEqual(['季度汇报.pptx · 第 1 页', '季度汇报.pptx · 第 2 页']);
    expect(textOf(r)).toContain('还有后面的页没画');

    const blind = ctx({ bridge: () => b, imagesOk: false });
    const r2 = await run(blind.tool, { action: 'render', path: '季度汇报.pptx' });
    expect(r2.content.some((c) => c.type === 'image')).toBe(false);
    expect(textOf(r2)).toContain('用 inspect 核对');
  });

  it('桌面版说做不了（没装 Office、文件要密码超时）：诚实报错；没有桌面版也说清楚', async () => {
    const b = await stubBridge(() => ({ status: 409, body: { ok: false, error: '这台电脑上没有装 Office 或 WPS（或者它们没登记自动化接口），渲染不了', code: 'no_app' } }));
    const r = await run(ctx({ bridge: () => b }).tool, { action: 'render', path: '工作总结.docx' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('没有装 Office 或 WPS');
    expect(textOf(await run(ctx().tool, { action: 'render', path: '工作总结.docx' }))).toContain('没有桌面版在运行');
  });

  it('PDF 和老格式的文字经桌面版取', async () => {
    writeFileSync(path.join(work, 'b.pdf'), '%PDF-1.4');
    const b = await stubBridge(() => ({ body: { ok: true, total: 3, pages: [{ n: 1, width: 0, height: 0, text: '合同第一页' }, { n: 2, width: 0, height: 0, text: '' }] } }));
    const out = textOf(await run(ctx({ bridge: () => b }).tool, { action: 'inspect', path: 'b.pdf' }));
    expect(b.seen[0]).toMatchObject({ action: 'text' });
    expect(out).toContain('共 3 页');
    expect(out).toContain('合同第一页');
    expect(out).toContain('可能是扫描的图片');
  });
});

/** 取出某个工具的返回文本（工具结果在下一轮请求的上下文里） */
function resultsOf(context: TranscriptContext, toolName: string): string[] {
  const out: string[] = [];
  for (const message of context.messages) {
    if (message.role !== 'toolResult' || message.toolName !== toolName) continue;
    out.push(
      message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    );
  }
  return out;
}

describe('office 接进任务（模型用假的）', () => {
  it('单干的班头能用（看用法）；带队的班头只能看，跑脚本要派给工人', async () => {
    const env = await makeEnv();
    const proj = mkdtempSync(path.join(os.tmpdir(), 'cb-office-proj-'));
    try {
      const sup = await registerFaux(env, 'faux-sup', 's1');
      await registerFaux(env, 'faux-wrk', 'w1');
      const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
      let solo: string[] = [];
      sup.setResponses([
        fauxAssistantMessage([fauxToolCall('office', { action: 'guide', topic: 'pptx' })], { stopReason: 'toolUse' }),
        (context) => {
          solo = resultsOf(context, 'office');
          return fauxAssistantMessage('好');
        },
      ]);
      const r1 = await env.manager.create({ prompt: '做一份 PPT', projectPath: proj, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full', mode: 'solo' });
      await r1.whenIdle();
      expect(solo[0]).toContain('```js');
      let crew: string[] = [];
      sup.setResponses([
        fauxAssistantMessage([fauxToolCall('office', { action: 'script', code: '1' })], { stopReason: 'toolUse' }),
        (context) => {
          crew = resultsOf(context, 'office');
          return fauxAssistantMessage('好');
        },
      ]);
      const r2 = await env.manager.create({ prompt: '做一份 PPT', projectPath: proj, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full', mode: 'crew' });
      await r2.whenIdle();
      expect(crew[0]).toContain('派一张工单');
    } finally {
      await env.cleanup();
      rmSync(proj, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('office：权限', () => {
  it('看用法、读、画都按只读处理；跑脚本要问，审批卡片上写着要做什么和完整的脚本', () => {
    for (const action of ['guide', 'inspect', 'render']) expect(toolKind('office', { action })).toBe('read');
    expect(toolKind('office', { action: 'script', code: '1' })).toBe('other');
    const card = describeToolCall('office', { action: 'script', intent: '生成季度汇报', code: "const pptxgen = require('pptxgenjs');", inputs: ['D:\\模板.pptx'] });
    expect(card.summary).toBe('运行文档脚本：生成季度汇报');
    expect(card.detail).toContain('要读：D:\\模板.pptx');
    expect(card.detail).toContain("require('pptxgenjs')");
    expect(describeToolCall('office', { action: 'script', code: '// 注释\nconst a = 1;' }).summary).toBe('运行文档脚本：const a = 1;');
  });
});

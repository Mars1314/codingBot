// office 工具的 inspect：读出 pptx / docx / xlsx / csv 的结构和文字，给模型改已有文档之前看、给看不了图的模型核对内容。
// pptx、docx 直接拆 zip 读 XML（不经过 Office），xlsx 用 exceljs 读；顺带报出 exceljs 另存时会丢的东西（图表、数据透视表、宏）。
// PDF 和老格式（doc / xls / ppt）由桌面版导出、取文字（见 desktop/src/office.ts）。这里的文字都给模型看，不翻译。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

/** 这里能直接读的格式（别的交给桌面版导出 PDF 再取文字） */
export const INSPECT_EXT = /\.(pptx|pptm|potx|ppsx|docx|docm|dotx|xlsx|xlsm|xltx|csv|tsv|txt|md)$/i;
const MAX_FILE = 80 * 1024 * 1024;

export interface InspectOptions {
  /** 从第几个字开始（文字很多时往后翻） */
  offset?: number;
  /** 最多返回多少字 */
  maxChars?: number;
  /** xlsx：只看这张表 */
  sheet?: string;
  /** xlsx：每张表列多少行 */
  rows?: number;
}

// ------------------------------------------------------------------ XML

type Tag = { tag: true; open: boolean; close: boolean; name: string; attrs: string };
type Text = { tag: false; text: string };

/** 按顺序扫出标签和文字。OOXML 是程序写的，格式规整，用不着完整的 XML 解析器 */
function* scan(xml: string): Generator<Tag | Text> {
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[6] !== undefined) yield { tag: false, text: decode(m[6]) };
    else if (m[5] !== undefined) yield { tag: false, text: m[5] };
    else if (m[2]) yield { tag: true, open: m[1] !== '/', close: m[1] === '/' || m[4] === '/', name: m[2], attrs: m[3] ?? '' };
  }
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name.replace(/[.:]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decode(m[1] ?? m[2] ?? '') : undefined;
}

function decode(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (all, e: string) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
  });
}

/** 关系文件：Id → 目标（相对 zip 根）和类型 */
async function rels(zip: JSZip, file: string): Promise<Map<string, { target: string; type: string }>> {
  const dir = path.posix.dirname(file);
  const xml = await zip.file(path.posix.join(dir, '_rels', `${path.posix.basename(file)}.rels`))?.async('string');
  const out = new Map<string, { target: string; type: string }>();
  if (!xml) return out;
  for (const t of scan(xml)) {
    if (!t.tag || !t.open || t.name !== 'Relationship') continue;
    const id = attr(t.attrs, 'Id');
    const target = attr(t.attrs, 'Target');
    if (!id || !target || attr(t.attrs, 'TargetMode') === 'External') continue;
    const resolved = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(dir, target));
    out.set(id, { target: resolved, type: attr(t.attrs, 'Type') ?? '' });
  }
  return out;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number) => {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n)}…（共 ${t.length} 字）` : t;
};

// ------------------------------------------------------------------ pptx

interface Shape {
  role: string;
  name: string;
  paras: string[];
}

/** 一页幻灯片（或备注页）里的形状、表格、图表、图片 */
function readSlide(xml: string) {
  const shapes: Shape[] = [];
  const tables: string[][][] = [];
  let pics = 0;
  let charts = 0;
  let diagrams = 0;
  let hidden = false;
  let shape: Shape | null = null;
  let para: string | null = null;
  let inT = false;
  let table: string[][] | null = null;
  let row: string[] | null = null;
  let cell: string[] | null = null;
  for (const t of scan(xml)) {
    if (!t.tag) {
      if (inT && para !== null) para += t.text;
      continue;
    }
    const start = t.open && !t.close;
    const end = !t.open || t.close;
    switch (t.name) {
      case 'p:sld':
        if (t.open) hidden = attr(t.attrs, 'show') === '0';
        break;
      case 'p:sp':
        if (start) shape = { role: '文本', name: '', paras: [] };
        else if (end && shape) {
          if (shape.paras.some((p) => p.trim())) shapes.push(shape);
          shape = null;
        }
        break;
      case 'p:cNvPr':
        if (shape && t.open && !shape.name) shape.name = attr(t.attrs, 'name') ?? '';
        break;
      case 'p:ph':
        if (shape && t.open) {
          const type = attr(t.attrs, 'type') ?? 'body';
          shape.role =
            type === 'title' || type === 'ctrTitle' ? '标题' : type === 'subTitle' ? '副标题' : type === 'body' || type === 'obj' ? '正文' : ['sldNum', 'dt', 'ftr', 'hdr', 'sldImg'].includes(type) ? '页脚' : '文本';
        }
        break;
      case 'a:tbl':
        if (start) table = [];
        else if (end && table) {
          tables.push(table);
          table = null;
        }
        break;
      case 'a:tr':
        if (table && start) row = [];
        else if (table && end && row) {
          table.push(row);
          row = null;
        }
        break;
      case 'a:tc':
        if (row && start) cell = [];
        else if (row && end && cell) {
          row.push(oneLine(cell.join(' ')));
          cell = null;
        }
        break;
      case 'a:p':
        if (start) para = '';
        else if (end && para !== null) {
          if (cell) cell.push(para);
          else if (shape) shape.paras.push(para);
          para = null;
        }
        break;
      case 'a:t':
        inT = start;
        break;
      case 'a:br':
        if (para !== null) para += ' ';
        break;
      case 'p:pic':
        if (start) pics++;
        break;
      case 'c:chart':
        if (t.open) charts++;
        break;
      case 'dgm:relIds':
        if (t.open) diagrams++;
        break;
    }
  }
  return { shapes, tables, pics, charts, diagrams, hidden };
}

async function inspectPptx(zip: JSZip): Promise<string> {
  const presXml = (await zip.file('ppt/presentation.xml')?.async('string')) ?? '';
  const presRels = await rels(zip, 'ppt/presentation.xml');
  const order: string[] = [];
  let size = '';
  for (const t of scan(presXml)) {
    if (!t.tag || !t.open) continue;
    if (t.name === 'p:sldId') {
      const rel = presRels.get(attr(t.attrs, 'r:id') ?? '');
      if (rel) order.push(rel.target);
    } else if (t.name === 'p:sldSz') {
      const cx = Number(attr(t.attrs, 'cx')) / 914400;
      const cy = Number(attr(t.attrs, 'cy')) / 914400;
      if (cx > 0 && cy > 0) {
        const r = cx / cy;
        size = `，页面 ${cx.toFixed(2)}×${cy.toFixed(2)} 英寸（${Math.abs(r - 16 / 9) < 0.02 ? '16:9' : Math.abs(r - 4 / 3) < 0.02 ? '4:3' : `${r.toFixed(2)}:1`}）`;
      }
    }
  }
  const out: string[] = [`演示文稿：${order.length} 页${size}`];
  for (let i = 0; i < order.length; i++) {
    const s = readSlide((await zip.file(order[i])?.async('string')) ?? '');
    const title = s.shapes.find((x) => x.role === '标题')?.paras.join(' ');
    out.push(`第 ${i + 1} 页${title ? `「${clip(title, 40)}」` : ''}${s.hidden ? '（隐藏，放映时跳过）' : ''}`);
    for (const sh of s.shapes) {
      if (sh.role === '页脚') continue;
      const lines = sh.paras.map(oneLine).filter(Boolean);
      if (lines.length) out.push(`  ${sh.role}：${clip(lines.join(' ／ '), 400)}`);
    }
    for (const tb of s.tables) {
      const cols = Math.max(0, ...tb.map((r) => r.length));
      out.push(`  表格（${tb.length} 行 ${cols} 列）：${clip(tb.map((r) => r.join(' | ')).join(' ／ '), 600)}`);
    }
    const extras = [s.charts ? `图表 ${s.charts} 个` : '', s.pics ? `图片 ${s.pics} 张` : '', s.diagrams ? `SmartArt ${s.diagrams} 个` : ''].filter(Boolean);
    if (extras.length) out.push(`  ${extras.join('，')}`);
    const notesRel = [...(await rels(zip, order[i])).values()].find((r) => r.type.endsWith('/notesSlide'));
    if (notesRel) {
      const notes = readSlide((await zip.file(notesRel.target)?.async('string')) ?? '')
        .shapes.filter((x) => x.role === '正文')
        .flatMap((x) => x.paras)
        .map(oneLine)
        .filter(Boolean)
        .join(' ');
      if (notes) out.push(`  备注：${clip(notes, 300)}`);
    }
  }
  return out.join('\n');
}

// ------------------------------------------------------------------ docx

/** 样式编号 → 标题级别（0 = 不是标题）。WPS 存的样式编号是数字，要看样式名或大纲级别 */
async function headingLevels(zip: JSZip): Promise<Map<string, number>> {
  const xml = (await zip.file('word/styles.xml')?.async('string')) ?? '';
  const out = new Map<string, number>();
  let id = '';
  let level = 0;
  for (const t of scan(xml)) {
    if (!t.tag) continue;
    if (t.name === 'w:style') {
      if (t.open && !t.close) {
        id = attr(t.attrs, 'w:styleId') ?? '';
        level = 0;
      } else if (id) {
        if (level) out.set(id, level);
        id = '';
      }
    } else if (id && t.open && t.name === 'w:name') {
      const name = (attr(t.attrs, 'w:val') ?? '').toLowerCase();
      const m = /^(?:heading|标题)\s*(\d)$/.exec(name);
      if (m) level = Number(m[1]);
      else if (name === 'title' || name === '标题') level = level || 1;
    } else if (id && t.open && t.name === 'w:outlineLvl') {
      const v = Number(attr(t.attrs, 'w:val'));
      if (Number.isFinite(v) && v >= 0 && v < 9) level = level || v + 1;
    }
  }
  return out;
}

async function inspectDocx(zip: JSZip): Promise<string> {
  const xml = await zip.file('word/document.xml')?.async('string');
  if (!xml) throw new Error('这不是能读的 docx：里面没有 word/document.xml');
  const levels = await headingLevels(zip);
  const out: string[] = [];
  // 文本框里的段落套在段落里（w:txbxContent）：用栈，外层段落的字不丢
  const stack: Array<{ text: string; level: number; list: boolean; images: number }> = [];
  let inT = false;
  let tableDepth = 0;
  let table: string[][] | null = null;
  let row: string[] | null = null;
  let cell: string[] | null = null;
  let images = 0;
  let paragraphs = 0;
  let tables = 0;
  for (const t of scan(xml)) {
    const para = stack.length ? stack[stack.length - 1] : null;
    if (!t.tag) {
      if (inT && para) para.text += t.text;
      continue;
    }
    const start = t.open && !t.close;
    const end = !t.open || t.close;
    switch (t.name) {
      case 'w:tbl':
        if (start) {
          tableDepth++;
          if (tableDepth === 1) table = [];
        } else if (end) {
          if (tableDepth === 1 && table) {
            tables++;
            const cols = Math.max(0, ...table.map((r) => r.length));
            out.push(`[表格 ${table.length} 行 ${cols} 列]`);
            for (const r of table.slice(0, 60)) out.push(`| ${r.map((c) => clip(c, 80)).join(' | ')} |`);
            if (table.length > 60) out.push(`……还有 ${table.length - 60} 行`);
            table = null;
          }
          tableDepth = Math.max(0, tableDepth - 1);
        }
        break;
      case 'w:tr':
        if (tableDepth === 1 && start) row = [];
        else if (tableDepth === 1 && end && row && table) {
          table.push(row);
          row = null;
        }
        break;
      case 'w:tc':
        if (tableDepth === 1 && start) cell = [];
        else if (tableDepth === 1 && end && cell && row) {
          row.push(oneLine(cell.join(' ')));
          cell = null;
        }
        break;
      case 'w:p':
        if (start) stack.push({ text: '', level: 0, list: false, images: 0 });
        else if (end && para) {
          stack.pop();
          const text = para.text.trim();
          if (cell) {
            if (text) cell.push(text);
          } else if (text || para.images) {
            paragraphs++;
            const pic = para.images ? `[图片${para.images > 1 ? ` ×${para.images}` : ''}]` : '';
            out.push(para.level ? `${'#'.repeat(Math.min(6, para.level))} ${text}` : para.list ? `- ${text}${pic}` : `${text}${pic}`);
          }
        }
        break;
      case 'w:pStyle':
        if (para && t.open) para.level = levels.get(attr(t.attrs, 'w:val') ?? '') ?? 0;
        break;
      case 'w:outlineLvl':
        if (para && t.open && !para.level) {
          const v = Number(attr(t.attrs, 'w:val'));
          if (Number.isFinite(v) && v >= 0 && v < 9) para.level = v + 1;
        }
        break;
      case 'w:numPr':
        if (para && t.open) para.list = true;
        break;
      case 'w:t':
        inT = start;
        break;
      case 'w:tab':
        if (para && t.open && t.close) para.text += '\t';
        break;
      case 'w:br':
      case 'w:cr':
        if (para) para.text += ' ';
        break;
      case 'w:drawing':
      case 'w:pict':
        if (start && para) {
          para.images++;
          images++;
        }
        break;
    }
  }
  const head = `文字文档：${paragraphs} 段，${tables} 个表格${images ? `，${images} 张图片` : ''}`;
  return [head, ...out].join('\n');
}

// ------------------------------------------------------------------ xlsx

function colName(n: number): string {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value as unknown;
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('formula' in o || 'sharedFormula' in o) {
      const f = String(o.formula ?? o.sharedFormula ?? '');
      const r = o.result;
      const shown = r === undefined || r === null ? '' : typeof r === 'object' ? ((r as { error?: string }).error ?? JSON.stringify(r)) : r instanceof Date ? r.toISOString().slice(0, 10) : String(r);
      return `=${f}${shown !== '' ? ` → ${shown}` : ''}`;
    }
    if (v instanceof Date) return v.toISOString().replace(/T00:00:00\.000Z$/, '').replace(/\.000Z$/, 'Z');
    if (Array.isArray(o.richText)) return (o.richText as Array<{ text?: string }>).map((x) => x.text ?? '').join('');
    if (typeof o.text === 'string') return o.text;
    if (typeof o.error === 'string') return o.error;
    return JSON.stringify(v);
  }
  return String(v);
}

async function inspectXlsx(file: string, opts: InspectOptions): Promise<string> {
  const buf = readFileSync(file);
  // exceljs 另存时会丢的东西：先报出来，模型就知道改这种文件要换办法
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  const lost = [
    names.some((n) => n.startsWith('xl/charts/')) ? '图表' : '',
    names.some((n) => n.startsWith('xl/pivotTables/')) ? '数据透视表' : '',
    names.some((n) => n.startsWith('xl/slicers/') || n.startsWith('xl/timelines/')) ? '切片器' : '',
    names.some((n) => /vbaProject\.bin$/.test(n)) ? '宏' : '',
    names.some((n) => n.startsWith('xl/drawings/') && !n.includes('_rels')) && !names.some((n) => n.startsWith('xl/charts/')) ? '形状或批注框' : '',
  ].filter(Boolean);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const limit = Math.max(1, Math.min(500, Math.floor(opts.rows ?? 40)));
  const sheets = wb.worksheets.filter((ws) => !opts.sheet || ws.name === opts.sheet);
  if (opts.sheet && sheets.length === 0) throw new Error(`没有叫「${opts.sheet}」的表，有：${wb.worksheets.map((w) => w.name).join('、')}`);
  const out: string[] = [`表格：${wb.worksheets.length} 张表（${wb.worksheets.map((w) => `${w.name}${w.state !== 'visible' ? '（隐藏）' : ''}`).join('、')}）`];
  if (lost.length) out.push(`注意：这个工作簿里有${lost.join('、')}。exceljs 读进来再另存会把它们丢掉；要改这种文件，只改单元格时可以用 jszip 改 XML，或者用 Excel / WPS 的 COM 脚本，并且另存为新文件。`);
  for (const ws of sheets) {
    const rows = ws.actualRowCount;
    const cols = ws.actualColumnCount;
    const lastRow = ws.rowCount;
    const lastCol = ws.columnCount;
    const merges = ((ws as unknown as { model?: { merges?: string[] } }).model?.merges ?? []).length;
    out.push('');
    out.push(`【${ws.name}】${lastRow && lastCol ? `A1:${colName(lastCol)}${lastRow}` : '空表'}（有内容的 ${rows} 行、${cols} 列${merges ? `，合并单元格 ${merges} 处` : ''}${ws.views?.[0]?.state === 'frozen' ? '，冻结了窗格' : ''}）`);
    let shown = 0;
    for (let r = 1; r <= lastRow && shown < limit; r++) {
      const row = ws.getRow(r);
      if (!row.hasValues) continue;
      const cells: string[] = [];
      for (let c = 1; c <= lastCol; c++) cells.push(clip(cellText(row.getCell(c)), 60));
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      out.push(`${r}: ${cells.join(' | ')}`);
      shown++;
    }
    if (rows > shown) out.push(`……还有 ${rows - shown} 行有内容（rows 参数可以多列一些，sheet 参数只看一张表）`);
  }
  return out.join('\n');
}

// ------------------------------------------------------------------ 入口

export async function inspectOffice(file: string, opts: InspectOptions = {}): Promise<string> {
  const size = statSync(file).size;
  if (size > MAX_FILE) throw new Error(`文件太大了（${Math.round(size / 1024 / 1024)} MB），inspect 最多读 80 MB`);
  const ext = path.extname(file).toLowerCase();
  let text: string;
  if (['.csv', '.tsv', '.txt', '.md'].includes(ext)) text = readFileSync(file, 'utf8');
  else if (['.xlsx', '.xlsm', '.xltx'].includes(ext)) text = await inspectXlsx(file, opts);
  else {
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(readFileSync(file));
    } catch {
      throw new Error(`${path.basename(file)} 不是 Office 的 zip 格式（可能是老的 doc / ppt，或者文件坏了）：用 render 看，或者用 inspect 读 PDF`);
    }
    text = ['.pptx', '.pptm', '.potx', '.ppsx'].includes(ext) ? await inspectPptx(zip) : await inspectDocx(zip);
  }
  return paginate(text, opts);
}

function paginate(text: string, opts: InspectOptions): string {
  const max = Math.max(1000, Math.min(60_000, Math.floor(opts.maxChars ?? 15_000)));
  const from = Math.max(0, Math.floor(opts.offset ?? 0));
  if (from === 0 && text.length <= max) return text;
  const part = text.slice(from, from + max);
  const end = from + part.length;
  return `${part}\n……（这是第 ${from + 1}～${end} 字，共 ${text.length} 字${end < text.length ? `；接着看用 offset=${end}` : ''}）`;
}

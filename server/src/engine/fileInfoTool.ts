// 看文件信息：列出文件夹里的文件和子文件夹，带大小、修改时间、创建时间；也能看单独一个文件。只看不改，不用审批。
// 为什么要它：pi 自带的 ls 只列名字，带队的班头又没有命令行。用户要看文件的时间、大小时，班头就去打开资源管理器一张张截图
// （2026-12-29 用户反馈：看一个文件夹里文件的创建时间，一条命令就够了，它却去操作界面）。有了这个工具，各个角色都不用为这种事操控电脑。
// 应用数据目录（密钥、设置）由会话的 secret guard 拦着，和 read / ls 一样。给模型看的文字不翻译。
import { readdir, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export interface FileInfoCtx {
  /** 相对路径按这个目录算（任务的工作目录） */
  workDir: () => string;
}

export const FILE_INFO_SORTS = ['name', 'modified', 'created', 'size'] as const;
type Sort = (typeof FILE_INFO_SORTS)[number];
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
/** 连子文件夹一起列时最多看多少项（再多就停，结果里说一声） */
const MAX_SCAN = 20_000;
/** 连子文件夹一起列时不进去的目录：东西多、和用户要看的文件无关 */
const SKIP_DIRS = new Set(['node_modules', '.git']);
const STAT_BATCH = 64;

interface Entry {
  rel: string;
  dir: boolean;
  size: number;
  mtime: number;
  birth: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 本机时间 2026-12-29 14:03:07 */
export function localTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 本机时区：UTC+08:00 */
export function utcOffset(at = new Date()): string {
  const m = -at.getTimezoneOffset();
  const sign = m >= 0 ? '+' : '-';
  const a = Math.abs(m);
  return `UTC${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** 文件名通配：* 任意个字，? 一个字，不分大小写 */
function matcher(pattern: string): (name: string) => boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return (name) => re.test(name);
}

function resolvePath(raw: unknown, workDir: string): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '.') return workDir;
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(1));
  return path.resolve(workDir, s);
}

const toEntry = (rel: string, st: Stats): Entry => ({ rel, dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs, birth: st.birthtimeMs });

const COMPARE: Record<Sort, (a: Entry, b: Entry) => number> = {
  name: (a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.rel.toLowerCase().localeCompare(b.rel.toLowerCase())),
  modified: (a, b) => b.mtime - a.mtime,
  created: (a, b) => b.birth - a.birth,
  size: (a, b) => b.size - a.size,
};
const SORT_TEXT: Record<Sort, string> = { name: '按名字', modified: '按修改时间，新的在前', created: '按创建时间，新的在前', size: '按大小，大的在前' };

const DESCRIPTION = `看文件和文件夹的信息：列出文件夹里的文件和子文件夹，带大小、修改时间、创建时间（本机时间）；path 是文件就只看这一个。只看不改，不用审批。
- 用户问「这个文件夹里有哪些文件」「文件是什么时候建的 / 改的」「哪个文件最大」「今天下载了哪些文件」，用它，不要打开资源管理器截图看。
- sort 排序：modified（修改时间）、created（创建时间）、size（大小）都是新的 / 大的在前；不写按名字。
- recursive=true 连子文件夹里的文件一起列（跳过 node_modules、.git），常和 sort=modified 一起找最近改过的文件；match 按文件名筛，如 *.xlsx、报价*。
- 看文件内容用 read；Word、Excel、PPT、PDF 的内容用 office。`;

export function createFileInfoTool(ctx: FileInfoCtx) {
  return defineTool({
    name: 'file_info',
    label: '看文件信息',
    description: DESCRIPTION,
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: '文件夹或文件：绝对路径，或者相对工作目录的路径；~ 是用户目录（例如 ~/Downloads）。不写就是工作目录' })),
      sort: Type.Optional(Type.Union(FILE_INFO_SORTS.map((s) => Type.Literal(s)), { description: 'name（默认）/ modified / created / size；时间和大小都是新的、大的在前' })),
      limit: Type.Optional(Type.Number({ description: `最多列多少项，默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}` })),
      recursive: Type.Optional(Type.Boolean({ description: '连子文件夹里的文件一起列（只列文件，跳过 node_modules、.git）' })),
      match: Type.Optional(Type.String({ description: '只列名字对得上的，* 任意个字，? 一个字，例如 *.xlsx' })),
    }),
    execute: async (_id, params, signal) => {
      const p = params as { path?: string; sort?: string; limit?: number; recursive?: boolean; match?: string };
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });
      const target = resolvePath(p.path, ctx.workDir());
      const sort: Sort = (FILE_INFO_SORTS as readonly string[]).includes(String(p.sort)) ? (p.sort as Sort) : 'name';
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(p.limit) || DEFAULT_LIMIT)));
      const zone = `时间是本机时间（${utcOffset()}）`;
      let top: Stats;
      try {
        top = await stat(target);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        return fail(code === 'ENOENT' ? `找不到 ${target}` : code === 'EPERM' || code === 'EACCES' ? `没有权限看 ${target}` : `看不了 ${target}：${(e as Error).message}`);
      }
      if (!top.isDirectory()) {
        const lines = [
          target,
          `大小：${formatSize(top.size)}（${top.size.toLocaleString('en-US')} 字节）`,
          `修改时间：${localTime(top.mtimeMs)}`,
          `创建时间：${localTime(top.birthtimeMs)}`,
          zone,
        ];
        return { content: [{ type: 'text' as const, text: lines.join('\n') }], details: {} };
      }

      const accept = p.match?.trim() ? matcher(p.match.trim()) : () => true;
      const entries: Entry[] = [];
      let skipped = 0;
      let scanned = 0;
      let capped = false;
      const skippedDirs = new Set<string>();
      // 广度优先：先列浅的，项数到上限就停
      const queue: string[] = [''];
      while (queue.length && !capped) {
        if (signal?.aborted) return fail('被中止了');
        const relDir = queue.shift() as string;
        let names: string[];
        try {
          names = await readdir(path.join(target, relDir));
        } catch {
          skipped++;
          continue;
        }
        for (let i = 0; i < names.length; i += STAT_BATCH) {
          const batch = names.slice(i, i + STAT_BATCH);
          const stats = await Promise.all(batch.map((n) => stat(path.join(target, relDir, n)).catch(() => null)));
          batch.forEach((n, k) => {
            const st = stats[k];
            const rel = relDir ? path.join(relDir, n) : n;
            if (!st) {
              skipped++;
              return;
            }
            scanned++;
            if (st.isDirectory()) {
              if (p.recursive) {
                if (SKIP_DIRS.has(n)) skippedDirs.add(n);
                else queue.push(rel);
                return;
              }
            }
            if (accept(n)) entries.push(toEntry(rel, st));
          });
          if (scanned >= MAX_SCAN) {
            capped = true;
            break;
          }
        }
      }
      entries.sort(COMPARE[sort]);
      const files = entries.filter((e) => !e.dir).length;
      const dirs = entries.length - files;
      const shown = entries.slice(0, limit);
      const head = `${target}：${p.recursive ? `连子文件夹一共 ${files} 个文件` : `${files} 个文件、${dirs} 个文件夹`}${p.match?.trim() ? `（名字对得上 ${p.match.trim()} 的）` : ''}，${SORT_TEXT[sort]}。${zone}。`;
      if (!entries.length) return { content: [{ type: 'text' as const, text: `${head}\n（没有${p.match?.trim() ? '对得上的' : ''}文件）` }], details: {} };
      const rows = shown.map((e) => `${e.dir ? `${e.rel}${path.sep}` : e.rel} | ${e.dir ? '文件夹' : formatSize(e.size)} | ${localTime(e.mtime)} | ${localTime(e.birth)}`);
      const notes: string[] = [];
      if (entries.length > shown.length) notes.push(`只列了前 ${shown.length} 项，一共 ${entries.length} 项；要看更多就加大 limit，或者用 match、sort 缩小范围`);
      if (capped) notes.push(`项太多，只看了前 ${MAX_SCAN} 项`);
      if (skippedDirs.size) notes.push(`没进 ${[...skippedDirs].join('、')} 文件夹`);
      if (skipped) notes.push(`${skipped} 项没权限看或者读不出来，没列`);
      const text = [head, '名字 | 大小 | 修改时间 | 创建时间', ...rows, ...(notes.length ? ['', `（${notes.join('；')}）`] : [])].join('\n');
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

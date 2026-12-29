import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFileInfoTool, formatSize, localTime, utcOffset } from '../src/engine/fileInfoTool.js';

/**
 * 看文件信息（file_info）：带队的班头没有命令行，pi 自带的 ls 只列名字。用户要看文件的时间、大小时，
 * 以前班头就去资源管理器截图（2026-12-29 用户反馈）。这里核对它列得对、排得对、说得清楚。
 */
type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const run = (tool: unknown, params: Record<string, unknown>): Promise<Result> => {
  const exec = (tool as { execute: (...a: unknown[]) => Promise<Result> }).execute;
  return exec.call(tool, 'c1', params, undefined, undefined, undefined);
};
const textOf = (r: Result) => r.content.map((c) => c.text ?? '').join('');
const TIME = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;

describe('file_info：文件的大小、修改时间、创建时间', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cb-fileinfo-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const put = (rel: string, bytes: number, when: Date) => {
    const f = path.join(dir, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, 'x'.repeat(bytes));
    utimesSync(f, when, when);
    return f;
  };
  put('交付/说明书.docx', 5, new Date(2026, 0, 2, 3, 4, 5));
  put('交付/报价.xlsx', 3000, new Date(2026, 11, 28, 15, 57, 3));
  put('交付/图片/封面.png', 10, new Date(2026, 5, 1, 8, 0, 0));
  put('交付/node_modules/x.png', 1, new Date(2026, 11, 29, 9, 0, 0));
  // 文件夹的修改时间是往里放文件的那一刻：改成更早，按时间排时不挡在前面
  for (const d of ['交付/图片', '交付/node_modules']) utimesSync(path.join(dir, d), new Date(2025, 0, 1), new Date(2025, 0, 1));
  const tool = createFileInfoTool({ workDir: () => dir });

  it('列文件夹：每项写大小、修改时间、创建时间，文件夹在前；说明是本机时间、哪个时区', async () => {
    const r = await run(tool, { path: '交付' });
    expect(r.isError).toBeFalsy();
    const lines = textOf(r).split('\n');
    expect(lines[0]).toBe(`${path.join(dir, '交付')}：2 个文件、2 个文件夹，按名字。时间是本机时间（${utcOffset()}）。`);
    expect(lines[1]).toBe('名字 | 大小 | 修改时间 | 创建时间');
    // 文件夹排在文件前面（中文和英文名字谁先，跟系统的排序规则走）
    expect(lines.slice(2, 4).map((l) => l.split(' | ')[0]).sort()).toEqual([`node_modules${path.sep}`, `图片${path.sep}`]);
    expect(lines.find((l) => l.startsWith('node_modules'))).toMatch(/^node_modules[\\/] \| 文件夹 \| 2025-01-01 00:00:00 \| /);
    expect(lines.find((l) => l.startsWith('说明书.docx'))).toMatch(new RegExp(`^说明书\\.docx \\| 5 B \\| 2026-01-02 03:04:05 \\| ${TIME.source}$`));
    expect(lines.find((l) => l.startsWith('报价.xlsx'))).toMatch(new RegExp(`^报价\\.xlsx \\| 2\\.9 KB \\| 2026-12-28 15:57:03 \\| ${TIME.source}$`));
  });

  it('按修改时间、大小排（新的、大的在前）；limit 截断时说一共多少项、怎么看更多', async () => {
    const byTime = textOf(await run(tool, { path: path.join(dir, '交付'), sort: 'modified' })).split('\n');
    expect(byTime[0]).toContain('按修改时间，新的在前');
    expect(byTime[2].startsWith('报价.xlsx')).toBe(true);
    const bySize = textOf(await run(tool, { path: path.join(dir, '交付'), sort: 'size', limit: 1 })).split('\n');
    expect(bySize[2].startsWith('报价.xlsx')).toBe(true);
    expect(bySize).toHaveLength(5);
    expect(bySize[4]).toBe('（只列了前 1 项，一共 4 项；要看更多就加大 limit，或者用 match、sort 缩小范围）');
  });

  it('recursive 连子文件夹里的文件一起列（不进 node_modules），match 按文件名筛', async () => {
    const r = textOf(await run(tool, { path: '交付', recursive: true, match: '*.png' }));
    expect(r).toContain('连子文件夹一共 1 个文件（名字对得上 *.png 的）');
    expect(r).toContain(`${path.join('图片', '封面.png')} | 10 B | 2026-06-01 08:00:00 |`);
    expect(r).not.toContain('x.png');
    expect(r).toContain('没进 node_modules 文件夹');
    const none = textOf(await run(tool, { path: '交付', match: '*.pdf' }));
    expect(none).toContain('（没有对得上的文件）');
  });

  it('单个文件：大小（带字节数）、修改时间、创建时间', async () => {
    const r = textOf(await run(tool, { path: path.join(dir, '交付', '报价.xlsx') }));
    expect(r.split('\n')).toEqual([
      path.join(dir, '交付', '报价.xlsx'),
      '大小：2.9 KB（3,000 字节）',
      '修改时间：2026-12-28 15:57:03',
      expect.stringMatching(new RegExp(`^创建时间：${TIME.source}$`)),
      `时间是本机时间（${utcOffset()}）`,
    ]);
  });

  it('找不到就说找不到；不写 path 就是工作目录', async () => {
    const missing = await run(tool, { path: '没有这个' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe(`找不到 ${path.join(dir, '没有这个')}`);
    expect(textOf(await run(tool, {}))).toContain(`${dir}：0 个文件、1 个文件夹`);
  });

  it('小工具：大小、本机时间、时区的写法', () => {
    expect([formatSize(0), formatSize(1023), formatSize(1536), formatSize(5 * 1024 * 1024)]).toEqual(['0 B', '1023 B', '1.5 KB', '5.0 MB']);
    expect(localTime(new Date(2026, 11, 29, 9, 5, 7).getTime())).toBe('2026-12-29 09:05:07');
    expect(localTime(0)).toBe('-');
    expect(utcOffset(new Date())).toMatch(/^UTC[+-]\d{2}:\d{2}$/);
  });
});

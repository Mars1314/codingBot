import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { supervisorToolsFor } from '../src/engine/taskRunner.js';
import { DEFAULT_SETTINGS, validateTaskMode } from '../src/storage/settingsStore.js';
import { normalizeTask } from '../src/storage/taskStore.js';
import type { TaskRecord } from '../src/types.js';

/**
 * 两种干活模式。
 *
 * 用户的原话：「可给班头写的相关能力，但是它不能啥都自己来——不然我不如让主模型自己干了，
 * 何必让它带队？不就是为了保证质量的同时，还得保留性价比吗？」
 *
 * 所以规则必须是明确的、程序强制的：
 * - 带队（crew）：班头不动手改文件，只出方案、派工、按 diff 验收；
 * - 单干（solo）：班头自己带全套工具做完，但验收闸门一个都不少。
 */
describe('班头的工具按模式分配（程序强制，不靠自觉）', () => {
  it('带队：能派工，不能自己改文件（改文件交给工人，这是性价比的来源）', () => {
    const tools = supervisorToolsFor('crew');
    expect(tools).toContain('dispatch_worker');
    expect(tools).not.toContain('edit');
    expect(tools).not.toContain('write');
    expect(tools).toContain('run_check');
    expect(tools).toContain('inspect_page');
    expect(tools).toContain('review_delivery');
  });

  it('单干：能自己改、自己跑，但不能再派工', () => {
    const tools = supervisorToolsFor('solo');
    expect(tools).toContain('edit');
    expect(tools).toContain('write');
    expect(tools).toContain('bash');
    expect(tools).not.toContain('dispatch_worker');
  });

  it('单干的验收闸门照旧：run_check / inspect_page / review_delivery 一个都不少', () => {
    const tools = supervisorToolsFor('solo');
    for (const t of ['run_check', 'inspect_page', 'review_delivery']) expect(tools).toContain(t);
  });

  it('没写模式（老任务）：一律按带队处理', () => {
    expect(supervisorToolsFor(undefined)).toEqual(supervisorToolsFor('crew'));
  });

  it('各个角色都能看文件的大小和时间（file_info）：带队的班头没有命令行，没有它就会去开资源管理器截图', () => {
    expect(supervisorToolsFor('crew')).toContain('file_info');
    expect(supervisorToolsFor('crew')).not.toContain('bash');
    expect(supervisorToolsFor('solo')).toContain('file_info');
    // 工人的白名单没导出：核对源码（白名单写漏不会编译报错，只会在运行时「模型没有这个工具」）
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/engine/taskRunner.ts'), 'utf8');
    expect(src.match(/const WORKER_TOOLS = \[([^\]]*)\]/)?.[1]).toContain("'file_info'");
    expect(src).toContain('createFileInfoTool({ workDir: () => t.workDir })');
  });
});

describe('模式的读写与校验', () => {
  it('只认 crew / solo', () => {
    expect(validateTaskMode('crew')).toBe('crew');
    expect(validateTaskMode('solo')).toBe('solo');
    for (const bad of ['Crew', 'solo2', '', null, 1, undefined]) {
      expect(() => validateTaskMode(bad)).toThrow();
    }
  });

  it('默认带队（小活想要快，自己切单干）', () => {
    expect(DEFAULT_SETTINGS.mode).toBe('crew');
  });

  it('老任务没有 mode 字段：读出来按带队，不丢历史任务', () => {
    const old = { id: 't_oldtask', title: 'x' } as unknown as TaskRecord;
    expect(normalizeTask(old).mode).toBe('crew');
  });

  it('存的是 solo 就读出 solo', () => {
    const t = { id: 't_solotask', title: 'x', mode: 'solo' } as unknown as TaskRecord;
    expect(normalizeTask(t).mode).toBe('solo');
  });
});

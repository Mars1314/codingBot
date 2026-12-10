import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendNote,
  ensureIgnored,
  ensureProjectNotes,
  listTools,
  notesPath,
  notesSection,
  NOTES_PROMPT_LIMIT,
  readProjectNotes,
  sessionNote,
  toolsDir,
} from '../src/storage/projectNotes.js';

/**
 * 项目笔记：一个项目一份，存在项目里，只在本机。
 *
 * 用户的原话：「在一个项目里面，最好有个文件存每个会话的记录、重要信息，
 * 这样其他会话在这个项目上就能知道之前干了啥、这个项目什么情况、有哪些经验，
 * 就不需要每次都遍历查一下项目。」
 */

describe('项目笔记：建、读、写、不进 git', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(path.join(os.tmpdir(), 'cb-notes-'));
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('第一次用就建好骨架，并把 .maban/ 写进 .gitignore（只存本地）', async () => {
    await ensureProjectNotes(project);
    const text = readFileSync(notesPath(project), 'utf8');
    expect(text).toContain('# 项目笔记');
    for (const section of ['## 项目概况', '## 关键决策', '## 踩过的坑', '## 会话纪要']) {
      expect(text).toContain(section);
    }
    const gi = readFileSync(path.join(project, '.gitignore'), 'utf8');
    expect(gi).toContain('.maban/');
  });

  it('重复调用不会把 .gitignore 写两遍，也不清空笔记', async () => {
    await ensureProjectNotes(project);
    await appendNote(project, 'decision', '这个项目的检查命令是 npm test -w server');
    await ensureProjectNotes(project);
    await ensureProjectNotes(project);
    const gi = readFileSync(path.join(project, '.gitignore'), 'utf8');
    expect(gi.split(/\r?\n/).filter((l) => l.trim() === '.maban/')).toHaveLength(1);
    expect(readFileSync(notesPath(project), 'utf8')).toContain('npm test -w server');
  });

  it('不动别人已有的 .gitignore 内容', async () => {
    writeFileSync(path.join(project, '.gitignore'), 'node_modules\ndist', 'utf8');
    await ensureIgnored(project);
    const gi = readFileSync(path.join(project, '.gitignore'), 'utf8');
    expect(gi).toContain('node_modules');
    expect(gi).toContain('dist');
    expect(gi).toContain('.maban/');
  });

  it('是 git 仓库就写 .git/info/exclude：用户的 git status 保持干净，不动被跟踪的文件', async () => {
    mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
    await ensureProjectNotes(project);
    expect(existsSync(path.join(project, '.gitignore')), '不应该去改用户的 .gitignore').toBe(false);
    const exclude = readFileSync(path.join(project, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('.maban/');
    // 再跑一次不会重复写
    await ensureIgnored(project);
    expect(
      readFileSync(path.join(project, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/).filter((l) => l.trim() === '.maban/'),
    ).toHaveLength(1);
  });

  it('已经忽略过 .maban（带不带斜杠）就再加', async () => {
    writeFileSync(path.join(project, '.gitignore'), 'node_modules\n.maban\n', 'utf8');
    await ensureIgnored(project);
    const gi = readFileSync(path.join(project, '.gitignore'), 'utf8');
    expect(gi.split(/\r?\n/).filter((l) => l.trim().startsWith('.maban'))).toHaveLength(1);
  });

  it('写进对应的小节，不会串到别的节里', async () => {
    await ensureProjectNotes(project);
    await appendNote(project, 'decision', '状态管理用 useContext + useReducer，不引第三方库');
    await appendNote(project, 'pitfall', 'worktree 里跑 npm i 会重建 node_modules，很慢；优先复用主仓库的');
    await appendNote(project, 'session', '2026-01-01 10:00 · 加了保存按钮');

    const text = readFileSync(notesPath(project), 'utf8');
    const at = (title: string) => text.indexOf(title);
    const decision = at('## 关键决策');
    const pitfall = at('## 踩过的坑');
    const session = at('## 会话纪要');
    expect(decision).toBeGreaterThan(-1);
    expect(text.indexOf('useContext + useReducer')).toBeGreaterThan(decision);
    expect(text.indexOf('useContext + useReducer')).toBeLessThan(pitfall);
    expect(text.indexOf('worktree 里跑 npm i')).toBeGreaterThan(pitfall);
    expect(text.indexOf('worktree 里跑 npm i')).toBeLessThan(session);
    expect(text.indexOf('加了保存按钮')).toBeGreaterThan(session);
  });

  it('多个任务同时追加纪要不会互相覆盖', async () => {
    await ensureProjectNotes(project);
    await Promise.all(Array.from({ length: 10 }, (_, i) => appendNote(project, 'session', `第${i}条`)));
    const text = readFileSync(notesPath(project), 'utf8');
    for (let i = 0; i < 10; i++) expect(text).toContain(`第${i}条`);
  });

  it('没有笔记时什么都不注入；太长会截断并说明', async () => {
    expect(notesSection('')).toBe('');
    const long = 'x'.repeat(NOTES_PROMPT_LIMIT + 500);
    const injected = notesSection(long);
    expect(injected).toContain('## 这个项目的笔记');
    expect(injected).toContain('已截断');
    expect(injected.length).toBeLessThan(long.length + 200);
  });

  it('会话纪要只留最近 6 次，踩过的坑照旧完整保留', async () => {
    await ensureProjectNotes(project);
    await appendNote(project, 'pitfall', '坑的开头：worktree 里跑 npm i 会重建 node_modules\n坑的结尾：优先复用主仓库的');
    for (let i = 1; i <= 10; i++) {
      await appendNote(project, 'session', `### 2026-01-01 10:00 · 第${i}次任务\n- 需求：需求${i}\n- 结果：完成`);
    }

    const injected = notesSection(await readProjectNotes(project));
    expect(injected).toContain('第10次任务');
    expect(injected).not.toContain('第1次任务');
    expect(injected).toContain('第5次任务');
    expect(injected).not.toContain('第4次任务');
    expect(injected).toContain('只列最近 6 次');
    expect(injected).toContain('坑的开头：worktree 里跑 npm i 会重建 node_modules');
    expect(injected).toContain('坑的结尾：优先复用主仓库的');
  });

  it('工具箱只列脚本文件：说明取第一行注释，README 和子目录不算', async () => {
    const dir = toolsDir(project);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'fetch.py'),
      '#!/usr/bin/env python\n# 抓 PRD 页面导出数据：python fetch.py <url>\nprint(1)\n',
      'utf8',
    );
    writeFileSync(path.join(dir, 'diff.js'), '// 对比两份 json\nconsole.log(1);\n', 'utf8');
    writeFileSync(path.join(dir, 'README.md'), '# 工具说明\n', 'utf8');
    mkdirSync(path.join(dir, 'sub'), { recursive: true });

    const tools = await listTools(project);
    expect(tools.map((t) => t.file)).toEqual(['diff.js', 'fetch.py']);
    expect(tools.find((t) => t.file === 'fetch.py')?.summary).toBe('抓 PRD 页面导出数据：python fetch.py <url>');
    expect(tools.find((t) => t.file === 'diff.js')?.summary).toBe('对比两份 json');
  });

  it('工具箱清单和空目录提示都写进系统提示', () => {
    const notes = '## 项目概况\n\nNode + TypeScript\n';
    const withTools = notesSection(notes, {
      tools: [{ file: 'fetch.py', summary: '抓 PRD 页面导出数据' }],
      toolsPath: 'C:/p/.maban/tools',
    });
    expect(withTools).toContain('项目工具箱');
    expect(withTools).toContain('fetch.py：抓 PRD 页面导出数据');

    const empty = notesSection(notes, { tools: [], toolsPath: 'C:/p/.maban/tools' });
    expect(empty).toContain('还没有');
    expect(empty).toContain('C:/p/.maban/tools');
  });

  it('收工纪要含需求、结果、真实改动、没做完的事', () => {
    const note = sessionNote({
      at: new Date('2026-01-02T03:04:00Z'),
      title: '给设置页加保存按钮',
      demand: '在设置页底部加一个保存按钮，点了保存配置',
      status: '完成',
      changes: '3 个文件：M web/src/a.tsx (+12/-2)',
      verdict: '交付审查通过',
      openSteps: ['补窄屏样式'],
    });
    expect(note).toContain('给设置页加保存按钮');
    expect(note).toContain('需求：在设置页底部加一个保存按钮');
    expect(note).toContain('结果：完成');
    expect(note).toContain('改动：3 个文件');
    expect(note).toContain('验收：交付审查通过');
    expect(note).toContain('没做完：补窄屏样式');
  });
});

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withLock } from './jsonFile.js';

/**
 * 项目笔记：一个项目一份，存在项目里，所有会话共享。
 *
 * 用户的原话：「在一个项目里面，最好有个创建一个文件用来存每个会话的记录啥的，
 * 重要的信息啥的应该都存进去，这样其他会话在这个项目上就能知道之前干了啥，
 * 这个项目的情况啥的，还有相关经验，不需要每次都遍历查一下项目。」
 *
 * 设计取舍：
 * - 落在 <项目根>/.maban/NOTES.md：不在任务 worktree 里，所以所有会话立刻共享，
 *   也不会把笔记混进「这个任务改了什么」的 diff。
 * - 只在本地（用户选定）：创建时自动把 .maban/ 写进项目 .gitignore，不污染仓库。
 * - 四段固定结构，程序按段写入；模型也可以主动记一条（note_project 工具）。
 */
export const NOTES_DIR = '.maban';
export const NOTES_FILE = 'NOTES.md';

/** 注入系统提示时的上限：笔记再长也不能把上下文吃掉 */
export const NOTES_PROMPT_LIMIT = 4000;

export type NoteSection = 'decision' | 'pitfall' | 'session';

const SECTION_TITLE: Record<NoteSection, string> = {
  decision: '关键决策',
  pitfall: '踩过的坑',
  session: '会话纪要',
};

export function notesPath(projectPath: string): string {
  return path.join(projectPath, NOTES_DIR, NOTES_FILE);
}

const SKELETON = `# 项目笔记（码班自动维护，只在本机，不进 git）

> 这里记的是「这个项目是什么样、以前怎么干的、踩过哪些坑」。
> 新会话开工前先读这一页，不用再从头遍历整个项目。

## 项目概况

（技术栈、启动/检查命令、目录约定。可随时补充。）

## 关键决策

## 踩过的坑

## 会话纪要
`;

/** 建好 .maban/NOTES.md（不存在才建），并把 .maban/ 写进 .gitignore */
export async function ensureProjectNotes(projectPath: string): Promise<string> {
  const dir = path.join(projectPath, NOTES_DIR);
  const file = notesPath(projectPath);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.access(file);
  } catch {
    await fs.writeFile(file, SKELETON, 'utf8');
  }
  await ensureIgnored(projectPath);
  return file;
}

/**
 * 让 .maban/ 不进 git（用户选的是「只存本地」）。
 *
 * 优先写 .git/info/exclude：这是本地忽略，不会让用户的 `git status` 变脏，
 * 也不会改动他们仓库里任何被跟踪的文件——只在没有 git 仓库时才退回写 .gitignore。
 */
export async function ensureIgnored(projectPath: string): Promise<void> {
  const target = (await gitExcludeFile(projectPath)) ?? path.join(projectPath, '.gitignore');
  let text = '';
  try {
    text = await fs.readFile(target, 'utf8');
  } catch {
    // 文件不存在就建一个只含这一条的
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const covered = lines.some((l) => l === '.maban' || l === '.maban/' || l === '/.maban' || l === '/.maban/');
  if (covered) return;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const prefix = text && !text.endsWith('\n') ? `${text}\n` : text;
  await fs.writeFile(target, `${prefix}.maban/\n`, 'utf8');
}

/** 找出这个仓库的 .git/info/exclude（worktree 的 .git 是文件，要按 gitdir 解析）；不是仓库返回 null */
async function gitExcludeFile(projectPath: string): Promise<string | null> {
  const dotGit = path.join(projectPath, '.git');
  let gitDir: string;
  try {
    const st = await fs.stat(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else {
      const raw = await fs.readFile(dotGit, 'utf8');
      const m = raw.match(/^gitdir:\s*(.+)$/m);
      if (!m) return null;
      gitDir = path.resolve(projectPath, m[1].trim());
    }
  } catch {
    return null;
  }
  return path.join(gitDir, 'info', 'exclude');
}

export async function readProjectNotes(projectPath: string): Promise<string> {
  try {
    return await fs.readFile(notesPath(projectPath), 'utf8');
  } catch {
    return '';
  }
}

/**
 * 往某一节里追加一条。
 * 写法：在该节标题后插到下一节标题之前；找不到这一节就补在文件末尾。
 * 这样「会话纪要」永远是按时间顺序往下长，而「决策/坑」也不会把纪要挤散。
 *
 * 同一个项目可能有多个任务同时收工：整个读-改-写放进 withLock，
 * 否则两边各自读到同一份旧内容，后写的会把先写的纪要给盖掉。
 */
export async function appendNote(projectPath: string, section: NoteSection, text: string): Promise<void> {
  const key = notesKey(projectPath);
  await withLock(key, () => appendNoteLocked(projectPath, section, text));
}

/** 笔记文件的锁 key：同一份文件（Windows 上大小写不敏感）串行 */
function notesKey(projectPath: string): string {
  const abs = path.resolve(notesPath(projectPath));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

async function appendNoteLocked(projectPath: string, section: NoteSection, text: string): Promise<void> {
  await ensureProjectNotes(projectPath);
  const file = notesPath(projectPath);
  const body = text.trim();
  if (!body) return;
  const current = await fs.readFile(file, 'utf8');
  const title = `## ${SECTION_TITLE[section]}`;
  const entry = `${body}\n`;

  const lines = current.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === title);
  if (start === -1) {
    const joined = current.endsWith('\n') ? current : `${current}\n`;
    await fs.writeFile(file, `${joined}\n${title}\n\n${entry}`, 'utf8');
    return;
  }
  // 找下一节标题（或文件末尾）
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start + 1);
  const middle = lines.slice(start + 1, end).join('\n').replace(/\s+$/g, '');
  const after = lines.slice(end);
  const nextMiddle = middle ? `${middle}\n\n${entry}` : `\n${entry}`;
  const rebuilt = [...before, ...nextMiddle.split('\n'), ...after].join('\n');
  await fs.writeFile(file, rebuilt, 'utf8');
}

/** 给系统提示用的笔记片段（超长就截断，并说明还有多少没显示） */
export function notesSection(notes: string): string {
  const text = notes.trim();
  if (!text) return '';
  const clipped =
    text.length > NOTES_PROMPT_LIMIT
      ? `${text.slice(0, NOTES_PROMPT_LIMIT)}\n…（笔记更长，已截断；需要细节可以读 ${NOTES_DIR}/${NOTES_FILE}）`
      : text;
  return `\n\n## 这个项目的笔记（以前会话留下的，先看这个，别重复摸索）\n${clipped}`;
}

/** 收工纪要：由程序生成，不靠模型自觉 */
export function sessionNote(input: {
  at: Date;
  title: string;
  demand: string;
  status: string;
  changes: string;
  verdict?: string | null;
  openSteps?: string[];
}): string {
  const when = input.at.toISOString().replace('T', ' ').slice(0, 16);
  const parts = [`### ${when} · ${input.title}`, `- 需求：${input.demand.replace(/\s+/g, ' ').slice(0, 200)}`];
  parts.push(`- 结果：${input.status}`);
  if (input.changes) parts.push(`- 改动：${input.changes}`);
  if (input.verdict) parts.push(`- 验收：${input.verdict}`);
  if (input.openSteps && input.openSteps.length > 0) parts.push(`- 没做完：${input.openSteps.join('；')}`);
  return parts.join('\n');
}

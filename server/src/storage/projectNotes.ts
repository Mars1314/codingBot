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
/** 可复用脚本放在 <项目根>/.maban/tools：不在 worktree 里，所有任务都能看到 */
export const TOOLS_DIR = 'tools';

/** 注入系统提示时的上限：笔记再长也不能把上下文吃掉 */
export const NOTES_PROMPT_LIMIT = 10000;

/** 概况 / 决策 / 坑 三节合计超过这个长度就截断（保留每节靠后的新内容） */
const NOTES_FULL_SECTIONS_LIMIT = 6000;
/** 会话纪要只注入最近几条：更早的读文件 */
const RECENT_SESSIONS = 6;

export type NoteSection = 'decision' | 'pitfall' | 'session';

const SECTION_TITLE: Record<NoteSection, string> = {
  decision: '关键决策',
  pitfall: '踩过的坑',
  session: '会话纪要',
};

export function notesPath(projectPath: string): string {
  return path.join(projectPath, NOTES_DIR, NOTES_FILE);
}

/** 可复用脚本的共享目录 */
export function toolsDir(projectPath: string): string {
  return path.join(projectPath, NOTES_DIR, TOOLS_DIR);
}

/**
 * 工具箱清单：以前任务留下的脚本 + 每个脚本第一行注释当说明。
 * 让新任务先看有没有现成的，而不是每次从头再写一个。
 */
export async function listTools(projectPath: string): Promise<Array<{ file: string; summary: string }>> {
  const dir = toolsDir(projectPath);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const tools: Array<{ file: string; summary: string }> = [];
  for (const name of names.sort()) {
    if (tools.length >= 30) break;
    if (name === 'README.md') continue;
    const file = path.join(dir, name);
    try {
      const st = await fs.stat(file);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    tools.push({ file: name, summary: await toolSummary(file) });
  }
  return tools;
}

/** 取脚本前 2KB 的第一行注释当说明；没有就明说没写 */
async function toolSummary(file: string): Promise<string> {
  let text = '';
  try {
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(2048);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '（没写说明）';
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // shebang 是给解释器看的，不是说明
    if (line.startsWith('#!')) continue;
    const m = line.match(/^(?:\/\/|--|"""|'''|#)\s*(.*)$/);
    if (!m) continue;
    const body = m[1].replace(/\s*(?:"""|''')\s*$/, '').trim();
    return body ? body.slice(0, 120) : '（没写说明）';
  }
  return '（没写说明）';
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

async function writeTextAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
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
    await writeTextAtomic(file, `${joined}\n${title}\n\n${entry}`);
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
  await writeTextAtomic(file, rebuilt);
}

/** 给系统提示用的笔记片段：固定三节 + 最近几次会话 + 工具箱，最新的内容优先保留 */
export function notesSection(
  notes: string,
  opts?: { tools?: Array<{ file: string; summary: string }>; toolsPath?: string; includeSessions?: boolean; limit?: number },
): string {
  const text = notes.trim();
  if (!text) return '';
  const limit = opts?.limit ?? NOTES_PROMPT_LIMIT;

  const fullSections = ['项目概况', '关键决策', '踩过的坑'];
  const sessions = splitNotesSections(text);
  const kept: string[] = [];
  for (const section of sessions) {
    if (section.title === '会话纪要') continue;
    if (!fullSections.includes(section.title)) continue;
    const body = section.body.trim();
    if (body) kept.push(`## ${section.title}\n${body}`);
  }
  const sessionBody = opts?.includeSessions === false ? '' : (sessions.find((s) => s.title === '会话纪要')?.body ?? '');
  const recent = sessionBody ? splitSessions(sessionBody).slice(-RECENT_SESSIONS) : [];

  let body: string;
  if (kept.length === 0 && recent.length === 0) {
    // 不是标准结构（人工改过 / 测试数据），整段按原样保留，只做尾部截断
    body = clipTail(text, limit);
  } else {
    const parts = clipFullSections(kept);
    if (recent.length > 0) {
      parts.push(
        `## 会话纪要\n（只列最近 ${RECENT_SESSIONS} 次，更早的在 ${NOTES_DIR}/${NOTES_FILE}）\n\n${recent.join('\n\n')}`,
      );
    }
    body = parts.join('\n\n');
  }

  body = `${body}${toolboxSection(opts)}`;
  if (body.length > limit) body = clipTail(body, limit);
  return `\n\n## 这个项目的笔记（以前会话留下的，先看这个，别重复摸索）\n${body}`;
}

/** 按 `## ` 标题切节；节内正文原样保留（`### ` 不会误切） */
function splitNotesSections(notes: string): Array<{ title: string; body: string }> {
  const sections: Array<{ title: string; body: string[] }> = [];
  let current: { title: string; body: string[] } | null = null;
  for (const line of notes.split(/\r?\n/)) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      if (current) sections.push(current);
      current = { title: m[1], body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map((s) => ({ title: s.title, body: s.body.join('\n') }));
}

/** 会话纪要按 `### ` 切成一条条 */
function splitSessions(body: string): string[] {
  return body
    .split(/\r?\n(?=###\s+)/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith('### '));
}

/** 三节合计过长时，每节按均摊额度保留靠后的内容（新内容追加在末尾） */
function clipFullSections(sections: string[]): string[] {
  const total = sections.reduce((n, s) => n + s.length, 0);
  if (total <= NOTES_FULL_SECTIONS_LIMIT) return sections;
  const budget = Math.floor(NOTES_FULL_SECTIONS_LIMIT / sections.length);
  return sections.map((s) => `…（更早的内容已截断）\n${s.slice(Math.max(0, s.length - budget))}`);
}

/** 工具箱：有脚本列清单，没有就告诉模型以后往哪放 */
function toolboxSection(opts?: { tools?: Array<{ file: string; summary: string }>; toolsPath?: string }): string {
  const tools = opts?.tools ?? [];
  const toolsPath = opts?.toolsPath;
  if (tools.length === 0 && !toolsPath) return '';
  if (tools.length > 0) {
    const list = tools.map((t) => `- ${t.file}：${t.summary}`).join('\n');
    return `\n\n### 项目工具箱（${toolsPath}，以前任务留下的可复用脚本，先看这里有没有现成的，别重写）\n${list}`;
  }
  return `\n\n### 项目工具箱\n（还没有。写了能复用的脚本请放进 ${toolsPath}，第一行写一句注释说明用途和用法）`;
}

/** 保留末尾（最新的）内容，前面截断 */
function clipTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `…（更早的内容已截断；需要细节可以读 ${NOTES_DIR}/${NOTES_FILE}）\n${text.slice(text.length - limit)}`;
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

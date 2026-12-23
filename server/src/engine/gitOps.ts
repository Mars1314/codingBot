import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile, ChangesResult, TaskRecord } from '../types.js';

import { tr } from '../i18n.js';
const run = promisify(execFile);
const MAX_DIFF = 400_000;

export class GitError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly files: string[] = [],
  ) {
    super(message);
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
  return r.stdout;
}
/** 有些 git 命令用退出码 1 表示"有差异"，不能当错误 */
async function gitAllowFail(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await run('git', ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof x.code === 'number' ? x.code : 1, stdout: x.stdout ?? '', stderr: x.stderr ?? '' };
  }
}

/**
 * 项目里还没提交的改动（已跟踪文件的修改 + 没被忽略的新文件），每行形如 `M src/a.ts` / `?? notes.txt`。
 * 不是 git 仓库或还没有任何提交时返回空数组：那种情况本来就不隔离，直接在原目录里改。
 */
export async function uncommittedChanges(dir: string, max = 50): Promise<string[]> {
  if (!(await isGitRepo(dir))) return [];
  if ((await gitAllowFail(dir, ['rev-parse', '--verify', 'HEAD'])).code !== 0) return [];
  const r = await gitAllowFail(dir, ['status', '--porcelain', '--untracked-files=normal']);
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(0, max)
    .map((l) => `${l.slice(0, 2).trim()} ${l.slice(3)}`);
}

export async function isGitRepo(dir: string): Promise<boolean> {
  return (await gitAllowFail(dir, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true';
}

export async function currentBranch(dir: string): Promise<string | null> {
  const r = await gitAllowFail(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

export async function headCommit(dir: string): Promise<string | null> {
  const r = await gitAllowFail(dir, ['rev-parse', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** worktree 的根目录（任务的工作目录可能是项目子目录）；git 给的仓库内路径都相对它 */
export async function worktreeRoot(dir: string): Promise<string> {
  return (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
}

/** 任务相对开始时带来的改动：已提交 + 未提交 + 新文件 */
export async function taskChanges(task: TaskRecord): Promise<ChangesResult> {
  if (task.isolation !== 'worktree') return { available: false, reason: tr('这个任务直接在原目录里运行，没有隔离，无法单独计算它的改动。'), files: [], diff: '', truncated: false };
  const st = await fs.stat(task.workDir).catch(() => null);
  if (!st?.isDirectory()) return { available: false, reason: tr('任务的 worktree 目录已不存在。'), files: [], diff: '', truncated: false };
  const root = await worktreeRoot(task.workDir);
  const base = task.baseCommit ?? 'HEAD';

  const files = new Map<string, ChangedFile>();
  const nameStatus = await git(root, ['diff', '--name-status', '-M', base, '--']);
  for (const line of nameStatus.split('\n').filter(Boolean)) {
    const [s, ...rest] = line.split('\t');
    const p = rest[rest.length - 1];
    const status = (s[0] === 'R' ? 'R' : s[0]) as ChangedFile['status'];
    files.set(p, { path: p, status, additions: 0, deletions: 0 });
  }
  const numstat = await git(root, ['diff', '--numstat', '-M', base, '--']);
  for (const line of numstat.split('\n').filter(Boolean)) {
    const [a, d, ...rest] = line.split('\t');
    const p = rest.join('\t').replace(/^.*=> /, '').replace(/[{}]/g, '');
    const f = files.get(p) ?? [...files.values()].find((x) => x.path.endsWith(p));
    if (f) {
      f.additions = Number(a) || 0;
      f.deletions = Number(d) || 0;
    }
  }
  let diff = await git(root, ['diff', '-M', base, '--']);

  const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const p of untracked) {
    if (diff.length > MAX_DIFF) {
      files.set(p, { path: p, status: 'A', additions: 0, deletions: 0 });
      continue;
    }
    const r = await gitAllowFail(root, ['diff', '--no-index', '--', '/dev/null', p]);
    diff += r.stdout;
    const added = r.stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
    files.set(p, { path: p, status: 'A', additions: added, deletions: 0 });
  }
  const truncated = diff.length > MAX_DIFF;
  return { available: true, base, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), diff: truncated ? diff.slice(0, MAX_DIFF) : diff, truncated };
}

async function ensureIdentity(cwd: string): Promise<string[]> {
  const email = (await gitAllowFail(cwd, ['config', 'user.email'])).stdout.trim();
  const name = (await gitAllowFail(cwd, ['config', 'user.name'])).stdout.trim();
  return email && name ? [] : ['-c', `user.name=${name || 'codingBot'}`, '-c', `user.email=${email || 'codingbot@localhost'}`];
}

/**
 * 把任务分支合并回原项目当前所在的分支。
 * 原目录有未提交的已跟踪改动时拒绝；冲突时 merge --abort，保证原目录回到合并前的样子。
 */
export async function mergeTask(task: TaskRecord): Promise<{ commit: string; into: string; files: number }> {
  if (task.isolation !== 'worktree' || !task.branch) throw new GitError(tr('只有在独立 worktree 里运行的任务才能合并'));
  const project = task.projectPath;
  const into = await currentBranch(project);
  if (!into) throw new GitError(tr('原项目当前不在任何分支上（detached HEAD），请先切换到要合并进去的分支'));
  if (into === task.branch) throw new GitError(tr('原项目当前就在任务分支上，无需合并'));
  const dirty = (await git(project, ['status', '--porcelain', '--untracked-files=no'])).trim();
  if (dirty) throw new GitError(tr('原项目目录有未提交的改动，请先提交或暂存后再合并：\n{p}', { p: dirty.split('\n').slice(0, 10).join('\n') }), 409);

  // 1) 把 worktree 里的改动提交到任务分支
  const wt = await worktreeRoot(task.workDir);
  const ident = await ensureIdentity(wt);
  if ((await git(wt, ['status', '--porcelain'])).trim()) {
    await git(wt, ['add', '-A']);
    await git(wt, [...ident, 'commit', '-q', '-m', tr('codingBot：{title}', { title: task.title })]);
  }
  const ahead = Number((await git(project, ['rev-list', '--count', `${into}..${task.branch}`])).trim()) || 0;
  if (ahead === 0) throw new GitError(tr('任务分支上没有需要合并的改动'));
  const changed = (await git(project, ['diff', '--name-only', `${into}...${task.branch}`])).split('\n').filter(Boolean);

  // 2) 合并到原分支
  const identP = await ensureIdentity(project);
  const r = await gitAllowFail(project, [...identP, 'merge', '--no-ff', '-m', tr('合并 codingBot 任务：{title}', { title: task.title }), task.branch]);
  if (r.code !== 0) {
    const conflicts = (await gitAllowFail(project, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
    const merging = (await gitAllowFail(project, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
    if (merging) await gitAllowFail(project, ['merge', '--abort']);
    if (conflicts.length > 0) throw new GitError(tr('有冲突，已自动撤销本次合并，原目录没有变化。冲突文件：{conflicts}', { conflicts: conflicts.join(tr('、')) }), 409, conflicts);
    throw new GitError(tr('合并失败，原目录没有变化：{p}', { p: (r.stderr || r.stdout).trim().slice(0, 600) }), 409);
  }
  return { commit: (await git(project, ['rev-parse', 'HEAD'])).trim(), into, files: changed.length };
}

export async function projectGitInfo(dir: string): Promise<{ isGit: boolean; branch: string | null }> {
  const abs = path.resolve(dir);
  if (!(await isGitRepo(abs))) return { isGit: false, branch: null };
  return { isGit: true, branch: await currentBranch(abs) };
}

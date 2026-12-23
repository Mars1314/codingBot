import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { paths } from '../paths.js';
import type { TaskRecord } from '../types.js';

import { tr } from '../i18n.js';
const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', args, { cwd, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  return r.stdout;
}

export interface Workspace {
  workDir: string;
  isolation: 'worktree' | 'none';
  branch: string | null;
  baseCommit: string | null;
}

/**
 * isolated（默认）：git 项目建独立 worktree，从最后一次提交开始；
 * inplace：直接在原目录里改，能看到还没提交的改动，但不隔离（同一目录可以同时跑多个任务，
 * 改到同一个文件时由 FileCoordinator 协调）。
 */
export type WorkspaceChoice = 'isolated' | 'inplace';

export async function createWorkspace(taskId: string, projectPath: string, choice: WorkspaceChoice = 'isolated'): Promise<Workspace> {
  const abs = path.resolve(projectPath);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new Error(tr('项目路径不存在或不是目录：{projectPath}', { projectPath }));
  if (choice === 'inplace') return { workDir: abs, isolation: 'none', branch: null, baseCommit: null };

  let inside = false;
  try {
    inside = (await git(abs, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
  } catch {
    inside = false;
  }
  if (inside) {
    let hasCommit = true;
    try {
      await git(abs, ['rev-parse', '--verify', 'HEAD']);
    } catch {
      hasCommit = false;
    }
    if (hasCommit) {
      const prefix = (await git(abs, ['rev-parse', '--show-prefix'])).trim();
      const dir = paths.worktreeDir(taskId);
      const branch = `codingbot/${taskId}`;
      await fs.mkdir(paths.worktreesDir(), { recursive: true });
      await git(abs, ['worktree', 'add', '-b', branch, dir]);
      const workDir = prefix ? path.join(dir, prefix).replace(/[\\/]+$/, '') : dir;
      const baseCommit = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      return { workDir, isolation: 'worktree', branch, baseCommit };
    }
  }
  return { workDir: abs, isolation: 'none', branch: null, baseCommit: null };
}

/** 只有 worktree 才会删除目录；分支保留。 */
export async function removeWorkspace(task: Pick<TaskRecord, 'id' | 'isolation' | 'projectPath'>): Promise<void> {
  if (task.isolation !== 'worktree') return;
  try {
    await git(task.projectPath, ['worktree', 'remove', '--force', paths.worktreeDir(task.id)]);
  } catch {
    await fs.rm(paths.worktreeDir(task.id), { recursive: true, force: true });
    await git(task.projectPath, ['worktree', 'prune']).catch(() => undefined);
  }
}

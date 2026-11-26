import os from 'node:os';
import path from 'node:path';

/** 每次调用都读环境变量，方便测试里切换目录。 */
export function dataDir(): string {
  return process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
}

const TASK_ID_RE = /^t_[a-z0-9]{6,40}$/;

export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

function assertTaskId(id: string): string {
  if (!isValidTaskId(id)) throw new Error(`非法的任务 id: ${String(id).slice(0, 40)}`);
  return id;
}

export const paths = {
  settingsFile: () => path.join(dataDir(), 'settings.json'),
  secretsFile: () => path.join(dataDir(), 'secrets.json'),
  piAgentDir: () => path.join(dataDir(), 'pi-agent'),
  tasksDir: () => path.join(dataDir(), 'tasks'),
  taskDir: (id: string) => path.join(dataDir(), 'tasks', assertTaskId(id)),
  taskFile: (id: string) => path.join(paths.taskDir(id), 'task.json'),
  eventsFile: (id: string) => path.join(paths.taskDir(id), 'events.jsonl'),
  supervisorSessionsDir: (id: string) => path.join(paths.taskDir(id), 'sessions', 'supervisor'),
  workerSessionsDir: (id: string) => path.join(paths.taskDir(id), 'sessions', 'workers'),
  worktreesDir: () => path.join(dataDir(), 'worktrees'),
  worktreeDir: (id: string) => path.join(dataDir(), 'worktrees', assertTaskId(id)),
};

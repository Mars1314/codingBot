import os from 'node:os';
import path from 'node:path';

import { tr } from './i18n.js';
/** 每次调用都读环境变量，方便测试里切换目录。 */
export function dataDir(): string {
  return process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
}

const TASK_ID_RE = /^t_[a-z0-9]{6,40}$/;
/** 附件 id：a_ + 时间戳36进制 + 随机。凡是从 URL 或请求体来的 id 都先过这个正则，防路径穿越。 */
const ATTACHMENT_ID_RE = /^a_[a-z0-9]{6,40}$/;

export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

export function isValidAttachmentId(id: unknown): id is string {
  return typeof id === 'string' && ATTACHMENT_ID_RE.test(id);
}

function assertTaskId(id: string): string {
  if (!isValidTaskId(id)) throw new Error(tr('非法的任务 id: {p}', { p: String(id).slice(0, 40) }));
  return id;
}

function assertAttachmentId(id: string): string {
  if (!isValidAttachmentId(id)) throw new Error(tr('非法的附件 id: {p}', { p: String(id).slice(0, 40) }));
  return id;
}

export const paths = {
  settingsFile: () => path.join(dataDir(), 'settings.json'),
  secretsFile: () => path.join(dataDir(), 'secrets.json'),
  serverFile: () => path.join(dataDir(), 'server.json'),
  piAgentDir: () => path.join(dataDir(), 'pi-agent'),
  tasksDir: () => path.join(dataDir(), 'tasks'),
  taskDir: (id: string) => path.join(dataDir(), 'tasks', assertTaskId(id)),
  taskFile: (id: string) => path.join(paths.taskDir(id), 'task.json'),
  eventsFile: (id: string) => path.join(paths.taskDir(id), 'events.jsonl'),
  /** 变更记录（每个工单完成追加一行） */
  changesFile: (id: string) => path.join(paths.taskDir(id), 'changes.jsonl'),
  supervisorSessionsDir: (id: string) => path.join(paths.taskDir(id), 'sessions', 'supervisor'),
  workerSessionsDir: (id: string) => path.join(paths.taskDir(id), 'sessions', 'workers'),
  /** 任务附件目录。永远在数据目录下，不写进用户的项目目录。 */
  attachmentsDir: (id: string) => path.join(paths.taskDir(id), 'attachments'),
  attachmentBlob: (taskId: string, attId: string) => path.join(paths.taskDir(taskId), 'attachments', assertAttachmentId(attId)),
  /** 浏览器 upload 交给网页的附件副本（按原来的文件名），跟着任务目录一起删 */
  browserUploadsDir: (id: string) => path.join(paths.taskDir(id), 'browser-uploads'),
  /** 定时任务 */
  jobsFile: () => path.join(dataDir(), 'jobs.json'),
  /** 主动建议（还没处理的）和用户说过「不用」的 */
  suggestionsFile: () => path.join(dataDir(), 'suggestions.json'),
  /** 上传暂存目录，超过 24 小时清理 */
  stagingDir: () => path.join(dataDir(), 'attachments-staging'),
  worktreesDir: () => path.join(dataDir(), 'worktrees'),
  worktreeDir: (id: string) => path.join(dataDir(), 'worktrees', assertTaskId(id)),
};

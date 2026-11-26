import { promises as fs } from 'node:fs';
import { isValidTaskId, paths } from '../paths.js';
import type { StoredEvent, TaskRecord } from '../types.js';
import { appendLine, readJson, withLock, writeJsonAtomic } from './jsonFile.js';

export class TaskStore {
  async create(task: TaskRecord): Promise<void> {
    await this.save(task);
  }

  async save(task: TaskRecord): Promise<void> {
    const file = paths.taskFile(task.id);
    const snapshot = JSON.parse(JSON.stringify(task)) as TaskRecord;
    await withLock(file, () => writeJsonAtomic(file, snapshot));
  }

  async get(id: string): Promise<TaskRecord | null> {
    if (!isValidTaskId(id)) return null;
    return readJson<TaskRecord | null>(paths.taskFile(id), null);
  }

  async list(): Promise<TaskRecord[]> {
    let names: string[];
    try {
      names = await fs.readdir(paths.tasksDir());
    } catch {
      return [];
    }
    const out: TaskRecord[] = [];
    for (const n of names) {
      if (!isValidTaskId(n)) continue;
      try {
        const t = await this.get(n);
        if (t) out.push(t);
      } catch {
        /* 单个任务文件损坏不影响其它任务 */
      }
    }
    return out;
  }

  /** 事件按任务串行追加，调用方负责保证 seq 递增。 */
  async appendEvent(ev: StoredEvent): Promise<void> {
    const file = paths.eventsFile(ev.taskId);
    await withLock(file, () => appendLine(file, JSON.stringify(ev)));
  }

  async readEvents(taskId: string, sinceSeq = 0): Promise<StoredEvent[]> {
    if (!isValidTaskId(taskId)) return [];
    let text: string;
    try {
      text = await fs.readFile(paths.eventsFile(taskId), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: StoredEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as StoredEvent;
        if (ev.seq > sinceSeq) out.push(ev);
      } catch {
        /* 进程中途退出可能留下半行，跳过 */
      }
    }
    return out;
  }

  async lastSeq(taskId: string): Promise<number> {
    const all = await this.readEvents(taskId, 0);
    return all.length === 0 ? 0 : all[all.length - 1].seq;
  }

  async delete(taskId: string): Promise<void> {
    await fs.rm(paths.taskDir(taskId), { recursive: true, force: true });
  }
}

import { promises as fs } from 'node:fs';
import { isValidTaskId, paths } from '../paths.js';
import type { ChangeRecord, StoredEvent, TaskRecord } from '../types.js';
import { appendLine, appendLines, readJson, withLock, writeJsonAtomic } from './jsonFile.js';

import { tr } from '../i18n.js';
/** 第一轮保存的任务文件没有这些字段，读取时补上默认值 */
export function normalizeTask(raw: TaskRecord): TaskRecord {
  const t = raw as Partial<TaskRecord> & TaskRecord;
  return {
    ...t,
    pinned: t.pinned ?? false,
    archived: t.archived ?? false,
    titleEdited: t.titleEdited ?? false,
    unread: t.unread ?? false,
    permissionMode: t.permissionMode ?? 'full', // 第一轮的任务实际就是"完全访问"
    baseCommit: t.baseCommit ?? null,
    // 老任务没有这个字段：默认按带队处理（当时只有这一种模式）
    mode: t.mode === 'solo' ? 'solo' : 'crew',
    mergedAt: t.mergedAt ?? null,
    mergeCommit: t.mergeCommit ?? null,
    // 不在这里改写 status：转成 idle 由 TaskRunner.restore 统一处理，它还要负责把悬空审批收尾
    status: t.status,
  };
}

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
    const t = await readJson<TaskRecord | null>(paths.taskFile(id), null);
    return t ? normalizeTask(t) : null;
  }

  async list(): Promise<TaskRecord[]> {
    let names: string[];
    try {
      names = await fs.readdir(paths.tasksDir());
    } catch {
      return [];
    }
    const ids = names.filter((n) => isValidTaskId(n));
    const results = await Promise.all(
      ids.map(async (n) => {
        try {
          return await this.get(n);
        } catch {
          return null;
        }
      }),
    );
    return results.filter((t): t is TaskRecord => t !== null);
  }

  /** 事件按任务串行追加，调用方负责保证 seq 递增。 */
  async appendEvent(ev: StoredEvent): Promise<void> {
    const file = paths.eventsFile(ev.taskId);
    await withLock(file, () => appendLine(file, JSON.stringify(ev)));
  }

  /** 批量追加事件，减少高频流式写盘的系统调用次数。 */
  async appendEvents(evs: StoredEvent[]): Promise<void> {
    if (evs.length === 0) return;
    const file = paths.eventsFile(evs[0].taskId);
    await withLock(file, () => appendLines(file, evs.map((e) => JSON.stringify(e))));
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
    if (!isValidTaskId(taskId)) return 0;
    const file = paths.eventsFile(taskId);
    let fh: fs.FileHandle | null = null;
    try {
      fh = await fs.open(file, 'r');
      const st = await fh.stat();
      if (st.size === 0) return 0;
      const chunkSize = Math.min(st.size, 64 * 1024);
      const buf = Buffer.alloc(chunkSize);
      await fh.read(buf, 0, chunkSize, st.size - chunkSize);
      const lines = buf.toString('utf8').split('\n');
      // 若不是从文件头开始读，首行可能被截断
      const start = st.size > chunkSize ? 1 : 0;
      for (let i = lines.length - 1; i >= start; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as StoredEvent;
          if (typeof ev.seq === 'number') return ev.seq;
        } catch {
          /* 跳过半行 */
        }
      }
      // 兜底：如果最后 64KB 都是坏行，退回全量扫描
      if (st.size > chunkSize) {
        const all = await this.readEvents(taskId, 0);
        return all.length === 0 ? 0 : all[all.length - 1].seq;
      }
      return 0;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw e;
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }

  /** 追加一条变更记录（每个工单做完一条） */
  async appendChange(taskId: string, rec: ChangeRecord): Promise<void> {
    if (!isValidTaskId(taskId)) throw new Error(tr('非法的任务 id: {p}', { p: String(taskId).slice(0, 40) }));
    const file = paths.changesFile(taskId);
    await withLock(file, () => appendLine(file, JSON.stringify(rec)));
  }

  /** 读变更记录，最新的在后；limit 限制返回条数（取最后 N 条） */
  async readChanges(taskId: string, limit = 50): Promise<ChangeRecord[]> {
    if (!isValidTaskId(taskId)) return [];
    let text: string;
    try {
      text = await fs.readFile(paths.changesFile(taskId), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: ChangeRecord[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as ChangeRecord);
      } catch {
        /* 跳过半行 */
      }
    }
    return limit > 0 ? out.slice(-limit) : out;
  }

  async delete(taskId: string): Promise<void> {
    await fs.rm(paths.taskDir(taskId), { recursive: true, force: true });
  }
}

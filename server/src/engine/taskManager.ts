import { isValidTaskId } from '../paths.js';
import { projectKey } from '../storage/projectStore.js';
import type { ModelRef, PermissionMode, TaskMode, TaskRecord } from '../types.js';
import { TaskRunner } from './taskRunner.js';
import type { RunnerDeps } from './taskRunner.js';
import { WorkerPool } from './workerPool.js';
import { FileCoordinator } from './fileCoord.js';
import { removeWorkspace } from './workspace.js';
import type { WorkspaceChoice } from './workspace.js';

export type ManagerDeps = Omit<RunnerDeps, 'coord'> & { coord?: FileCoordinator };

/** 管理所有任务。每个任务一个独立的 TaskRunner，彼此不共享可变状态。 */
export class TaskManager {
  private runners = new Map<string, TaskRunner>();
  private readonly deps: RunnerDeps;

  constructor(deps: ManagerDeps) {
    // 协调器的 id 可能是「任务#工单」（同一任务里的工人各自一个参与者），路由时只取任务 id
    const coord = deps.coord ?? new FileCoordinator((id, ev) => void this.runners.get(id.split('#')[0])?.notifyCoord(ev));
    this.deps = { ...deps, coord, workerPool: deps.workerPool ?? new WorkerPool(deps.getSettings) };
  }

  async init(): Promise<void> {
    for (const t of await this.deps.store.list()) {
      this.runners.set(t.id, await TaskRunner.restore(this.deps, t));
    }
  }

  list(): TaskRecord[] {
    return [...this.runners.values()].map((r) => r.task).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): TaskRunner | undefined {
    return isValidTaskId(id) ? this.runners.get(id) : undefined;
  }

  async create(input: {
    prompt: string;
    projectPath: string;
    supervisor: ModelRef;
    worker: ModelRef;
    permissionMode?: PermissionMode;
    attachmentIds?: string[];
    mode?: TaskMode;
    workspace?: WorkspaceChoice;
    external?: boolean;
    /** 不是用户发的（定时任务到点建的任务） */
    auto?: boolean;
  }): Promise<TaskRunner> {
    const runner = await TaskRunner.create(this.deps, { ...input, permissionMode: input.permissionMode ?? 'auto-edit' });
    this.runners.set(runner.task.id, runner);
    try {
      if (input.external) await runner.initExternal(input.prompt);
      else await runner.send(input.prompt, input.attachmentIds ?? [], { auto: input.auto === true });
    } catch (e) {
      this.runners.delete(runner.task.id);
      await this.deps.store.delete(runner.task.id);
      await removeWorkspace(runner.task).catch(() => undefined);
      throw e;
    }
    return runner;
  }

  /** 设置里改了会影响工具列表的开关（操控电脑）：所有任务下一轮重建会话 */
  toolsChanged(): void {
    for (const r of this.runners.values()) r.markMemoryDirty();
  }
  /** 项目记忆改了，让这个项目下的任务在下一轮带上新内容 */
  memoryChanged(projectPath: string): void {
    const k = projectKey(projectPath);
    for (const r of this.runners.values()) if (projectKey(r.task.projectPath) === k) r.markMemoryDirty();
  }

  async remove(id: string, removeWorktree: boolean): Promise<boolean> {
    const runner = this.get(id);
    if (!runner) return false;
    await runner.abort();
    await runner.whenIdle();
    runner.dispose();
    this.runners.delete(id);
    this.deps.coord.forget(id);
    // 这个任务下每张工单在协调器里都是一个独立参与者，一并清掉
    for (const r of runner.task.workerRuns) this.deps.coord.forget(`${id}#${r.id}`);
    try {
      if (removeWorktree) await removeWorkspace(runner.task);
    } finally {
      await this.deps.store.delete(id);
    }
    return true;
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.runners.values()].map((r) => r.abort()));
    for (const r of this.runners.values()) r.dispose();
  }
}

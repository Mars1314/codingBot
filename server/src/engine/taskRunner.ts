import { existsSync } from 'node:fs';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { paths } from '../paths.js';
import type { TaskStore } from '../storage/taskStore.js';
import type { ModelRef, Settings, StoredEvent, TaskRecord, TaskStatus, UiEvent, WorkerRun } from '../types.js';
import { makeDispatchWorker } from './dispatchWorker.js';
import type { EventHub } from './eventHub.js';
import type { ModelService } from './modelService.js';
import { assistantText, lastAssistantError, makeLoader, makeSettingsManager } from './pi.js';
import type { PiSession } from './pi.js';
import { SUPERVISOR_PROMPT, WORKER_PROMPT } from './prompts.js';
import { makeRunCheck } from './runCheck.js';
import { SchedulerCancelled } from './scheduler.js';
import type { Scheduler } from './scheduler.js';
import { createWorkspace } from './workspace.js';

/** 非 git 目录没有隔离，同一个目录同时只允许一个运行中的任务。 */
export class DirLocks {
  private held = new Map<string, string>();
  tryAcquire(dir: string, taskId: string): boolean {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    const cur = this.held.get(key);
    if (cur && cur !== taskId) return false;
    this.held.set(key, taskId);
    return true;
  }
  release(dir: string, taskId: string): void {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (this.held.get(key) === taskId) this.held.delete(key);
  }
}

export interface RunnerDeps {
  store: TaskStore;
  models: ModelService;
  scheduler: Scheduler;
  hub: EventHub;
  dirLocks: DirLocks;
  getSettings: () => Settings;
}

const SUPERVISOR_TOOLS = ['read', 'grep', 'find', 'ls', 'dispatch_worker', 'run_check'];
const WORKER_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const ABORT_WAIT_MS = 15000;

export function newTaskId(): string {
  return `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export class TaskRunner {
  private seq: number;
  private session: PiSession | null = null;
  private currentWorker: PiSession | null = null;
  private current: Promise<void> | null = null;
  private evChain: Promise<void> = Promise.resolve();
  private aborting = false;
  private readonly piSettings = makeSettingsManager();

  private constructor(
    private readonly deps: RunnerDeps,
    public readonly task: TaskRecord,
    lastSeq: number,
  ) {
    this.seq = lastSeq;
  }

  /** 创建任务目录和记录，但不开始运行。调用方随后调用 send(prompt)。 */
  static async create(
    deps: RunnerDeps,
    input: { prompt: string; projectPath: string; supervisor: ModelRef; worker: ModelRef },
  ): Promise<TaskRunner> {
    deps.models.getUsableModel(input.supervisor, '主模型');
    deps.models.getUsableModel(input.worker, '打工模型');
    const id = newTaskId();
    const ws = await createWorkspace(id, input.projectPath);
    const now = Date.now();
    const task: TaskRecord = {
      id,
      title: input.prompt.replace(/\s+/g, ' ').trim().slice(0, 40) || '新任务',
      projectPath: input.projectPath,
      workDir: ws.workDir,
      isolation: ws.isolation,
      branch: ws.branch,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      models: { supervisor: { ...input.supervisor }, worker: { ...input.worker } },
      cost: { supervisor: 0, worker: 0 },
      supervisorSessionFile: null,
      workerRuns: [],
    };
    await deps.store.create(task);
    return new TaskRunner(deps, task, 0);
  }

  /** 应用重启后恢复。上次没跑完的任务改记为 idle，会话文件仍在，再发消息即可续上。 */
  static async restore(deps: RunnerDeps, task: TaskRecord): Promise<TaskRunner> {
    const runner = new TaskRunner(deps, task, await deps.store.lastSeq(task.id));
    if (task.status === 'queued' || task.status === 'running') await runner.setStatus('idle');
    return runner;
  }

  get status(): TaskStatus {
    return this.task.status;
  }

  isBusy(): boolean {
    return this.current !== null;
  }

  async whenIdle(): Promise<void> {
    while (this.current) await this.current;
  }

  /** 空闲时开始新一轮；运行中则作为插话送给主模型。 */
  async send(text: string): Promise<void> {
    const t = this.task;
    if (this.current) {
      if (t.status === 'queued' || !this.session) throw new Error('任务正在排队或启动，暂时不能发送消息');
      await this.emit({ t: 'user', text });
      await this.session.steer(text);
      return;
    }
    if (t.isolation === 'none' && !this.deps.dirLocks.tryAcquire(t.workDir, t.id)) {
      throw new Error('该目录不是 git 仓库，没有隔离，同一目录同时只能运行一个任务');
    }
    this.current = this.run(text).finally(() => {
      this.current = null;
    });
  }

  async abort(): Promise<void> {
    if (!this.current) return;
    this.aborting = true;
    this.deps.scheduler.cancel(this.task.id);
    // 双保险：主会话中止会通过 signal 级联到打工会话，这里再直接停一次
    await Promise.allSettled([this.currentWorker?.abort(), this.session?.abort()]);
    await Promise.race([this.current.catch(() => undefined), new Promise((r) => setTimeout(r, ABORT_WAIT_MS))]);
    for (const r of this.task.workerRuns) {
      if (r.status === 'running') {
        r.status = 'aborted';
        r.endedAt ??= Date.now();
        await this.emit({ t: 'worker_run', run: { ...r } });
      }
    }
    this.aborting = false;
    await this.setStatus('aborted');
  }

  /** 只更新任务的模型快照；主模型在下一轮开始时生效，打工模型在下一次派工时生效。 */
  async setModels(patch: { supervisor?: ModelRef; worker?: ModelRef }): Promise<void> {
    if (patch.supervisor) this.deps.models.getUsableModel(patch.supervisor, '主模型');
    if (patch.worker) this.deps.models.getUsableModel(patch.worker, '打工模型');
    if (patch.supervisor) this.task.models.supervisor = { ...patch.supervisor };
    if (patch.worker) this.task.models.worker = { ...patch.worker };
    await this.save();
  }

  dispose(): void {
    try {
      this.session?.dispose();
    } catch {
      /* ignore */
    }
    try {
      this.currentWorker?.dispose();
    } catch {
      /* ignore */
    }
    this.session = null;
  }

  // ---------------------------------------------------------------- 内部

  private async run(text: string): Promise<void> {
    const id = this.task.id;
    this.aborting = false;
    try {
      await this.emit({ t: 'user', text });
      await this.deps.scheduler.acquire(id, () => void this.setStatus('queued'));
      if (this.aborting) throw new SchedulerCancelled();
      await this.setStatus('running');
      const session = await this.ensureSession();
      await this.applyModel(session);
      await session.prompt(text);
      if (this.aborting) return;
      const err = lastAssistantError(session);
      if (err) {
        await this.emit({ t: 'error', message: err });
        await this.setStatus('error');
      } else {
        await this.setStatus('idle');
      }
    } catch (e) {
      if (this.aborting || e instanceof SchedulerCancelled) return;
      await this.emit({ t: 'error', message: e instanceof Error ? e.message : String(e) });
      await this.setStatus('error').catch(() => undefined);
    } finally {
      this.deps.scheduler.release(id);
      this.deps.dirLocks.release(this.task.workDir, id);
    }
  }

  private async ensureSession(): Promise<PiSession> {
    if (this.session) return this.session;
    const t = this.task;
    const ref = t.models.supervisor;
    const model = this.deps.models.getUsableModel(ref, '主模型');
    const file = t.supervisorSessionFile;
    const sessionManager =
      file && existsSync(file)
        ? SessionManager.open(file, undefined, t.workDir)
        : SessionManager.create(t.workDir, paths.supervisorSessionsDir(t.id));

    const dispatch = makeDispatchWorker({
      runCount: () => t.workerRuns.length,
      maxRuns: () => this.deps.getSettings().maxWorkerRunsPerTask,
      createWorkerSession: (title) => this.createWorkerSession(title),
      onRunUpdate: (run) => void this.updateRun(run),
      onEvent: (e) => void this.emit(e),
      addWorkerCost: (usd) => void this.addCost('worker', usd),
      onWorkerSession: (s) => {
        this.currentWorker = s;
      },
    });
    const runCheck = makeRunCheck({
      workDir: () => t.workDir,
      settings: () => {
        const s = this.deps.getSettings();
        return { checkCommand: s.checkCommand, checkTimeoutSec: s.checkTimeoutSec };
      },
      onEvent: (e) => void this.emit(e),
    });

    const { session } = await createAgentSession({
      cwd: t.workDir,
      agentDir: paths.piAgentDir(),
      modelRuntime: this.deps.models.runtime,
      model,
      thinkingLevel: ref.thinkingLevel,
      tools: SUPERVISOR_TOOLS,
      customTools: [dispatch, runCheck] as never,
      resourceLoader: await makeLoader(t.workDir, this.piSettings, SUPERVISOR_PROMPT),
      settingsManager: this.piSettings,
      sessionManager,
    });
    this.session = session;
    session.subscribe((e) => {
      switch (e.type) {
        case 'message_update':
          if (e.assistantMessageEvent.type === 'text_delta') {
            void this.emit({ t: 'assistant_delta', scope: 'supervisor', delta: e.assistantMessageEvent.delta });
          }
          break;
        case 'message_end':
          if (e.message.role === 'assistant') {
            void this.emit({ t: 'assistant_end', scope: 'supervisor', text: assistantText(e.message) });
            const usd = (e.message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total ?? 0;
            void this.addCost('supervisor', usd);
          }
          break;
        case 'tool_execution_start':
          void this.emit({ t: 'tool_start', scope: 'supervisor', name: e.toolName, args: e.args });
          break;
        case 'tool_execution_end':
          void this.emit({ t: 'tool_end', scope: 'supervisor', name: e.toolName, isError: !!e.isError });
          break;
      }
    });
    if ((session.sessionFile ?? null) !== t.supervisorSessionFile) {
      t.supervisorSessionFile = session.sessionFile ?? null;
      await this.save();
    }
    return session;
  }

  private async applyModel(session: PiSession): Promise<void> {
    const ref = this.task.models.supervisor;
    const model = this.deps.models.getUsableModel(ref, '主模型');
    if (session.model?.provider !== model.provider || session.model?.id !== model.id) await session.setModel(model);
    if (session.thinkingLevel !== ref.thinkingLevel) session.setThinkingLevel(ref.thinkingLevel);
  }

  private async createWorkerSession(_title: string): Promise<PiSession> {
    const t = this.task;
    const ref = t.models.worker;
    const model = this.deps.models.getUsableModel(ref, '打工模型');
    const { session } = await createAgentSession({
      cwd: t.workDir,
      agentDir: paths.piAgentDir(),
      modelRuntime: this.deps.models.runtime,
      model,
      thinkingLevel: ref.thinkingLevel,
      tools: WORKER_TOOLS,
      resourceLoader: await makeLoader(t.workDir, this.piSettings, WORKER_PROMPT),
      settingsManager: this.piSettings,
      sessionManager: SessionManager.create(t.workDir, paths.workerSessionsDir(t.id)),
    });
    return session;
  }

  private async updateRun(run: WorkerRun): Promise<void> {
    const list = this.task.workerRuns;
    const i = list.findIndex((r) => r.id === run.id);
    if (i >= 0) list[i] = run;
    else list.push(run);
    await this.save();
    await this.emit({ t: 'worker_run', run });
  }

  private async addCost(scope: 'supervisor' | 'worker', usd: number): Promise<void> {
    if (!(usd > 0)) return;
    this.task.cost[scope] += usd;
    await this.save();
    await this.emit({ t: 'cost', cost: { ...this.task.cost } });
  }

  private async setStatus(status: TaskStatus): Promise<void> {
    this.task.status = status;
    await this.save();
    await this.emit({ t: 'status', status });
  }

  private async save(): Promise<void> {
    this.task.updatedAt = Date.now();
    await this.deps.store.save(this.task);
  }

  /** seq 同步分配；落盘和推送按顺序进行，先落盘后推送。 */
  private emit(event: UiEvent): Promise<void> {
    const se: StoredEvent = { taskId: this.task.id, seq: ++this.seq, ts: Date.now(), event };
    this.evChain = this.evChain
      .then(() => this.deps.store.appendEvent(se))
      .catch(() => undefined)
      .then(() => this.deps.hub.publish(se));
    return this.evChain;
  }
}

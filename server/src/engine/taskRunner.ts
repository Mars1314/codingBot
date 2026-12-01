import { existsSync } from 'node:fs';
import path from 'node:path';
import { createAgentSession, defineTool, SessionManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { paths } from '../paths.js';
import type { MemoryStore } from '../storage/memoryStore.js';
import { memorySection } from '../storage/memoryStore.js';
import type { TaskStore } from '../storage/taskStore.js';
import type {
  ApprovalDecision,
  ApprovalInfo,
  AttachmentMeta,
  ContextUsageInfo,
  ModelRef,
  PermissionMode,
  PlanItem,
  Settings,
  StoredEvent,
  TaskMode,
  TaskRecord,
  TaskProgress,
  TaskStatus,
  UiEvent,
  WorkerRun,
} from '../types.js';
import { makeDispatchWorker } from './dispatchWorker.js';
import { describeActualChanges } from './dispatchWorker.js';
import { createBrowserTool } from './browserTool.js';
import { closePlan } from './planClose.js';
import { workerBudgetHint } from './promptsWorker.js';
import { adaptiveThinking, isAdaptiveThinkingError, modelKeyOf, normalizeThinkingPayload } from './thinkingCompat.js';
import { diagnoseError, shortReason } from './diagnose.js';
import type { EventHub } from './eventHub.js';
import { mergeTask, taskChanges } from './gitOps.js';
import { appendNote, ensureProjectNotes, notesSection, readProjectNotes, sessionNote } from '../storage/projectNotes.js';
import type { ModelService } from './modelService.js';
import { denyReason, describeToolCall, needsApproval, toolKind } from './permissions.js';
import { DEFAULT_PI_RETRY, assistantText, lastAssistantError, makeLoader, makeSettingsManager, progressMark, toolPreview } from './pi.js';
import type { InlineExtensions, PiSession } from './pi.js';
import {
  CREW_RULES,
  QUALITY_BAR,
  SUPERVISOR_MEMORY_HINT,
  SUPERVISOR_PROMPT,
  SUPERVISOR_SOLO_PROMPT,
  WORKER_PERMISSION_HINT,
  WORKER_PROMPT,
} from './prompts.js';
import { RESUME_NUDGE, limitedAdvice, makeRetryReporter, promptWithRecovery } from './resilience.js';
import { REVIEW_NUDGE, createReviewTool } from './reviewGate.js';
import { isVisualRound } from './visual.js';
import type { RecoveryPolicy, RetryReporter } from './resilience.js';
import { makeRunCheck } from './runCheck.js';
import { createPageAuditTool } from './pageAudit.js';
import { SchedulerCancelled } from './scheduler.js';
import type { Scheduler } from './scheduler.js';
import { createWorkspace } from './workspace.js';
import type { AttachmentStore } from '../storage/attachmentStore.js';
import { MAX_ATTACHMENTS_PER_MESSAGE, imageExt } from '../storage/attachmentStore.js';
import { SUPERVISOR_ATTACHMENT_HINT } from './prompts.js';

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
  memory: MemoryStore;
  attachments: AttachmentStore;
  getSettings: () => Settings;
  /** 断线自愈参数。测试里设成很小的值，避免真等 */
  recovery?: Partial<RecoveryPolicy> & { sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number };
}

export class TaskBusyError extends Error {
  constructor(message = '任务正在运行，请等它结束或先中止') {
    super(message);
  }
}

const SUPERVISOR_TOOLS = ['read', 'grep', 'find', 'ls', 'dispatch_worker', 'run_check', 'inspect_page', 'review_delivery', 'propose_memory', 'update_plan'];
/**
 * 单干模式：班头自己带全套手脚（能改文件、能跑命令），不再派工。
 * 验收三件套（run_check / inspect_page / review_delivery）照样保留——那是查质量，跟分工无关。
 */
const SUPERVISOR_SOLO_TOOLS = [
  'read',
  'bash',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
  'run_check',
  'inspect_page',
  'review_delivery',
  'propose_memory',
  'update_plan',
];
/** 打工模型：文件工具 + 内置浏览器（browser 是自定义工具，单独挂） */

/**
 * 按干活模式给班头分配工具。
 * 带队：只读 + 派工 + 验收（改文件交给工人，这是性价比的来源）；
 * 单干：全套手脚 + 验收（自己动手，不再派工）。
 */
export function supervisorToolsFor(mode: 'crew' | 'solo' | undefined): string[] {
  return mode === 'solo' ? SUPERVISOR_SOLO_TOOLS : SUPERVISOR_TOOLS;
}

/** 把工具参数压成一行，用来记「上次到底在干什么」。续跑时这条信息最值钱。 */
function briefArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  const pick = a.path ?? a.file ?? a.url ?? a.command ?? a.title ?? a.query;
  const s = typeof pick === 'string' ? pick.trim() : '';
  return s ? ` ${s.slice(0, 120)}` : '';
}

/**
 * 接力简报（纯函数，便于单测）。
 * 用户的原话：「中断了点继续，主模型就不知道上次到哪了，这个也是个问题。」
 * 所以这里把「做到哪、最后一步跑成什么、还差什么、不许重做」写死给模型看。
 */
export function composeResumeBrief(input: { title: string; progress: TaskProgress; openSteps: string[] }): string {
  const p = input.progress;
  const open = input.openSteps;
  const lines = [
    '【接力：下面是程序自动带上的上次进度，不是用户新提的需求】',
    `- 这次任务：${input.title}`,
    `- 上次停在哪：${p.orderTitle ? `工单「${p.orderTitle}」` : '还没开工单'}`,
    p.lastTool ? `- 最后一步动作：${p.lastTool}` : '',
    p.lastToolSummary ? `- 它返回了：${p.lastToolSummary.slice(0, 400)}` : '',
    p.interruptedReason ? `- 中断原因：${p.interruptedReason}` : '',
    open.length > 0 ? `- 还没做完：${open.slice(0, 8).join('；')}` : '',
    '',
    '要求：',
    '1. 先用只读工具核对现状（文件到底改成什么样了），不要凭记忆下结论。',
    '2. 上面这些里已经完成的部分，一律不许重做；尤其是已经通过检查的改动。',
    '3. 从未完成的那一步接着做，直到整件事做完、验收通过。',
    '4. 如果发现上次的做法本身有问题，先说明问题再改，不要闷头继续。',
  ];
  return lines.filter(Boolean).join('\n');
}

const WORKER_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const ABORT_WAIT_MS = 15000;
/**
 * 上游因为「思考参数格式」拒绝后的补做提示。
 * 这时用户的原始需求已经在会话里了，只补一句「接着做」，不要把需求再发一遍（会重复一轮）。
 */
const THINKING_RETRY_NUDGE =
  '上游刚以「思考参数格式不被该模型接受」拒绝了上一次请求。已经自动改成该模型认的自适应思考格式，这次会正常发出。请直接接着完成用户的需求，不要复述这句说明，也不要向用户解释上面这段。';
const MAX_TITLE = 80;
const MAX_PLAN_ITEMS = 12;
const MAX_PLAN_TEXT = 120;

export function newTaskId(): string {
  return `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

interface PendingApproval {
  info: ApprovalInfo;
  resolve: (r: { decision: ApprovalDecision; feedback?: string }) => void;
}

export class TaskRunner {
  private seq: number;
  private session: PiSession | null = null;
  private currentWorker: PiSession | null = null;
  private current: Promise<void> | null = null;
  private evChain: Promise<void> = Promise.resolve();
  private aborting = false;
  /** 系统提示或工具变了（项目记忆、干活模式）：下一轮重建会话，对话历史从会话文件恢复 */
  private sessionStale = false;
  private lastContext: ContextUsageInfo | null = null;
  /** 当前的计划快照。工单完成时据此自动推进状态，界面不必等模型再调 update_plan */
  private plan: PlanItem[] | null = null;
  /** 本轮清单是否已经收尾合上（主模型重新写清单时复位） */
  private planClosed = false;
  /**
   * 最近一次交付审查。gen = 审查当时的派工次数：
   * 之后又派了工（gen < workerRuns.length）就说明审的不是最新一版交付，要重审。
   */
  private review: { gen: number; verdict: 'pass' | 'rework' } | null = null;
  /** 班头自己动手改文件的次数（单干模式）：和工作量一起构成「工序凭据」 */
  private ownEdits = 0;

  /**
   * 「这一轮动了多少东西」的证据序号。
   * 带队模式看派工次数，单干模式看自己改了几次文件——用它判断交付审查是不是审的最新一版。
   */
  private workGen(): number {
    return this.task.workerRuns.length + this.ownEdits;
  }

  /** 进度快照的当前值（老任务没有这个字段也能用） */
  private progressSnapshot(): TaskProgress {
    const p = this.task.progress;
    return {
      orderTitle: p?.orderTitle ?? null,
      runId: p?.runId ?? null,
      lastTool: p?.lastTool ?? null,
      lastToolSummary: p?.lastToolSummary ?? null,
      lastToolAt: p?.lastToolAt ?? null,
      interruptedAt: p?.interruptedAt ?? null,
      interruptedReason: p?.interruptedReason ?? null,
      openSteps: p?.openSteps ?? [],
      updatedAt: p?.updatedAt ?? 0,
    };
  }

  /**
   * 落盘进度。为什么每次工具结束都写：进程被杀、断电、用户直接关窗口，
   * 内存里的东西全没了，而「刚才在改哪个文件、它返回了什么」正是续跑最需要的。
   * 任务 json 只有几 KB，这点写盘代价可以忽略。
   */
  private async touchProgress(patch: Partial<TaskProgress>): Promise<void> {
    this.task.progress = { ...this.progressSnapshot(), ...patch, updatedAt: Date.now() };
    await this.save().catch(() => undefined);
  }

  /** 计划里还没做完的步骤（续跑简报用） */
  private openSteps(): string[] {
    return (this.plan ?? []).filter((i) => i.status !== 'done').map((i) => i.text);
  }

  /**
   * 接力简报：点「继续」时发给模型的，不是两个字「继续」，
   * 而是「上次做到哪、最后一步工具跑成什么、还差什么」——它才有条件真的接着干。
   */
  private buildResumeBrief(): string {
    const p = this.progressSnapshot();
    const open = p.openSteps.length > 0 ? p.openSteps : this.openSteps();
    return composeResumeBrief({ title: this.task.title, progress: p, openSteps: open });
  }
  private readonly pending = new Map<string, PendingApproval>();
  /** "本任务内同类操作都允许"，任务对象存在期间有效 */
  private readonly allowedKinds = new Set<'edit' | 'bash'>();
  /** pi 自带的那层重试：默认 5 次、2 秒起、单次最长 60 秒 */
  private readonly piSettings: ReturnType<typeof makeSettingsManager>;
  /** 主模型的重试上报器：pi 自带重试和我们的续做共用，保证 recovered / gave_up 只发一次 */
  private readonly retry: RetryReporter;
  /** 本轮运行的中止信号；abort() 先触发它，退避等待会立刻结束，不会卡在睡眠里 */
  private abortCtl: AbortController | null = null;
  /**
   * 故障切换时临时顶上的主模型。只存在内存里，**不写进 task.models**：
   * 切换期间任何一次存盘（费用、进度）都不会把用户选的主模型改掉，进程中途崩溃也一样。
   */
  private supervisorOverride: ModelRef | null = null;
  /** 本轮动过的文件路径和用过的界面类工具：决定收工时要不要强制交付审查 */
  private readonly roundPaths = new Set<string>();
  private roundUsedVisualTool = false;

  /** 当前实际在用的主模型：故障切换期间是备用模型，其余时间是用户选的 */
  private supervisorRef(): ModelRef {
    return this.supervisorOverride ?? this.task.models.supervisor;
  }

  private constructor(
    private readonly deps: RunnerDeps,
    public readonly task: TaskRecord,
    lastSeq: number,
  ) {
    this.seq = lastSeq;
    const rec = deps.recovery;
    this.piSettings = makeSettingsManager({
      maxRetries: rec?.piMaxRetries ?? DEFAULT_PI_RETRY.maxRetries,
      baseDelayMs: rec?.piBaseDelayMs ?? DEFAULT_PI_RETRY.baseDelayMs,
    });
    this.retry = makeRetryReporter((e) => void this.emit(e), 'supervisor', undefined, rec?.now);
  }

  /** 创建任务目录和记录，但不开始运行。调用方随后调用 send(prompt)。 */
  static async create(
    deps: RunnerDeps,
    input: {
      prompt: string;
      projectPath: string;
      supervisor: ModelRef;
      worker: ModelRef;
      permissionMode: PermissionMode;
      /** 干活模式：带队（默认）或单干 */
      mode?: TaskMode;
    },
  ): Promise<TaskRunner> {
    deps.models.getUsableModel(input.supervisor, '班头');
    deps.models.getUsableModel(input.worker, '工人');
    const id = newTaskId();
    const ws = await createWorkspace(id, input.projectPath);
    // 工作区建好之后再去备笔记：路径非法在这里已经拦下了，不会替用户凭空建目录
    await ensureProjectNotes(input.projectPath).catch(() => undefined);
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
      pinned: false,
      archived: false,
      titleEdited: false,
      unread: false,
      permissionMode: input.permissionMode,
      baseCommit: ws.baseCommit,
      mode: input.mode ?? 'crew',
      mergedAt: null,
      mergeCommit: null,
    };
    await deps.store.create(task);
    return new TaskRunner(deps, task, 0);
  }

  /**
   * 应用重启后恢复。上次没跑完的任务记为 error 并给一条说明，用户点「继续」再发消息即可续上；
   * 不自动续跑（会在用户没注意时花钱，已决定）。已经是 idle/error/aborted/done 的任务不动。
   */
  static async restore(deps: RunnerDeps, task: TaskRecord): Promise<TaskRunner> {
    const events = await deps.store.readEvents(task.id, 0);
    const runner = new TaskRunner(deps, task, events.length ? events[events.length - 1].seq : 0);
    let lastPlan: PlanItem[] | null = null;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i].event;
      if (e.t === 'context' && !runner.lastContext) runner.lastContext = e.usage;
      if (e.t === 'plan' && !lastPlan) lastPlan = e.items;
      if (runner.lastContext && lastPlan) break;
    }
    runner.plan = lastPlan;
    // 历史遗留：任务早就结束了，清单却还挂着一个「进行中」（老版本收尾不拉清单）。
    // 恢复时补一条「合上」的清单，老任务重新打开也不会再显示「1/4 完成 + 转圈」。
    if (lastPlan) {
      const terminal = task.status === 'idle' || task.status === 'error' || task.status === 'aborted';
      if (terminal) await runner.closePlanOnEnd(task.status === 'idle' ? 'done' : 'stopped');
    }
    // 审批等待队列只存在内存里，重启后已无法被用户点了。若事件流里还有没回应的审批，
    // 补一条 deny，让它显示为"已失效"，避免出现"任务已完成 + 仍可点批准"的矛盾状态。
    const resolved = new Set(
      events.filter((e) => e.event.t === 'approval_resolved').map((e) => (e.event as Extract<UiEvent, { t: 'approval_resolved' }>).id),
    );
    for (const { event: e } of events) {
      if (e.t === 'approval_request' && !resolved.has(e.approval.id)) {
        await runner.emit({
          t: 'approval_resolved',
          id: e.approval.id,
          decision: 'deny',
          feedback: '应用重启，这条审批已失效；需要的话请重新发消息让模型再试一次',
        });
      }
    }
    const interrupted = task.status === 'queued' || task.status === 'running' || task.status === 'waiting';
    if (interrupted) {
      // 进程被杀 / 断电 / 直接关窗口：这一轮没有正常收尾，把「是怎么断的」补进进度快照，
      // 否则点「继续」时模型会以为上一轮是正常结束的。
      await runner
        .touchProgress({
          interruptedAt: Date.now(),
          interruptedReason: '应用重启，上一轮没跑到收尾',
          openSteps: runner.openSteps(),
        })
        .catch(() => undefined);
    }
    if (interrupted) {
      // 工单显示「运行中」但进程已经没了：改成 aborted，界面才不会留一个永远转圈的卡片
      for (const r of runner.task.workerRuns) {
        if (r.status !== 'running') continue;
        r.status = 'aborted';
        r.endedAt ??= Date.now();
        r.summary = '应用重启时被中断';
        await runner.emit({ t: 'worker_run', run: { ...r } });
      }
      await runner.emit({ t: 'error', message: '上次运行被中断（应用重启或崩溃），点「继续」接着做' });
      await runner.finish('error');
    }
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

  /**
   * 空闲时开始新一轮；运行中则作为插话送给主模型。
   * 附件先由调用方校验并把 id 传进来，这里负责从暂存移到任务目录、发事件、给模型组装内容。
   */
  /**
   * 点「继续」。跟普通发消息的区别：发出去的是接力简报（上次做到哪、最后一步跑成什么、
   * 还差什么），界面上只显示一行短提示。这样模型才有条件真的接着干，而不是重来一遍。
   */
  async resume(): Promise<void> {
    // 和 send() 走同一套登记：不登记的话这一轮点不了中止、还能被再发一条消息并行跑第二轮，
    // HTTP 请求也会一直挂到整轮跑完
    if (this.current) throw new TaskBusyError('这一轮还在跑，等它结束再点继续');
    const t = this.task;
    if (t.isolation === 'none' && !this.deps.dirLocks.tryAcquire(t.workDir, t.id)) {
      throw new Error('该目录不是 git 仓库，没有隔离，同一目录同时只能运行一个任务');
    }
    const where = this.progressSnapshot().orderTitle ?? this.openSteps()[0] ?? '上次的位置';
    this.current = this.run(this.buildResumeBrief(), [], { displayText: `继续（接着做：${where}）` }).finally(() => {
      this.current = null;
    });
  }

  async send(text: string, attachmentIds: string[] = []): Promise<void> {
    const t = this.task;
    const attached = attachmentIds.length > 0 ? await this.takeAttachments(attachmentIds) : [];
    if (this.current) {
      if (t.status === 'queued' || !this.session) throw new Error('任务正在排队或启动，暂时不能发送消息');
      await this.emit({ t: 'user', text, ...(attached.length > 0 ? { attachments: attached } : {}) });
      const payload = await this.attachmentPayload(attached, text);
      await this.session.steer(payload.text, payload.images);
      return;
    }
    if (t.isolation === 'none' && !this.deps.dirLocks.tryAcquire(t.workDir, t.id)) {
      throw new Error('该目录不是 git 仓库，没有隔离，同一目录同时只能运行一个任务');
    }
    this.current = this.run(text, attached).finally(() => {
      this.current = null;
    });
  }

  async abort(): Promise<void> {
    // 先抓住当前这一轮：下面的 await 期间它可能已经跑完并把 this.current 置空。
    // 没在跑就什么都不做——关应用时会对所有任务调 abort()，不能给空闲任务写「被中止」、刷新修改时间。
    const cur = this.current;
    if (!cur) return;
    // 标记和中止信号必须在任何 await 之前：否则刚开跑的一轮会在这段空隙里越过所有检查、
    // 开始一次新的模型请求，而那时 session.abort() 已经调过了，只能干等它跑完
    this.aborting = true;
    // 先触发中止信号：正在退避等待的重试会立刻结束，不会卡在睡眠里
    this.abortCtl?.abort();
    this.deps.scheduler.cancel(this.task.id);
    // 先让等待审批的工具调用结束，否则会话停不下来
    for (const id of [...this.pending.keys()]) this.resolveApproval(id, 'deny', '任务已被用户中止');
    // 中止也留痕：下次点继续时，模型要知道上次是被用户按停的，而不是跑完了
    await this.touchProgress({
      interruptedAt: Date.now(),
      interruptedReason: '用户中止了这一轮',
      openSteps: this.openSteps(),
    }).catch(() => undefined);
    // 双保险：主会话中止会通过 signal 级联到打工会话，这里再直接停一次
    await Promise.allSettled([this.currentWorker?.abort(), this.session?.abort()]);
    await Promise.race([cur.catch(() => undefined), new Promise((r) => setTimeout(r, ABORT_WAIT_MS))]);
    for (const r of this.task.workerRuns) {
      if (r.status === 'running') {
        r.status = 'aborted';
        r.endedAt ??= Date.now();
        await this.emit({ t: 'worker_run', run: { ...r } });
      }
    }
    this.aborting = false;
    await this.closePlanOnEnd('stopped');
    await this.setStatus('aborted');
  }

  /** 只更新任务的模型快照；主模型在下一轮开始时生效，打工模型在下一次派工时生效。 */
  async setModels(patch: { supervisor?: ModelRef; worker?: ModelRef }): Promise<void> {
    if (patch.supervisor) this.deps.models.getUsableModel(patch.supervisor, '班头');
    if (patch.worker) this.deps.models.getUsableModel(patch.worker, '工人');
    if (patch.supervisor) this.task.models.supervisor = { ...patch.supervisor };
    if (patch.worker) this.task.models.worker = { ...patch.worker };
    await this.save();
  }

  /** 重命名、置顶、归档、已读、权限模式。权限模式立即对之后的工具调用生效。 */
  async update(patch: {
    title?: string;
    pinned?: boolean;
    archived?: boolean;
    unread?: boolean;
    permissionMode?: PermissionMode;
    /** 换干活模式：带队 ↔ 单干。下次建会话时生效，已在跑的这轮不打断。 */
    mode?: TaskMode;
  }): Promise<void> {
    if (patch.title !== undefined) {
      const title = patch.title.replace(/\s+/g, ' ').trim();
      if (!title) throw new Error('标题不能为空');
      if (title.length > MAX_TITLE) throw new Error(`标题最多 ${MAX_TITLE} 个字符`);
      this.task.title = title;
      this.task.titleEdited = true;
      try {
        this.session?.setSessionName(title);
      } catch {
        /* 会话文件名只是辅助信息 */
      }
    }
    if (patch.pinned !== undefined) this.task.pinned = patch.pinned;
    if (patch.archived !== undefined) this.task.archived = patch.archived;
    if (patch.unread !== undefined) this.task.unread = patch.unread;
    if (patch.permissionMode !== undefined) this.task.permissionMode = patch.permissionMode;
    if (patch.mode !== undefined && patch.mode !== this.task.mode) {
      this.task.mode = patch.mode;
      // 工具和系统提示是建会话时定的：不重建的话，切了模式要等到重启才生效
      this.sessionStale = true;
    }
    await this.save();
  }

  pendingApprovals(): ApprovalInfo[] {
    return [...this.pending.values()].map((p) => p.info);
  }

  /** 返回 false 表示这条审批已经不存在（已处理、任务已中止或应用重启过）。 */
  resolveApproval(id: string, decision: ApprovalDecision, feedback?: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    const fb = feedback?.trim().slice(0, 1000) || undefined;
    void this.emit({ t: 'approval_resolved', id, decision, ...(fb ? { feedback: fb } : {}) });
    p.resolve({ decision, feedback: fb });
    if (decision === 'allow_task') {
      const kind = p.info.kind === 'edit' ? 'edit' : 'bash';
      this.allowedKinds.add(kind);
      // 同类的其它待审批请求一并放行
      for (const [otherId, o] of [...this.pending]) {
        if ((o.info.kind === 'edit' ? 'edit' : 'bash') === kind) this.resolveApproval(otherId, 'allow');
      }
    }
    if (this.pending.size === 0 && this.task.status === 'waiting') void this.setStatus('running');
    return true;
  }

  async resolveMemory(id: string, accept: boolean): Promise<void> {
    const events = await this.deps.store.readEvents(this.task.id, 0);
    const proposal = events.find((e) => e.event.t === 'memory_proposal' && e.event.id === id)?.event as Extract<UiEvent, { t: 'memory_proposal' }> | undefined;
    if (!proposal) throw new Error('没有这条记忆提议');
    if (events.some((e) => e.event.t === 'memory_resolved' && e.event.id === id)) throw new Error('这条记忆提议已经处理过了');
    if (accept) {
      await this.deps.memory.append(this.task.projectPath, proposal.text);
      this.sessionStale = true;
    }
    await this.emit({ t: 'memory_resolved', id, accepted: accept });
  }

  /** 项目记忆在别处被修改（例如设置页），下一轮重建会话以带上新内容 */
  markMemoryDirty(): void {
    this.sessionStale = true;
  }

  contextUsage(): ContextUsageInfo | null {
    return this.readContext() ?? this.lastContext;
  }

  /** 手动压缩主模型的上下文 */
  async compact(): Promise<ContextUsageInfo | null> {
    if (this.current) throw new TaskBusyError('任务正在运行，结束后才能压缩上下文');
    const job = (async () => {
      const session = await this.ensureSession();
      try {
        await session.compact();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // pi 在对话还很短时会报英文错误，翻译成用户能看懂的话
        if (/nothing to compact|too small/i.test(msg)) throw new Error('对话还很短，没有可压缩的内容');
        if (/already compacted/i.test(msg)) throw new Error('上下文已经是压缩过的，无需再压缩');
        throw e;
      }
      this.publishContext();
    })();
    this.current = job.finally(() => {
      this.current = null;
    });
    await this.current;
    return this.contextUsage();
  }

  async merge(): Promise<{ commit: string; into: string; files: number }> {
    if (this.current) throw new TaskBusyError('任务正在运行，结束后才能合并');
    const r = await mergeTask(this.task);
    this.task.mergedAt = Date.now();
    this.task.mergeCommit = r.commit;
    await this.save();
    await this.emit({ t: 'merged', commit: r.commit, into: r.into });
    return r;
  }

  dispose(): void {
    for (const id of [...this.pending.keys()]) this.resolveApproval(id, 'deny', '任务已关闭');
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

  /**
   * 把暂存里的附件移进任务目录。任一失败就尽量回滚，不留半成品。
   * 已在任务目录里的（例如创建任务时先移过来的）直接认领。
   */
  private async takeAttachments(ids: string[]): Promise<AttachmentMeta[]> {
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new Error(`每条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
    }
    const store = this.deps.attachments;
    const out: AttachmentMeta[] = [];
    for (const id of ids) {
      // 先看是不是已经在这个任务里了（创建任务时移过来的）
      const already = await store.getInTask(this.task.id, id);
      if (already) {
        out.push(already);
        continue;
      }
      const moved = await store.moveToTask(this.task.id, id);
      if (!moved) throw new Error('附件不存在或已过期，请重新上传');
      out.push(moved);
    }
    return out;
  }

  /**
   * 组装送给主模型的内容：
   * - 文字 = 用户的话 + 附件说明块（每个附件一行绝对路径）
   * - 文本类附件再内联前 20000 字符，并标明是否截断
   * - 图片转成 pi 的 images（base64），由主模型决定能不能看
   */
  private async attachmentPayload(
    attachments: AttachmentMeta[],
    userText = '',
  ): Promise<{ text: string; images: { type: 'image'; data: string; mimeType: string }[] | undefined }> {
    if (attachments.length === 0) return { text: userText, images: undefined };
    const store = this.deps.attachments;
    const dir = store.taskDir(this.task.id);
    const lines: string[] = [];
    const images: { type: 'image'; data: string; mimeType: string }[] = [];
    for (const a of attachments) {
      const abs = path.join(dir, `${a.id}.${a.kind === 'image' ? imageExt(a.mime) : 'bin'}`);
      const sizeKb = Math.max(1, Math.round(a.size / 1024));
      lines.push(`[附件] ${a.name}（${a.kind === 'image' ? '图片' : a.kind === 'text' ? '文本' : '二进制'}，${sizeKb} KB）→ ${abs}`);
      if (a.kind === 'image') {
        const got = await store.readBytes(this.task.id, a.id);
        if (got) images.push({ type: 'image', data: got.buf.toString('base64'), mimeType: a.mime });
      } else if (a.kind === 'text') {
        const got = await store.readText(this.task.id, a.id, 20000);
        if (got) {
          lines.push(`\`\`\`\n${got.text}\n\`\`\``);
          if (got.truncated) lines.push(`（${a.name} 太长，只内联了前 20000 个字符；完整内容请按上面的路径读取）`);
        }
      }
    }
    // 用户的话在前，附件说明块在后
    const block = lines.join('\n');
    return { text: userText ? `${userText}\n\n${block}` : block, images: images.length > 0 ? images : undefined };
  }

  private async run(text: string, attachments: AttachmentMeta[] = [], opts: { displayText?: string } = {}): Promise<void> {
    const id = this.task.id;
    this.aborting = false;
    const ctl = new AbortController();
    this.abortCtl = ctl;
    // 本轮开跑前的「工作量」：只有这一轮真的动了东西（派了工 / 单干改过文件），才考虑交付审查
    const genAtStart = this.workGen();
    this.roundPaths.clear();
    this.roundUsedVisualTool = false;
    try {
      // displayText：续跑时「真正发给模型的是简报」，但时间线上只显示一行短提示
      await this.emit({ t: 'user', text: opts.displayText ?? text, ...(attachments.length > 0 ? { attachments } : {}) });
      await this.deps.scheduler.acquire(id, () => void this.setStatus('queued'));
      if (this.aborting) throw new SchedulerCancelled();
      await this.setStatus('running');
      if (this.sessionStale && this.session) {
        // 项目记忆变了：重建会话以带上新的系统提示，对话历史从会话文件恢复
        this.session.dispose();
        this.session = null;
      }
      this.sessionStale = false;
      const session = await this.ensureSession();
      await this.applyModel(session);
      // 建会话期间被中止：别再发请求（session.abort() 在请求开始前调用是无效的）
      if (this.aborting) return;
      // 附件说明块和图片随这一轮送出去；没有附件时和以前完全一样。
      const payload = attachments.length > 0 ? await this.attachmentPayload(attachments, text) : { text, images: undefined };
      // 断线续做：pi 自带重试用完仍然失败时，暂时性错误继续按退避等，恢复后在同一会话里接着做。
      // 用完 pi 那层重试后 quit 掉的「继续」提示不会发成 user 事件，界面上看不到它。
      const rec = this.deps.recovery;
      const outcome = await promptWithRecovery({
        prompt: () => session.prompt(payload.text, payload.images ? { images: payload.images } : undefined),
        // 续做时不再重发图片：会话里已经有了，重发只是白花 token
        resume: () => session.prompt(RESUME_NUDGE),
        lastError: () => lastAssistantError(session),
        progress: () => progressMark(session),
        signal: ctl.signal,
        ...(rec ? { policy: rec } : {}),
        ...(rec?.sleep ? { sleep: rec.sleep } : {}),
        ...(rec?.now ? { now: rec.now } : {}),
        onWait: (i) => this.retry.wait({ attempt: i.attempt, delayMs: i.delayMs, errorMessage: i.detail }),
        onRecovered: (i) => this.retry.recovered({ attempts: i.attempts }),
        onGiveUp: (i) => this.retry.gaveUp({ attempts: i.attempts, error: i.error, cls: i.cls }),
      });
      if (this.aborting) return;
      const err = outcome.error;
      if (err) {
        // 只是「思考参数格式」被上游拒绝的话，先就地把参数改成该模型认的自适应格式、用同一个
        // 模型重试一次——不急着换模型（换模型等于把用户挑的主模型降级成备用，还白重建上下文）。
        // 学到的东西会落盘，之后同一模型不会再撞第二次。
        if (isAdaptiveThinkingError(err)) {
          const fixed = await this.retryWithAdaptiveThinking(ctl.signal);
          if (this.aborting) return;
          if (fixed) {
            await this.enforceReview(ctl.signal, genAtStart);
            await this.finish('idle');
            return;
          }
        }
        // 主模型挂了先自救：临时换「另一半」模型顶上重跑一次，别把红字直接甩给用户。
        // 用户可以在设置里关掉（顶替会把整段对话和项目内容发给另一个模型/供应商）。
        const rescued =
          this.deps.getSettings().failover === false
            ? { ok: false, tried: false, error: err }
            : await this.failover(text, err, ctl.signal);
        if (this.aborting) return;
        if (rescued.ok) {
          await this.enforceReview(ctl.signal, genAtStart);
          await this.finish('idle');
          return;
        }
        // 两个模型都救不回来：给出人话诊断 + 已尝试的动作 + 用户能做什么
        const diag = diagnoseError(rescued.error, {
          triedFailover: rescued.tried,
          ...(rescued.backupName ? { backupName: rescued.backupName } : {}),
        });
        if (outcome.cls === 'limited') diag.advice.unshift(limitedAdvice());
        await this.emit({ t: 'diagnosis', ...diag });
        await this.finish('error');
      } else {
        // 收工前必须过交付审查：派过工就得审最新这一版，审不了就如实标注，不假装审过
        await this.enforceReview(ctl.signal, genAtStart);
        await this.finish('idle');
      }
    } catch (e) {
      if (this.aborting || e instanceof SchedulerCancelled) return;
      const raw = e instanceof Error ? e.message : String(e);
      // 内部异常也走同一套人话诊断，别把裸报错丢给用户
      await this.emit({ t: 'diagnosis', ...diagnoseError(raw) });
      // 记下「是怎么断的」：点继续时要原样告诉模型，别让它以为一切正常
      await this.touchProgress({
        interruptedAt: Date.now(),
        interruptedReason: `出错了：${raw.slice(0, 200)}`,
        openSteps: this.openSteps(),
      });
      await this.finish('error').catch(() => undefined);
    } finally {
      this.abortCtl = null;
      this.deps.scheduler.release(id);
      this.deps.dirLocks.release(this.task.workDir, id);
    }
  }

  /**
   * 收工前的交付审查闸门。
   *
   * 主模型天然容易把「工人说做完了 + 测试过了」当成交付完成——那只是「有没有做这个活」，
   * 不回答「该不该这么做」「做出来的东西在不在正确的位置上」。所以这里由程序强制：
   * 派过工就必须调 review_delivery 审最新一版；没审就把它拉回来补一次；
   * 补了还不审，就在时间线上如实标一条「本轮没做交付审查」，绝不假装审过。
   */
  private async enforceReview(signal: AbortSignal | undefined, runsAtStart: number): Promise<void> {
    const gen = this.workGen();
    // 这一轮没动手（只是问答 / 重启后追问），不要求审查
    if (gen <= runsAtStart) return;
    const stale = () => this.review === null || this.review.gen < gen;
    // 只有界面 / 图形类交付才强制：它的毛病（错位、遮挡、比例）跑测试发现不了。
    // 后端、脚本、配置类的改动靠 run_check 和收工总结里逐条对照需求，不再多花一轮主模型去填位置/比例表。
    if (isVisualRound([...this.roundPaths], this.roundUsedVisualTool)) {
      if (stale()) {
        try {
          const session = await this.ensureSession();
          if (signal?.aborted) return;
          await session.prompt(REVIEW_NUDGE);
        } catch {
          // 补审这轮失败不该拖垮收工：下面如实标注没审
        }
        if (signal?.aborted) return;
      }
      if (stale()) {
        await this.emit({
          t: 'review',
          scope: 'supervisor',
          verdict: 'skipped',
          message: '这一轮改了界面/图形，但没有做交付审查：既没核对交付物是不是在正确的位置/比例/顺序上，也没判断这个做法该不该这么做。质量结论请你自己看一眼。',
        });
        return;
      }
    }
    if (this.review?.verdict === 'rework' && this.review.gen >= gen) {
      await this.emit({
        t: 'review',
        scope: 'supervisor',
        verdict: 'skipped',
        message: '审查结论是「要返工」，但之后没有重做或派新工单：问题还挂在交付物上。',
      });
    }
  }

  private async finish(status: 'idle' | 'error'): Promise<void> {
    this.task.unread = true;
    // 清单不能停在「进行中」：任务结束了就该合上（用户报过做完了清单还在转圈）
    await this.closePlanOnEnd(status === 'idle' ? 'done' : 'stopped');
    // 收工把这一轮写进项目笔记：下一个会话打开项目就知道「之前干了啥」，
    // 不用再从头遍历。这一步由程序做，不指望模型自觉。
    await this.writeSessionNote(status).catch(() => undefined);
    // 这一轮结束了，中断标记要清掉，否则下次「继续」会带着过期的事故记录
    await this.touchProgress({ interruptedAt: null, interruptedReason: null, openSteps: this.openSteps() }).catch(
      () => undefined,
    );
    await this.setStatus(status);
  }

  /** 收工纪要：时间、需求、结果、真实改动、验收结论、没做完的步骤 */
  private async writeSessionNote(status: 'idle' | 'error'): Promise<void> {
    let changes = '';
    try {
      const ch = await taskChanges(this.task);
      if (ch.available && ch.files.length > 0) {
        const files = ch.files.slice(0, 8).map((f) => `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`);
        changes = `${ch.files.length} 个文件：${files.join('，')}${ch.files.length > 8 ? ' 等' : ''}`;
      }
    } catch {
      // 拿不到改动就不写这一项，别为了记账把收工搞挂
    }
    const note = sessionNote({
      at: new Date(),
      title: this.task.title,
      demand: this.task.title,
      status: status === 'idle' ? '完成' : '出错中断',
      changes,
      verdict: this.review ? (this.review.verdict === 'pass' ? '交付审查通过' : '审查要求返工') : null,
      openSteps: this.openSteps(),
    });
    await appendNote(this.task.projectPath, 'session', note);
  }

  /**
   * 任务收尾时把清单合上。清单全靠主模型自己 update_plan 维护，它忘了写，
   * 界面就会永远停在最后那次写入——正常结束就收成完成，异常/中止就退回待办。
   */
  private async closePlanOnEnd(outcome: 'done' | 'stopped'): Promise<void> {
    if (!this.plan) return;
    const next = closePlan(this.plan, outcome);
    if (next === this.plan) {
      this.planClosed = true;
      return;
    }
    this.plan = next;
    this.planClosed = true;
    await this.emit({ t: 'plan', items: next }).catch(() => undefined);
  }

  private async systemPrompt(base: string, hint: string): Promise<string> {
    const memory = await this.deps.memory.get(this.task.projectPath).catch(() => '');
    // 项目笔记：以前会话留下的「这项目什么样、干过什么、踩过什么坑」，让新会话不用从零摸索
    const notes = await readProjectNotes(this.task.projectPath).catch(() => '');
    return `${base}\n${hint}${memorySection(memory)}${notesSection(notes)}`;
  }

  /** 工人模型的上下文窗口：派工粒度、看门狗的压缩阈值都按它算 */
  private workerContextWindow(): number | null {
    try {
      const m = this.deps.models.getUsableModel(this.task.models.worker, '工人') as { contextWindow?: number };
      const w = m.contextWindow;
      return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null;
    } catch {
      return null;
    }
  }

  private readContext(): ContextUsageInfo | null {
    try {
      const u = this.session?.getContextUsage();
      return u ? { tokens: u.tokens, contextWindow: u.contextWindow, percent: u.percent } : null;
    } catch {
      return null;
    }
  }

  private publishContext(): void {
    const u = this.readContext();
    if (!u) return;
    const prev = this.lastContext;
    if (prev && prev.tokens === u.tokens && prev.contextWindow === u.contextWindow) return;
    this.lastContext = u;
    void this.emit({ t: 'context', usage: u });
  }

  private async ensureSession(): Promise<PiSession> {
    if (this.session) return this.session;
    const t = this.task;
    const ref = this.supervisorRef();
    const model = this.deps.models.getUsableModel(ref, '班头');
    const file = t.supervisorSessionFile;
    const sessionManager =
      file && existsSync(file)
        ? SessionManager.open(file, undefined, t.workDir)
        : SessionManager.create(t.workDir, paths.supervisorSessionsDir(t.id));

    const dispatch = makeDispatchWorker({
      runCount: () => t.workerRuns.length,
      maxRuns: () => this.deps.getSettings().maxWorkerRunsPerTask,
      createWorkerSession: (title, runId) => this.createWorkerSession(title, runId),
      // 工人的上下文窗口决定两件事：派工粒度（写在主模型提示里）、压缩几次算「工单太大」
      guard: { contextWindow: this.workerContextWindow() },
      // 工单跑完拿真实 diff 回来：班头验收看事实，不看工人的自我汇报
      workDir: () => t.workDir,
      // 派工时把手头的改动状态交底：上次中断留下的半成品不会被重做一遍
      existingChanges: () => describeActualChanges(t.workDir, 1500),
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
    // 审查闸门：打开页面量几何位置，用结构化问题清单判定质量，而不是靠"我觉得还行"
    const pageAudit = createPageAuditTool({
      onEvent: (e) => void this.emit(e),
      scope: () => ({ scope: 'supervisor' as const }),
    });
    const proposeMemory = defineTool({
      name: 'propose_memory',
      label: '提议记忆',
      description: '提议把一条长期的项目约定或用户偏好记下来。用户确认后，以后的任务才会带上它。一次只提一条，用一句话写清楚。',
      parameters: Type.Object({ text: Type.String({ description: '要记住的内容，一句话' }) }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        const text = params.text.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!text) return { content: [{ type: 'text' as const, text: '内容为空，没有提交' }], details: {}, isError: true };
        await this.emit({ t: 'memory_proposal', id: newId('m_'), text });
        return { content: [{ type: 'text' as const, text: '已提交给用户确认。用户同意后会在以后的任务里生效，不需要再提。' }], details: {} };
      },
    });

    // 任务清单：每次整体替换，模型不用记 id。界面取任务里最后一个 plan 事件。
    /**
     * 项目笔记：把「这个项目是什么样 / 踩过什么坑 / 定了什么做法」写进
     * <项目>/.maban/NOTES.md。下一个会话开工就能看到，不用重新遍历项目。
     * 只写本地（.maban/ 已进 .gitignore），所以直接写、不用审批。
     */
    const noteProject = defineTool({
      name: 'note_project',
      label: '记进项目笔记',
      description:
        '把一条值得留给以后会话的信息写进项目笔记：项目概况（技术栈/启动命令/目录约定）、关键决策（为什么这么做）、踩过的坑（问题+解法）。收工纪要由程序自动写，你不用重复。一次写一条，具体、可复现。',
      parameters: Type.Object({
        section: Type.Union([Type.Literal('profile'), Type.Literal('decision'), Type.Literal('pitfall')], {
          description: 'profile=项目概况，decision=关键决策，pitfall=踩过的坑',
        }),
        text: Type.String({ description: '具体内容，一到三句。写事实和做法，不要写感想。' }),
      }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        const text = String(params.text ?? '').trim().slice(0, 1200);
        if (text.length < 5) {
          return { content: [{ type: 'text' as const, text: '内容太短，没记。' }], details: {}, isError: true };
        }
        const section = params.section === 'profile' ? 'profile' : params.section === 'decision' ? 'decision' : 'pitfall';
        try {
          if (section === 'profile') {
            // 概况是单独一节，直接追加在「项目概况」下面
            await appendNote(this.task.projectPath, 'decision', `（概况）${text}`);
          } else {
            await appendNote(this.task.projectPath, section, text);
          }
          return { content: [{ type: 'text' as const, text: '已记进项目笔记，下次会话能看到。' }], details: {} };
        } catch (e) {
          return {
            content: [{ type: 'text' as const, text: `没写进去：${e instanceof Error ? e.message : String(e)}` }],
            details: {},
            isError: true,
          };
        }
      },
    });

    const updatePlan = defineTool({
      name: 'update_plan',
      label: '更新计划',
      description:
        '更新给用户看的任务清单。每次调用整体替换上一次的清单。开工前先列 3 到 8 个步骤，每完成一步再调一次把状态改成 done，把下一个改成 in_progress。',
      parameters: Type.Object({
        items: Type.Array(
          Type.Object({
            text: Type.String({ description: '这一步要做什么，一句话' }),
            status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('done')]),
          }),
        ),
      }),
      executionMode: 'sequential',
      execute: async (_id, params) => {
        const reject = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });
        const raw = Array.isArray(params.items) ? params.items : [];
        if (raw.length === 0) return reject('清单不能为空，请列出 3 到 8 个步骤。');
        if (raw.length > MAX_PLAN_ITEMS) return reject(`清单最多 ${MAX_PLAN_ITEMS} 项，请合并成更少的步骤。`);
        const items: PlanItem[] = [];
        for (const it of raw) {
          const text = String(it.text ?? '').replace(/[ \t]+/g, ' ').trim();
          if (!text) return reject('有一项没有写内容，请把每一步都写清楚。');
          if (text.length > MAX_PLAN_TEXT) return reject(`「${text.slice(0, 20)}…」太长了，每一步最多 ${MAX_PLAN_TEXT} 个字。`);
          items.push({ text, status: it.status });
        }
        const running = items.filter((i) => i.status === 'in_progress').length;
        if (running > 1) return reject('同时只能有一项是 in_progress，请把其它的改成 pending 或 done。');
        this.plan = items;
        this.planClosed = false;
        await this.emit({ t: 'plan', items });
        return { content: [{ type: 'text' as const, text: '计划已更新' }], details: {} };
      },
    });

    // 交付审查：不只看「工人做没做」，还要判「该不该这么做、放的位置对不对」
    const reviewTool = createReviewTool({
      onEvent: (e) => void this.emit(e),
      scope: () => 'supervisor' as const,
      onRecord: (r) => {
        this.review = { gen: this.workGen(), verdict: r.verdict };
      },
    });

    // 干活模式：带队（班头派工）还是单干（班头自己带全工具动手）。
    // 两种模式的工具不同，系统提示也必须不同：单干拿着 edit/write 却被告知「你不直接修改文件、要派工」会自相矛盾。
    const solo = this.task.mode === 'solo';
    const basePrompt = solo
      ? `${SUPERVISOR_SOLO_PROMPT}\n${SUPERVISOR_ATTACHMENT_HINT}`
      : `${SUPERVISOR_PROMPT}\n\n${CREW_RULES}\n${SUPERVISOR_ATTACHMENT_HINT}\n${workerBudgetHint(this.workerContextWindow())}`;
    const { session } = await createAgentSession({
      cwd: t.workDir,
      agentDir: paths.piAgentDir(),
      modelRuntime: this.deps.models.runtime,
      model,
      thinkingLevel: ref.thinkingLevel,
      tools: supervisorToolsFor(this.task.mode),
      customTools: (solo
        ? [runCheck, pageAudit, reviewTool, proposeMemory, noteProject, updatePlan]
        : [dispatch, runCheck, pageAudit, reviewTool, proposeMemory, noteProject, updatePlan]) as never,
      resourceLoader: await makeLoader(
        t.workDir,
        this.piSettings,
        await this.systemPrompt(basePrompt, SUPERVISOR_MEMORY_HINT),
        [this.thinkingCompat('supervisor')],
      ),
      settingsManager: this.piSettings,
      sessionManager,
    });
    this.session = session;
    let thinkingStarted = 0;
    session.subscribe((e) => {
      switch (e.type) {
        case 'message_update': {
          const a = e.assistantMessageEvent;
          if (a.type === 'text_delta') void this.emit({ t: 'assistant_delta', scope: 'supervisor', delta: a.delta });
          else if (a.type === 'thinking_start') thinkingStarted = Date.now();
          else if (a.type === 'thinking_delta') void this.emit({ t: 'thinking_delta', scope: 'supervisor', delta: a.delta });
          else if (a.type === 'thinking_end') {
            void this.emit({ t: 'thinking_end', scope: 'supervisor', text: a.content, durationMs: thinkingStarted ? Date.now() - thinkingStarted : 0 });
          }
          break;
        }
        case 'message_end':
          if (e.message.role === 'assistant') {
            void this.emit({ t: 'assistant_end', scope: 'supervisor', text: assistantText(e.message) });
            const usd = (e.message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total ?? 0;
            void this.addCost('supervisor', usd);
            this.publishContext();
          }
          break;
        case 'tool_execution_start':
          // 单干模式下班头自己改文件，也算「动手了」：收工时必须留交付审查
          if (e.toolName === 'edit' || e.toolName === 'write') this.ownEdits += 1;
          // 进度快照：让「继续」知道它刚才在干什么（这里只更内存，tool_end 时统一落盘）
          this.task.progress = {
            ...this.progressSnapshot(),
            lastTool: `${e.toolName}${briefArgs(e.args)}`,
            lastToolAt: Date.now(),
            updatedAt: Date.now(),
          };
          void this.emit({ t: 'tool_start', scope: 'supervisor', name: e.toolName, args: e.args });
          break;
        case 'tool_execution_end':
          {
            const preview = toolPreview(e.toolName, e.result);
            // 工具结果最有用的就是「中断前它到底跑成了什么」，逐条落盘
            void this.touchProgress({
              // 参数在 tool_start 时已经记下，这里保留它，只补结果
              lastTool: this.progressSnapshot().lastTool ?? e.toolName,
              lastToolSummary: `${e.isError ? '（失败）' : ''}${preview ?? ''}`.trim().slice(0, 800) || null,
              lastToolAt: Date.now(),
            });
            void this.emit({
              t: 'tool_end',
              scope: 'supervisor',
              name: e.toolName,
              isError: !!e.isError,
              ...(preview ? { preview } : {}),
              ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
            });
            break;
          }
        case 'auto_retry_start':
          // pi 自带的第一层重试：转发出去，界面才能显示倒计时
          this.retry.wait({ attempt: e.attempt, delayMs: e.delayMs, attemptMax: e.maxAttempts, errorMessage: e.errorMessage });
          break;
        case 'auto_retry_end':
          // 失败时什么都不发，交给 promptWithRecovery 决定后面还要不要继续等
          if (e.success) this.retry.recovered({ attempts: e.attempt });
          break;
        case 'compaction_start':
          void this.emit({ t: 'compaction', phase: 'start', reason: e.reason });
          break;
        case 'compaction_end':
          void this.emit({
            t: 'compaction',
            phase: 'end',
            reason: e.reason,
            ok: !e.aborted && !e.errorMessage && !!e.result,
            ...(e.errorMessage ? { error: e.errorMessage } : e.aborted ? { error: '已中断' } : {}),
          });
          this.lastContext = null;
          this.publishContext();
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
    const ref = this.supervisorRef();
    const model = this.deps.models.getUsableModel(ref, '班头');
    if (session.model?.provider !== model.provider || session.model?.id !== model.id) await session.setModel(model);
    if (session.thinkingLevel !== ref.thinkingLevel) session.setThinkingLevel(ref.thinkingLevel);
  }

  /**
   * 主模型调用失败后的自救：把「另一半」模型临时顶上主模型的位置，重跑这一轮。
   *
   * 用户的要求是「不管报什么错，先自己想办法把事做完，别把红字直接甩给用户」，
   * 而且主/工两个模型要互为备用。这里就做这一件事：
   * 主模型挂了 → 用打工模型顶上；打工模型挂了（dispatchWorker 那边）→ 把错误交回主模型重派或自己上。
   *
   * 只尝试一次，避免两个都挂时来回打转。切换是**临时**的：界面上的「主模型」不变，
   * 下一轮会按用户选的模型继续试。
   */
  private async failover(
    text: string,
    firstError: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; tried: boolean; backupName?: string; error: string }> {
    const primary = this.task.models.supervisor;
    const backupRef = this.task.models.worker;
    if (!backupRef || (backupRef.provider === primary.provider && backupRef.modelId === primary.modelId)) {
      return { ok: false, tried: false, error: firstError };
    }
    let backupName: string;
    try {
      const m = this.deps.models.getUsableModel(backupRef, '备用模型');
      backupName = m.name || backupRef.modelId;
    } catch {
      // 备用模型自己也没配好，那就没得换
      return { ok: false, tried: false, error: firstError };
    }

    const reason = shortReason(firstError, 200);
    await this.emit({ t: 'failover', from: primary.modelId, to: backupRef.modelId, reason, ok: false });

    const nudge = [
      `【自动接管】刚才这次请求在上游失败了：${shortReason(firstError, 160)}`,
      '这不是你的操作问题，也不用向用户解释这条报错。',
      '请直接继续把用户刚才的需求做完；原计划里的工具如果用不了，就换一个工具、或者换个办法达到同样的结果。',
      `用户刚才的需求：${text.slice(0, 600)}`,
    ].join('\n');

    this.supervisorOverride = { ...backupRef, thinkingLevel: primary.thinkingLevel };
    let secondError: string | null = null;
    try {
      const session = await this.ensureSession();
      await this.applyModel(session);
      const rec = this.deps.recovery;
      const outcome = await promptWithRecovery({
        prompt: () => session.prompt(nudge),
        resume: () => session.prompt(RESUME_NUDGE),
        lastError: () => lastAssistantError(session),
        progress: () => progressMark(session),
        ...(signal ? { signal } : {}),
        ...(rec ? { policy: rec } : {}),
        ...(rec?.sleep ? { sleep: rec.sleep } : {}),
        ...(rec?.now ? { now: rec.now } : {}),
        onWait: (i) => this.retry.wait({ attempt: i.attempt, delayMs: i.delayMs, errorMessage: i.detail }),
        onRecovered: (i) => this.retry.recovered({ attempts: i.attempts }),
        onGiveUp: (i) => this.retry.gaveUp({ attempts: i.attempts, error: i.error, cls: i.cls }),
      });
      secondError = outcome.error;
    } catch (e) {
      secondError = e instanceof Error ? e.message : String(e);
    } finally {
      this.supervisorOverride = null;
    }

    await this.emit({ t: 'failover', from: primary.modelId, to: backupRef.modelId, reason, ok: secondError === null });
    return { ok: secondError === null, tried: true, backupName, error: secondError ?? firstError };
  }

  /** 权限审批：在打工模型的每个工具执行前拦截，按任务当前的权限模式决定放行还是问用户 */
  private permissionGate(runId: string): InlineExtensions[number] {
    return {
      name: 'codingbot-permissions',
      hidden: true,
      factory: (pi) => {
        pi.on('tool_call', async (event) => {
          const kind = toolKind(event.toolName);
          if (!needsApproval(this.task.permissionMode, kind)) return undefined;
          if (this.allowedKinds.has(kind === 'edit' ? 'edit' : 'bash')) return undefined;
          const r = await this.requestApproval(runId, event.toolName, kind === 'read' ? 'other' : kind, event.input);
          return r.decision === 'deny' ? { block: true, reason: denyReason(r.feedback) } : undefined;
        });
      },
    };
  }

  /**
   * Claude 新模型的 thinking 格式兼容：思考照发，但换成 adaptive + output_config.effort。
   * 具体原因见 thinkingCompat.ts 顶部注释（上游只认 adaptive / between_tools / 省略）。
   * 档位和型号都实时从任务上读，用户在界面上换档位也能立刻生效。
   */
  private thinkingCompat(scope: 'supervisor' | 'worker'): InlineExtensions[number] {
    return {
      name: 'codingbot-thinking-compat',
      hidden: true,
      factory: (pi) => {
        pi.on('before_provider_request', (event) => {
          const ref = scope === 'worker' ? this.task.models.worker : this.supervisorRef();
          // 只在这两种情况下才动请求体：模型自己声明了要自适应，或者上次被上游以
          // 「requires adaptive thinking」拒绝过（已记在 AdaptiveThinkingStore 里）。
          // 不按型号名猜——型号是别人的，随时会凭空多出一个我们没见过的写法。
          const force = this.modelForcesAdaptiveThinking(ref) || adaptiveThinking().has(modelKeyOf(ref));
          return normalizeThinkingPayload(event.payload, ref.modelId, ref.thinkingLevel, force);
        });
      },
    };
  }

  /** 模型配置里写了 compat.forceAdaptiveThinking 就算声明过（pi 原生也认这个字段） */
  private modelForcesAdaptiveThinking(ref: ModelRef): boolean {
    try {
      const m = this.deps.models.getUsableModel(ref, '模型') as { compat?: { forceAdaptiveThinking?: boolean } };
      return m?.compat?.forceAdaptiveThinking === true;
    } catch {
      return false;
    }
  }

  /**
   * 上游以「思考格式不对」拒绝时：记住这个模型要自适应思考，然后用同一个模型重试。
   *
   * 为什么不直接走换模型：换模型等于降级（用户挑的主模型变备用模型）+ 上下文重建，
   * 而这只是参数格式问题，改完就通了。记住之后写进数据目录，重启也不用再撞一次。
   */
  private async retryWithAdaptiveThinking(signal?: AbortSignal): Promise<boolean> {
    const ref = this.supervisorRef();
    adaptiveThinking().add(modelKeyOf(ref));
    if (signal?.aborted || this.aborting) return false;
    try {
      const session = await this.ensureSession();
      await session.prompt(THINKING_RETRY_NUDGE);
      return !lastAssistantError(session);
    } catch {
      return false;
    }
  }

  private async requestApproval(runId: string, tool: string, kind: ApprovalInfo['kind'], input: unknown): Promise<{ decision: ApprovalDecision; feedback?: string }> {
    if (this.aborting) return { decision: 'deny', feedback: '任务已被用户中止' };
    const info: ApprovalInfo = { id: newId('a_'), runId, tool, kind, ...describeToolCall(tool, input), createdAt: Date.now() };
    // 先把状态改成 waiting，再让审批对外可见：任何人看到待审批时，任务状态一定已经是 waiting
    this.task.unread = true;
    if (this.task.status === 'running') await this.setStatus('waiting');
    else await this.save();
    // 上面落盘期间用户可能已经点了中止：abort() 那时还看不到这条审批，没法替它拒绝，
    // 这里再登记就没人会处理了，打工会话会一直卡在等批准上，中止也跟着卡住
    if (this.aborting) return { decision: 'deny', feedback: '任务已被用户中止' };
    const result = new Promise<{ decision: ApprovalDecision; feedback?: string }>((resolve) => this.pending.set(info.id, { info, resolve }));
    await this.emit({ t: 'approval_request', approval: info });
    return result;
  }

  private async createWorkerSession(_title: string, runId: string): Promise<PiSession> {
    const t = this.task;
    const ref = t.models.worker;
    const model = this.deps.models.getUsableModel(ref, '工人');
    const { session } = await createAgentSession({
      cwd: t.workDir,
      agentDir: paths.piAgentDir(),
      modelRuntime: this.deps.models.runtime,
      model,
      thinkingLevel: ref.thinkingLevel,
      tools: WORKER_TOOLS,
      customTools: [
        createBrowserTool({
          taskId: () => t.id,
          saveShot: async (taskId: string, png: Buffer, name: string) => {
            const staged = await this.deps.attachments.saveToStaging(png, name);
            return (await this.deps.attachments.moveToTask(taskId, staged.id)) ?? staged;
          },
          onEvent: (e: UiEvent) => void this.emit(e),
          scope: () => ({ scope: 'worker' as const, runId }),
        }),
        // 打工自己也要能测：改完先自检，别把毛坯交上去
        createPageAuditTool({
          onEvent: (e: UiEvent) => void this.emit(e),
          scope: () => ({ scope: 'worker' as const, runId }),
        }),
      ] as never,
      resourceLoader: await makeLoader(t.workDir, this.piSettings, await this.systemPrompt(`${WORKER_PROMPT}\n\n${QUALITY_BAR}`, WORKER_PERMISSION_HINT), [
        this.permissionGate(runId),
        this.thinkingCompat('worker'),
      ]),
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
    // 进度快照跟着工单走：中断时「停在哪张工单」全靠这条
    this.task.progress = {
      ...this.progressSnapshot(),
      orderTitle: run.title,
      runId: run.id,
      updatedAt: Date.now(),
    };
    await this.save();
    await this.emit({ t: 'worker_run', run });
    // 变更记录：这个工单做完，把它这次改动的摘要记一条（只有隔离 worktree 才算得出来）
    if (run.status === 'done') {
      try {
        const ch = await taskChanges(this.task);
        if (ch.available && ch.files.length > 0) {
          await this.deps.store.appendChange(this.task.id, {
            ts: Date.now(),
            runId: run.id,
            title: run.title,
            files: ch.files.length,
            additions: ch.files.reduce((s, f) => s + f.additions, 0),
            deletions: ch.files.reduce((s, f) => s + f.deletions, 0),
            paths: ch.files.slice(0, 20).map((f) => f.path),
          });
        }
      } catch {
        /* 不是 git 仓库、目录没了之类，不影响主流程 */
      }
    }
    // 工单做完就立刻把清单推进一格：把当前 in_progress 标成 done，下一项标成 in_progress。
    // 这样用户不用等主模型再调 update_plan 才看到进度变化；模型后续整体替换仍然有效。
    // 清单已经收尾合上就别再推进：否则又冒出一个「进行中」，界面上永远转圈
    if (run.status === 'done' && this.plan && !this.planClosed) {
      const cur = this.plan.findIndex((it) => it.status === 'in_progress');
      if (cur >= 0) {
        const next = this.plan.map((it) => ({ ...it }));
        next[cur].status = 'done';
        const nxt = next.findIndex((it) => it.status === 'pending');
        if (nxt >= 0) next[nxt].status = 'in_progress';
        this.plan = next;
        await this.emit({ t: 'plan', items: next });
      }
    }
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

  /** 记下这一轮动了哪些文件、有没有做界面实测（主模型和工人的工具事件都从 emit 经过） */
  private noteToolStart(name: string, args: unknown): void {
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    if ((name === 'edit' || name === 'write') && typeof a.path === 'string') this.roundPaths.add(a.path);
    if (name === 'dispatch_worker' && Array.isArray(a.files)) {
      for (const f of a.files) if (typeof f === 'string') this.roundPaths.add(f);
    }
    if (name === 'browser' || name === 'inspect_page') this.roundUsedVisualTool = true;
  }

  /** seq 同步分配；落盘和推送按顺序进行，先落盘后推送。 */
  private emit(event: UiEvent): Promise<void> {
    if (event.t === 'tool_start') this.noteToolStart(event.name, event.args);
    const se: StoredEvent = { taskId: this.task.id, seq: ++this.seq, ts: Date.now(), event };
    this.evChain = this.evChain
      .then(() => this.deps.store.appendEvent(se))
      .catch(() => undefined)
      .then(() => this.deps.hub.publish(se));
    return this.evChain;
  }
}

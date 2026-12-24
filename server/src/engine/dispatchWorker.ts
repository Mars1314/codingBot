import { defineTool } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { WorkerPool, type WorkerSlots } from './workerPool.js';
import { MAX_BATCH_ORDERS, validateDependencies } from './workGraph.js';
import { DEFAULT_WORKER_LIMITS } from '../storage/settingsStore.js';
import type { UiEvent, WorkerRun } from '../types.js';
import type { CheckRun } from '../storage/checkCommands.js';
import { assistantText, bashExitCode, lastAssistantError, progressMark, toolPreview, toolResultText } from './pi.js';
import type { PiSession } from './pi.js';
import { RESUME_NUDGE, limitedAdvice, makeRetryReporter, promptWithRecovery, sleepAbortable } from './resilience.js';
import type { RecoveryPolicy } from './resilience.js';
import { qualityBars } from './prompts.js';
import { guardAdvice } from './promptsWorker.js';
import { WorkerGuard, guardPolicyFor, shouldKickSilent } from './workerGuard.js';
import type { GuardPolicy, GuardVerdict } from './workerGuard.js';

export interface DispatchCtx {
  createWorkerSession: (title: string, runId: string) => Promise<PiSession>;
  /**
   * 工人上下文预算 + 看门狗策略。contextWindow 用来判断「这张工单是不是太大了」，
   * 测试可以注入更激进的策略和假时钟。
   */
  guard?: { contextWindow?: number | null; policy?: GuardPolicy; tickMs?: number; now?: () => number };
  /** 每次状态变化都会调用，传入的是快照 */
  onRunUpdate: (run: WorkerRun) => void;
  /**
   * 派工结束后给班头补一句清单提醒：没写 step、清单已按派工对齐、这一步的工单进度。
   * 返回 null 表示不用提醒；怎么拼进工具返回值由调用方决定。
   */
  planNote?: (runs: WorkerRun[]) => string | null;
  onEvent: (e: UiEvent) => void;
  addWorkerCost: (usd: number) => void;
  /** 打工会话创建后、结束后分别调用，用于让 TaskRunner 在中止时直接停掉它 */
  onWorkerSession?: (s: PiSession | null) => void;
  /** 这张工单的工人结束了，指名告诉 TaskRunner：并行时它要按会话对象移除，光靠 null 分不清是谁 */
  onWorkerSessionEnd?: (s: PiSession) => void;
  /** 班头会话的结果队列。外部 MCP 同步调用不传，保持合并返回。 */
  inbox?: WorkerInbox;
  roundSignal?: () => AbortSignal | undefined;
  /** 同一个任务里最多几张工单同时跑，超出的排队 */
  maxParallel?: number;
  /** 断线自愈参数。测试里设成很小的值，避免真等 */
  recovery?: { policy?: Partial<RecoveryPolicy>; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number };
  /** 模型静默多久自动重发（同一个会话里重发，不算新工单）。测试里设成几百毫秒 */
  silentRetry?: { afterMs?: number; max?: number; netPollMs?: number; netCapMs?: number };
  /**
   * 自动重发前先诊断模型服务通不通。
   * reachable=false 时先等网络恢复（不算失败次数）；true 才把请求重发一次。
   */
  probe?: () => Promise<{ reachable: boolean; reason: string }>;
  /** 工人遇到自适应思考格式报错时，记住该模型并允许重跑一次 */
  onWorkerAdaptiveThinkingError?: (errorMessage: string) => boolean;
  /** 工人的工作目录：用来在派工结束后取真实 diff，供班头按事实验收 */
  workDir?: () => string;
  /** 工作区现状（上次中断留下的改动）：派工时带给工人，避免它把已做的重做一遍 */
  existingChanges?: () => Promise<string>;
  /**
   * 工人模型服务的熔断器：连续几张工单都因为模型服务出错没跑成，就不再派新工单，
   * 免得班头一遍遍原样重派、白白消耗（本机记录里有 25 分钟连撞 16 次 503 的情况）。
   */
  breaker?: ServiceBreaker;
  /**
   * 工人跑完一条 bash 命令（带退出码、耗时、输出末尾）。TaskRunner 用它把成功的构建 / 测试命令记进项目的
   * 「跑得通的检查命令」，下一张工单不用再摸索怎么构建、也能挑最快的那条。
   */
  onCommandDone?: (run: CheckRun) => void;
}

/**
 * 工人模型服务的熔断器。只数「模型服务出错」导致的失败（503 无可用通道、401、403、连续重试失败），
 * 工单写得不好、看门狗中断、用户中止都不算；有一张工单跑成功就清零。每一轮开始时由 TaskRunner 重置。
 */
export class ServiceBreaker {
  private streak = 0;
  private last = '';
  private announced = false;

  constructor(private readonly limit = 3) {}

  ok(): void {
    this.streak = 0;
    this.announced = false;
  }

  fail(reason: string): void {
    this.streak += 1;
    this.last = reason.replace(/\s+/g, ' ').slice(0, 200);
  }

  reset(): void {
    this.ok();
  }

  /** 熔断时返回原因（最近一次的报错），否则 null */
  tripped(): string | null {
    return this.streak >= this.limit ? this.last || '模型服务出错' : null;
  }

  /** 熔断后只提示用户一次 */
  shouldAnnounce(): boolean {
    if (!this.tripped() || this.announced) return false;
    this.announced = true;
    return true;
  }

  get count(): number {
    return this.streak;
  }
}

/** 熔断时给班头的话：别再派，告诉用户怎么处理 */
export function breakerText(reason: string, count: number): string {
  return `工人模型连续 ${count} 张工单都因为模型服务出错没跑成（最近一次：${reason}）。程序已经停止派新工单：不要再派工，也不要拆单重试，那只会继续失败。现在收尾：在总结里告诉用户工人模型暂时不可用，请检查中转站状态和余额，或者在设置里换一个工人模型，然后点「继续」。`;
}

/** 工人没按格式交汇报时补问一次 */
export const REPORT_NUDGE =
  '你还没有按工单要求的格式交汇报。现在不要再改文件，也不要再跑命令，直接按下面的格式写汇报（每一项都要写，没有就写「无」）：\n## 汇报\n- 状态：完成 / 未完成\n- 改动文件：…\n- 质量自检：…\n- 可审查地址：…\n- 做过的验证：（命令及结果）\n- 做出的假设：…\n- 未解决的问题：…';

export function hasStructuredReport(text: string): boolean {
  return /##\s*汇报/.test(text) && /状态\s*[*_]*\s*[：:]/.test(text.replace(/[*_`]/g, ''));
}

/**
 * 程序附在派工结果里的两段的标题开头。班头上下文瘦身（contextTrim.ts）按这两个开头认出段落，
 * 上下文太长时把旧的 diff 和命令明细清掉、汇报留下；改这里的字会连带影响那边。
 */
export const CHANGES_HEAD = '## 实际改动（程序从 git 取的';
export const COMMANDS_HEAD = '## 程序记录的命令（工人实际执行的，不是它的自述）';

const MAX_SUMMARY = 4000;
/** 同一个任务里默认最多几张工单同时跑 */
const DEFAULT_MAX_PARALLEL = DEFAULT_WORKER_LIMITS.maxParallelWorkers;

/** 连续失败达到上限：不是工单写坏了，停止重发，交给上层收尾 */
class ConsecutiveFails extends Error {
  constructor(public readonly count: number) {
    super(`打工模型连续 ${count} 次请求都没有成功`);
    this.name = 'ConsecutiveFails';
  }
}

/** 并发名额池。dispatch_worker 和 dispatch_batch 共用同一个，才能一起排在同一个上限里 */
export type SlotPool = WorkerSlots;

export function createSlotPool(max: number = DEFAULT_MAX_PARALLEL, dir = process.cwd()): SlotPool {
  return new WorkerPool(() => ({ maxParallelWorkers: max, maxTotalWorkers: max })).forTask('local', dir);
}

/** 一张工单的参数结构：dispatch_worker 和 dispatch_batch 的 orders 共用同一份 */
const ORDER_FIELDS = {
  title: Type.String({ description: '工单标题' }),
  instructions: Type.String({ description: '具体要做什么' }),
  files: Type.Array(Type.String(), { description: '允许修改的文件或目录' }),
  acceptance: Type.String({
    description:
      '验收标准：必须是可执行的命令或可观察的结果，只覆盖这张工单改到的范围（例如「vitest run 改到的测试文件 全绿」「mvn -q test -pl 模块 -Dtest=测试类 通过」「inspect_page 无必修问题」）。整个项目的构建和测试等这一批工单收齐后用 run_check 跑一次，不要每张工单都跑一遍整套。禁止写"功能正常"这类空话。',
  }),
  plan: Type.Array(Type.String(), {
    description:
      '施工方案：按顺序的步骤，每步写清「动哪个文件、把什么改成什么」。至少 2 步，每步至少 10 字；程序会校验，太含糊直接打回。',
  }),
  evidence: Type.String({
    description:
      '现场情报：你已读到的现状（文件路径 + 行号 + 关键代码片段、用户原话要点）。工人看不到你和用户的对话，不写就只能猜，猜完必返工。',
  }),
  quality: Type.Optional(
    Type.String({
      description:
        '这张工单的质量要求（有界面时必填）：具体到什么样算好，例如"卡片间距统一 12px、底部工具栏不换行、1280 窄屏无横向滚动"。程序还会自动附上通用质量底线。',
    }),
  ),
  step: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        '这张工单属于任务清单（update_plan）的第几步，从 1 开始。有清单时必须填：程序据此把清单的「进行中」对到真实在做的那一步，并显示这一步的工单进度。',
    }),
  ),
};
const ORDER_PARAMS = Type.Object({
  ...ORDER_FIELDS,
  background: Type.Optional(Type.Boolean({ description: '设为 true 立即返回，稍后用 wait_workers 收取结果。' })),
});

export function buildWorkOrder(p: { title: string; instructions: string; files: string[]; acceptance: string; quality?: string }): string {
  const files = p.files.length > 0 ? p.files.map((f) => `- ${f}`).join('\n') : '（未限定，请只改与工单直接相关的文件）';
  const quality = p.quality?.trim() ? `\n\n## 这张工单的质量要求\n${p.quality.trim()}` : '';
  // 质量底线由程序强制附上：主模型经常只写"能跑就行"，不靠它自觉
  return `# 工单：${p.title}\n\n## 说明\n${p.instructions}\n\n## 允许修改的文件\n${files}\n\n## 验收标准（必须可执行、可观察）\n${p.acceptance}${quality}\n\n${qualityBars(p)}`;
}

function newRunId(): string {
  return `r_${randomUUID().replaceAll('-', '')}`;
}

/**
 * 执行一张工单：派工、看门狗、断线续做、命令记录全在这里。
 * dispatch_worker 和 dispatch_batch 都走这一条路，行为完全一致。
 *
 * batch：这批工单的批次信息，写进 run 供界面并排分组。
 * opts.runId：批次要提前把 runId 告诉界面，所以支持外部指定。
 * opts.skipDiff：同一批次的多张工单共用一个工作目录，各自取 diff 会混进别人的改动，
 *   所以批内跳过，整批跑完再取一次合并 diff。
 */
interface OrderResult {
  ok: boolean;
  text: string;
  run: WorkerRun;
  commands: RecordedCommand[];
}

async function runOrder(
  ctx: DispatchCtx,
  slots: SlotPool,
  params: WorkOrderInput,
  signal: AbortSignal | undefined,
  batch?: { id: string; index: number },
  opts?: { runId?: string; skipDiff?: boolean; parents?: Promise<OrderResult>[] },
): Promise<OrderResult> {
  const run: WorkerRun = {
    id: opts?.runId ?? newRunId(),
    title: params.title,
    files: params.files,
    ...(params.dependsOn?.length ? { dependsOn: [...new Set(params.dependsOn)], waitingFor: 'dependency' } : {}),
    status: 'running',
    sessionFile: null,
    cost: 0,
    startedAt: Date.now(),
    endedAt: null,
    summary: null,
    ...(batch ? { batchId: batch.id, batchIndex: batch.index } : {}),
    ...(typeof params.step === 'number' ? { step: params.step } : {}),
  };
  // 工人实际跑过的命令和退出码，由程序记录：班头验收看这个，而不是听工人说「测试都过了」
  const commands: RecordedCommand[] = [];
  const fail = (text: string) => ({ ok: false, text, run, commands });
  /** 模型服务出错导致的失败：记进熔断器 */
  const failService = (text: string, reason: string) => {
    ctx.breaker?.fail(reason);
    return fail(text);
  };
  const publish = () => ctx.onRunUpdate({ ...run });
  const skip = (reason: string) => {
    delete run.waitingFor;
    run.status = 'aborted';
    run.summary = reason;
    run.endedAt = Date.now();
    publish();
    return fail(reason);
  };
  // 工人模型已经连续出错：不再开新工人，直接告诉班头停手
  const broken = ctx.breaker?.tripped();
  if (broken) {
    if (ctx.breaker!.shouldAnnounce()) {
      ctx.onEvent({
        t: 'diagnosis',
        title: '工人模型暂时不可用，已停止派工',
        detail: broken,
        actions: [`连续 ${ctx.breaker!.count} 张工单都因为模型服务出错没跑成，后面的工单不再启动，免得白白消耗班头`],
        advice: ['检查中转站状态和余额', '或者在设置 → 模型 里换一个工人模型', '处理好后点「继续」'],
      });
    }
    return skip(breakerText(broken, ctx.breaker!.count));
  }
  try {
    if (opts?.parents?.length) {
      publish();
      const parents = await Promise.all(opts.parents);
      if (signal?.aborted) return skip('工单被用户中止');
      const failed = parents.filter((p) => !p.ok);
      if (failed.length) {
        const numbers = failed.map((p) => (p.run.batchIndex ?? 0) + 1);
        return skip(`前置工单 ${numbers.join('、')} 未成功，本工单未启动。请先处理前置问题。`);
      }
      // 前置结果只当作参考，仍由工人重新读当前文件。
      const notes = parents.map((p) => `工单 ${p.run.batchIndex! + 1}「${p.run.title}」：${p.text.slice(0, 1000)}`);
      params = { ...params, evidence: `${params.evidence}\n前置工单汇报（请复核文件现状）：\n${notes.join('\n').slice(0, 4000)}` };
      delete run.waitingFor;
    }

    const grant = slots.acquire(signal, (reason) => {
      run.waitingFor = reason;
      publish();
    }, params.files, run.id);
    if (!run.waitingFor) publish();
    if (!await grant) return skip('工单被用户中止');
    if (signal?.aborted) {
      slots.release(run.id);
      return skip('工单被用户中止');
    }
    if (run.waitingFor) {
      delete run.waitingFor;
      publish();
    }
  } catch (e) {
    slots.release(run.id);
    return skip(`工单调度失败：${e instanceof Error ? e.message : String(e)}`);
  }

  let worker: PiSession | null = null;
  let unsubscribe: () => void = () => undefined;
  let guardTimer: ReturnType<typeof setInterval> | null = null;
  // 看门狗判定的结果：中断是异步发生的，成功/抛错两条路都得认它
  const guardState: { verdict: GuardVerdict | null } = { verdict: null };
  // 中止到达时会话可能还没真正开跑（那时 abort() 对空转会话是空操作），所以除了立刻掐，
  // 还留一个标记：等工人一动起来，第一件事就是再掐一次
  let abortRequested = false;
  let abortPushed = false;
  const pushAbort = () => {
    if (!abortRequested || abortPushed || !worker) return;
    abortPushed = true;
    void worker.abort();
  };
  const onAbort = () => {
    abortRequested = true;
    pushAbort();
  };
  try {
    worker = await ctx.createWorkerSession(params.title, run.id);
    run.sessionFile = worker.sessionFile ?? null;
    publish();
    ctx.onWorkerSession?.(worker);
    // 看门狗：卡死 / 死循环 / 工单太大（上下文被压缩）三种情况要主动掐断，
    // 别让它一直烧钱或者带着已经失真的记忆继续干。
    const guard = new WorkerGuard(
      ctx.guard?.policy ?? guardPolicyFor(ctx.guard?.contextWindow),
      ctx.guard?.now ?? Date.now,
      ctx.guard?.contextWindow ?? null,
    );
    // 巡检间隔：默认 5 秒；测试用环境变量压到毫秒级，免得白等
    const tickMs = ctx.guard?.tickMs ?? (Number(process.env.CODINGBOT_GUARD_TICK_MS) || 5000);
    // 模型静默重发：请求挂住既没输出也没报错时，等 afterMs 就掐掉，先诊断原因再重发，
    // 而不是干等到看门狗判卡死。连不上模型服务时先等网络恢复，这段时间不算失败次数。
    const silent = {
      afterMs: ctx.silentRetry?.afterMs ?? (Number(process.env.CODINGBOT_SILENT_RETRY_MS) || 90_000),
      max: ctx.silentRetry?.max ?? 5,
      netPollMs: ctx.silentRetry?.netPollMs ?? 10_000,
      netCapMs: ctx.silentRetry?.netCapMs ?? 30 * 60_000,
    };
    // 用户中止和自动重发要分得清：前者叫停整张工单，后者只是把失败的请求再发一次
    let silentKick = false;
    // 连续失败次数：静默重发和断线重试共用。收到一次真实进展（文字/思考/工具结束）就清零，
    // 这样「连续 N 次」才是真的连续；中途恢复过就不该算到这张工单头上。
    let consecutiveFails = 0;
    let lastFailure = { reason: '模型没有响应', diagnosis: '' };
    // 自动重发期间忽略上一次被掐掉的请求迟到的事件，否则会误判成「已恢复」
    let ignoreProgress = false;
    // 发过自己的 retry wait 之后置位，收到第一条真实输出时补一条 recovered
    let customWaitPending = false;
    // 还在跑的工具数：有人跑长命令时不算「模型静默」，也不算卡死
    let openTools = 0;
    // 这张工单一共调过几次工具：真动过手却没按格式交汇报，才值得补问一次
    let toolCalls = 0;
    // 是否真的有一个请求在飞：只有这时掐掉才算「卡住的请求」，等网络/退避期间不该再掐
    let promptInFlight = false;
    let lastActivity = Date.now();
    const consecutiveText = () =>
      `打工模型连续 ${consecutiveFails} 次请求都没有成功（最后一次原因：${lastFailure.reason}；诊断：${lastFailure.diagnosis || '无'}）。这是模型服务的问题，不是工单写得不好，不要拆单重写；可以原样再派一次，或换一个工人模型。`;
    const failConsecutive = () => {
      const text = consecutiveText();
      run.status = 'error';
      run.summary = text.slice(0, MAX_SUMMARY);
      return failService(text, `${lastFailure.reason}${lastFailure.diagnosis ? `（${lastFailure.diagnosis}）` : ''}`);
    };
    const probeOnce = async (): Promise<{ reachable: boolean; reason: string }> => {
      if (!ctx.probe) return { reachable: true, reason: '' };
      try {
        const r = await ctx.probe();
        return { reachable: !!r?.reachable, reason: r?.reason || '' };
      } catch {
        // 诊断本身坏了不能挡住重发：按能连通处理
        return { reachable: true, reason: '无法诊断' };
      }
    };
    const emitCustomWait = (reason: string, detail: string) => {
      customWaitPending = true;
      ctx.onEvent({
        t: 'retry',
        scope: 'worker',
        runId: run.id,
        phase: 'wait',
        attempt: Math.max(1, consecutiveFails),
        maxAttempts: silent.max,
        delayMs: 0,
        retryAt: Date.now(),
        reason,
        detail,
      });
    };
    /** 连不上就先等网络，每 netPollMs 诊断一次；等待本身不算失败，超过总上限才算一次 */
    const waitForNetwork = async (reason: string): Promise<'reachable' | 'aborted' | 'capped'> => {
      let waited = 0;
      let why = reason;
      for (;;) {
        if (abortRequested || signal?.aborted) return 'aborted';
        emitCustomWait(`连不上模型服务：${why}，等网络恢复后自动重发`, `诊断：${why}（已等 ${Math.round(waited / 1000)} 秒）`);
        await sleepAbortable(silent.netPollMs, signal);
        if (abortRequested || signal?.aborted) return 'aborted';
        // 诊断等待期间没有请求在飞：刷新活动时间，别让看门狗把它当成「请求卡住」再掐一次
        lastActivity = Date.now();
        waited += silent.netPollMs;
        if (waited >= silent.netCapMs) return 'capped';
        const d = await probeOnce();
        if (d.reachable) return 'reachable';
        why = d.reason || why;
      }
    };
    /** 重发前诊断一次：连不上就等网络（不计失败），能连通说明是请求卡住/流断了 */
    const diagnose = async (): Promise<{ status: 'reachable' | 'aborted' | 'capped'; reason: string }> => {
      const d = await probeOnce();
      if (d.reachable) return { status: 'reachable', reason: d.reason || '能连通' };
      const net = await waitForNetwork(d.reason || '连接失败');
      if (net === 'reachable') return { status: 'reachable', reason: `${d.reason || '连接失败'}（等待后已恢复）` };
      return { status: net, reason: d.reason || '连接失败' };
    };
    // 判定成立就立刻掐断：既在巡检里判，也在每个事件后立刻判，
    // 免得工人在一个巡检间隔里把死循环刷完、跑完了才被看见。
    const trip = (v: GuardVerdict) => {
      if (guardState.verdict) return;
      guardState.verdict = v;
      ctx.onEvent({ t: 'assistant_delta', scope: 'worker', runId: run.id, delta: `\n\n⚠ ${v.text}，正在中断这个工单。\n` });
      try {
        void worker?.abort();
      } catch {
        /* ignore */
      }
    };
    guardTimer = setInterval(() => {
      const v = guard.check(openTools);
      if (v) {
        trip(v);
        return;
      }
      // 没有工具在跑却超过 afterMs 没动静：判定为上游请求挂住，掐掉并标记重发
      const at = Date.now();
      const kick = shouldKickSilent({
        openTools,
        idleMs: at - lastActivity,
        afterMs: silent.afterMs,
        retries: consecutiveFails,
        max: silent.max,
        aborted: abortRequested || !!signal?.aborted,
        tripped: !!guardState.verdict,
      });
      if (!kick || silentKick) return;
      // 没有请求在飞（正在退避/等网络）时，掐了也没有意义，反而会让重发计数多算一次
      if (!promptInFlight) return;
      silentKick = true;
      ignoreProgress = true;
      try {
        void worker?.abort();
      } catch {
        /* ignore */
      }
    }, tickMs);
    guardTimer.unref?.();

    let thinkingStarted = 0;
    const reporter = makeRetryReporter((e) => ctx.onEvent(e), 'worker', run.id, ctx.recovery?.now);
    unsubscribe = worker.subscribe((e) => {
      pushAbort();
      lastActivity = Date.now();
      if (e.type === 'tool_execution_start') openTools += 1;
      else if (e.type === 'tool_execution_end') {
        openTools = Math.max(0, openTools - 1);
        toolCalls += 1;
      }
      // 真实进展：文字/思考真正流出来，或一个工具跑完。只有这些才把连续失败清零
      const realProgress =
        e.type === 'tool_execution_end' ||
        (e.type === 'message_update' &&
          (e.assistantMessageEvent.type === 'text_delta' || e.assistantMessageEvent.type === 'thinking_delta'));
      const failsBefore = consecutiveFails;
      if (realProgress && !ignoreProgress) consecutiveFails = 0;
      // 静默重发后，第一条真正带内容的输出到了才算恢复。上一次请求被掐掉也会产生事件，别把那当成恢复
      const realOutput =
        realProgress ||
        e.type === 'tool_execution_start' ||
        (e.type === 'message_update' && e.assistantMessageEvent.type === 'thinking_start');
      if (customWaitPending && realOutput) {
        customWaitPending = false;
        ctx.onEvent({
          t: 'retry',
          scope: 'worker',
          runId: run.id,
          phase: 'recovered',
          attempt: Math.max(1, failsBefore),
          reason: '已恢复',
        });
      }
      // 任何动静都算「没卡死」；重复操作 / 反复撞同一个错 / 上下文被压缩交给 guard 判
      if (e.type === 'message_update' || e.type === 'message_end') guard.touch();
      else if (e.type === 'tool_execution_start') guard.call(e.toolName, e.args);
      else if (e.type === 'tool_execution_end') guard.error(e.isError ? toolPreview(e.toolName, e.result) : undefined);
      else if (e.type === 'compaction_end') guard.compact();
      const early = guardState.verdict ? null : guard.check(openTools);
      if (early) trip(early);

      switch (e.type) {
        case 'message_update': {
          const a = e.assistantMessageEvent;
          if (a.type === 'text_delta') {
            ctx.onEvent({ t: 'assistant_delta', scope: 'worker', runId: run.id, delta: a.delta });
          } else if (a.type === 'thinking_start') {
            thinkingStarted = Date.now();
          } else if (a.type === 'thinking_delta') {
            ctx.onEvent({ t: 'thinking_delta', scope: 'worker', runId: run.id, delta: a.delta });
          } else if (a.type === 'thinking_end') {
            ctx.onEvent({ t: 'thinking_end', scope: 'worker', runId: run.id, text: a.content, durationMs: thinkingStarted ? Date.now() - thinkingStarted : 0 });
          }
          break;
        }
        case 'message_end':
          if (e.message.role === 'assistant') {
            ctx.onEvent({ t: 'assistant_end', scope: 'worker', runId: run.id, text: assistantText(e.message) });
            const usd = (e.message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total ?? 0;
            if (usd > 0) {
              run.cost += usd;
              ctx.addWorkerCost(usd);
            }
          }
          break;
        case 'tool_execution_start':
          if (e.toolName === 'bash') noteCommandStart(commands, e.toolCallId, e.args);
          ctx.onEvent({ t: 'tool_start', scope: 'worker', runId: run.id, toolCallId: e.toolCallId, name: e.toolName, args: e.args });
          break;
        case 'tool_execution_end':
          {
            const preview = toolPreview(e.toolName, e.result);
            if (e.toolName === 'bash') {
              const c = noteCommandEnd(commands, e.toolCallId, e.result, !!e.isError, preview, e.durationMs);
              if (c?.done && ctx.onCommandDone) {
                ctx.onCommandDone({ command: c.command, exitCode: c.exitCode, durationMs: c.durationMs, output: toolResultText(e.result).slice(-2000) });
              }
            }
            ctx.onEvent({
              t: 'tool_end',
              scope: 'worker',
              toolCallId: e.toolCallId,
              runId: run.id,
              name: e.toolName,
              isError: !!e.isError,
              ...(preview ? { preview } : {}),
              ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
            });
            break;
          }
        case 'auto_retry_start':
          // pi 自带的第一层重试：转发给界面，让用户看到倒计时
          reporter.wait({ attempt: e.attempt, delayMs: e.delayMs, attemptMax: e.maxAttempts, errorMessage: e.errorMessage });
          break;
        case 'auto_retry_end':
          // 失败时什么都不发，由 promptWithRecovery 决定后面还要不要再等
          if (e.success) reporter.recovered({ attempts: e.attempt });
          break;
      }
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    // 断线续做：pi 自带重试用完后，暂时性错误继续按退避等，恢复后在同一个会话里接着做，
    // 不让主模型重新派一次工（那会白白消耗派工次数，也丢掉打工会话已经做好的上下文）。
    // 含糊的工单不带病派工：程序硬拦，比让工人猜着做完再返工便宜得多
    const bad = validateWorkOrder(params as unknown as WorkOrderInput);
    if (bad.length > 0) {
      run.status = 'aborted';
      run.summary = `工单不合格被打回：${bad.join('；')}`.slice(0, MAX_SUMMARY);
      return fail(
        `这张工单不合格，程序直接打回（带病派工只会返工，比你自己干还贵）：\n- ${bad.join('\n- ')}\n\n补齐之后重新派工。`,
      );
    }
    // 上次中断可能已经改了一部分：把现状交给工人，让它接着做而不是重做
    const existing = await ctx.existingChanges?.().catch(() => '');
    const firstOrder = buildWorkOrderStructured({
      ...(params as unknown as WorkOrderInput),
      ...(existing ? { existingChanges: existing } : {}),
    });
    // 中止可能在上面的 await（取工作区现状等）里到达，而那时工人还没开跑：不在这儿拦住，
    // 它就会自己把这张工单跑到底（并行时更容易撞上这个空隙）
    if (abortRequested) {
      run.status = 'aborted';
      run.summary = '已中止';
      return fail('工单被用户中止');
    }
    let pendingTransient: { reason: string; detail: string } | null = null;
    const innerSleep = ctx.recovery?.sleep ?? sleepAbortable;
    // onWait 是同步回调，没法在里面 await 诊断：先把这次失败记下来，真正等待之前再诊断。
    // 连不上就先等网络（不算失败次数），能连通才算一次重发。
    const diagSleep = async (ms: number, sig?: AbortSignal) => {
      const info = pendingTransient;
      pendingTransient = null;
      if (!info) return innerSleep(ms, sig);
      const d = ctx.probe ? await diagnose() : { status: 'reachable' as const, reason: '没有配置诊断' };
      if (d.status === 'aborted') return;
      consecutiveFails += 1;
      lastFailure = { reason: info.reason, diagnosis: d.reason };
      if (consecutiveFails >= silent.max) throw new ConsecutiveFails(consecutiveFails);
      if (ctx.probe) {
        emitCustomWait(
          d.status === 'capped'
            ? `连不上模型服务：${d.reason}，等待网络超时，自动重发 第 ${consecutiveFails}/${silent.max} 次`
            : `模型服务能连通，但请求卡住/流被中断（${d.reason}），自动重发 第 ${consecutiveFails}/${silent.max} 次`,
          `诊断：${d.reason}`,
        );
      } else {
        reporter.wait({ attempt: consecutiveFails, delayMs: ms, errorMessage: info.detail });
      }
      return innerSleep(ms, sig);
    };
    const runPrompt = (prompt: () => Promise<void>) =>
      promptWithRecovery({
        prompt,
        resume: () => worker!.prompt(RESUME_NUDGE),
        lastError: () => lastAssistantError(worker!),
        progress: () => progressMark(worker!),
        signal,
        policy: ctx.recovery?.policy,
        sleep: diagSleep,
        ...(ctx.recovery?.now ? { now: ctx.recovery.now } : {}),
        onWait: (i) => {
          pendingTransient = { reason: i.reason, detail: i.detail };
        },
        onRecovered: (i) => reporter.recovered({ attempts: i.attempts }),
        onGiveUp: (i) => reporter.gaveUp({ attempts: i.attempts, error: i.error, cls: i.cls }),
      });

    // 连续失败到上限时 promptWithRecovery 会从 sleep/onWait 里抛出这个信号，
    // 这里接住，统一按「模型服务的问题」收尾。
    let hitLimit = false;
    const runPromptSafely = async (prompt: () => Promise<void>) => {
      try {
        return await runPrompt(prompt);
      } catch (e) {
        if (e instanceof ConsecutiveFails) {
          hitLimit = true;
          return { error: e.message, attempts: e.count, cls: null };
        }
        throw e;
      }
    };

    promptInFlight = true;
    lastActivity = Date.now();
    let outcome = await runPromptSafely(() => worker!.prompt(firstOrder));
    promptInFlight = false;
    // 模型静默：上一个请求已经被掐掉，这里先诊断原因，再在同一个会话里重发。
    // 用户中止或看门狗判定出别的问题时不重发，交给下面的中止/失败分支处理。
    while (silentKick && !abortRequested && !signal?.aborted && !guardState.verdict && !hitLimit) {
      silentKick = false;
      const d = await diagnose();
      if (d.status === 'aborted') break;
      consecutiveFails += 1;
      lastFailure = { reason: '模型没有响应（请求卡住或流被中断）', diagnosis: d.reason };
      if (consecutiveFails >= silent.max) {
        customWaitPending = false;
        break;
      }
      emitCustomWait(
        d.status === 'capped'
          ? `连不上模型服务：${d.reason}，等待网络超时，自动重发 第 ${consecutiveFails}/${silent.max} 次`
          : `模型服务能连通，但请求卡住/流被中断（${d.reason}），自动重发 第 ${consecutiveFails}/${silent.max} 次`,
        `诊断：${d.reason}`,
      );
      lastActivity = Date.now();
      ignoreProgress = false;
      // 诊断等待期间看门狗可能已经标记过一次：这次重发不算新的掐断，清掉标记
      silentKick = false;
      promptInFlight = true;
      outcome = await runPromptSafely(() => worker!.prompt(RESUME_NUDGE));
      promptInFlight = false;
    }

    if (outcome.error && !hitLimit && !abortRequested && !signal?.aborted && !guardState.verdict &&
        ctx.onWorkerAdaptiveThinkingError?.(outcome.error)) {
      lastActivity = Date.now();
      promptInFlight = true;
      outcome = await runPromptSafely(() => worker!.prompt('思考参数已按模型要求切到自适应格式，请继续执行这张工单。'));
      promptInFlight = false;
    }
    if (signal?.aborted || abortRequested) {
      run.status = 'aborted';
      run.summary = '已中止';
      return fail('工单被用户中止');
    }
    if (guardState.verdict) {
      const v = guardState.verdict;
      run.status = 'aborted';
      run.summary = v.text.slice(0, MAX_SUMMARY);
      return fail(`${v.text}，系统已经中断这个工单。\n\n${guardAdvice(v.kind)}`);
    }
    // 连续失败到上限：这是模型服务的问题，不是工单写得不好，别再拆单重写
    if (hitLimit || consecutiveFails >= silent.max) return failConsecutive();
    const err = outcome.error;
    if (err) {
      run.status = 'error';
      run.summary = err.slice(0, MAX_SUMMARY);
      const advice = outcome.cls === 'limited' ? `\n\n${limitedAdvice()}` : '';
      return failService(
        `打工模型调用失败（这是模型调用的问题，不是工单本身的问题，可以原样再派一次工单）：${err.slice(0, 500)}${advice}`,
        err,
      );
    }
    const lastStop = () => {
      const messages = worker!.messages;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.role === 'assistant') return msg.stopReason;
      }
      return undefined;
    };
    let reason = lastStop();
    let report = (worker.getLastAssistantText() ?? '').trim();
    // 动过手却没按格式交汇报：在它自己的会话里补问一次（便宜模型，只写汇报不再动手），班头验收才有依据。
    // 一个工具都没调过的工单（纯文字回答）补问也问不出东西，不白花这一次
    if (toolCalls > 0 && reason !== 'aborted' && reason !== 'length' && !hasStructuredReport(report) && !abortRequested && !signal?.aborted && !guardState.verdict) {
      promptInFlight = true;
      lastActivity = Date.now();
      const again = await runPromptSafely(() => worker!.prompt(REPORT_NUDGE)).catch(() => ({ error: 'nudge failed' }));
      promptInFlight = false;
      if (signal?.aborted || abortRequested) {
        run.status = 'aborted';
        run.summary = '已中止';
        return fail('工单被用户中止');
      }
      const second = (worker.getLastAssistantText() ?? '').trim();
      // 补问失败或者补出来的更差，就用原来那份
      if (!again.error && second && hasStructuredReport(second)) {
        report = second;
        reason = lastStop();
      }
    }
    // 先检查完整汇报再截断，兼容「- **状态**：未完成」和「**状态：** 部分完成」。
    const failed = /^\s*(?:[-+]\s*)?状态\s*[：:]\s*(?:未完成|部分完成|未通过|失败|受阻|阻塞|已?中止|已?取消|无法完成)/m
      .test(report.replace(/[*_`]/g, ''));
    if (reason === 'aborted') {
      run.status = 'aborted';
      run.summary = '模型响应已中止，工单未完成';
      return fail(run.summary);
    }
    if (!report || failed || reason === 'length') {
      run.status = 'error';
      const message = reason === 'length' ? '模型输出达到长度上限，汇报不完整。\n' + report : report || '工人未提供汇报，无法确认工单完成。';
      run.summary = message.slice(0, MAX_SUMMARY);
      return fail(run.summary);
    }
    run.status = 'done';
    ctx.breaker?.ok();
    const head = report.slice(0, MAX_SUMMARY);
    run.summary = head;
    // 批次内跳过逐张 diff：同一个工作目录下多张工单同时改，逐张取会把别人的改动算进来
    if (opts?.skipDiff) return { ok: true, text: head, run, commands };
    // 先把事实取出来：班头验收要看它到底改了什么，而不是听它说自己做了什么
    const changes = await describeActualChanges(ctx.workDir?.() ?? '', 6000);
    const text = changes
      ? `${head}\n\n${CHANGES_HEAD}，以此为准，别只看汇报）\n${changes}`
      : `${head}\n\n（工作目录不是 git 仓库，或者没有检测到文件改动；验收请以 run_check / inspect_page 的实际结果为准）`;
    const ran = describeCommands(commands);
    return { ok: true, text: `${text}\n\n${ran}`, run, commands };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (signal?.aborted) {
      run.status = 'aborted';
      run.summary = '已中止';
      return fail('工单被用户中止');
    }
    if (guardState.verdict) {
      const v = guardState.verdict;
      run.status = 'aborted';
      run.summary = v.text.slice(0, MAX_SUMMARY);
      return fail(`${v.text}，系统已经中断这个工单。\n\n${guardAdvice(v.kind)}`);
    }
    run.status = 'error';
    run.summary = message.slice(0, MAX_SUMMARY);
    // 建不起工人会话（没配密钥、模型不存在）也是工人模型用不了，计入熔断
    return failService(`派工失败：${message.slice(0, 500)}`, message);
  } finally {
    if (guardTimer) clearInterval(guardTimer);
    signal?.removeEventListener('abort', onAbort);
    try {
      unsubscribe();
      run.endedAt = Date.now();
      publish();
      if (worker) ctx.onWorkerSessionEnd?.(worker);
      ctx.onWorkerSession?.(null);
    } finally {
      try {
        worker?.dispose();
      } catch {
        /* ignore */
      }
      slots.release(run.id);
    }
  }
}

/**
 * 单张派工。shared 是并发名额池：和 dispatch_batch 传同一个对象，才能一起排在同一个上限里。
 * 不传时自己建一个（单测直接调这个工具时用）。
 */
export function makeDispatchWorker(ctx: DispatchCtx, shared?: SlotPool) {
  const maxParallel = Math.max(1, ctx.maxParallel ?? DEFAULT_MAX_PARALLEL);
  // 并发名额在这个实例内共享：同一个任务里的多张工单一起抢，最多 maxParallel 张同时跑
  const slots = shared ?? createSlotPool(maxParallel, ctx.workDir?.());
  return defineTool({
    name: 'dispatch_worker',
    label: '派工',
    description:
      '把一个小工单派给打工模型执行，并返回它的汇报。打工模型看不到你和用户的对话，所以工单必须自包含。一个工单只做一件事。' +
      '工人的上下文窗口可能很小：instructions 要具体到「改哪个文件、第一步做什么、验收命令是什么」，别让它在自己摸索中把上下文烧完；工作量明显超过一处改动时，拆成多张工单。',
    parameters: ORDER_PARAMS,
    // 一条回复里的多张工单要能同时跑：pi 的规则是同一批工具调用里只要有一个声明了
    // sequential，整批都串行执行（agent-loop 的 hasSequentialToolCall），
    // 所以这里必须是 parallel，否则多条 dispatch_worker 只会一张一张跑。
    executionMode: 'parallel',
    async execute(_toolCallId, params, signal) {
      const input = params as unknown as WorkOrderInput;
      const bad = validateWorkOrder(input);
      if (bad.length > 0) {
        const text = `这张工单不合格，程序直接打回（带病派工只会返工，比你自己干还贵）：\n- ${bad.join('\n- ')}\n\n补齐之后重新派工。`;
        const note = ctx.planNote?.([]) ?? null;
        return { content: [{ type: 'text' as const, text: note ? `${text}\n\n${note}` : text }], details: {}, isError: true };
      }
      if (input.dependsOn?.length) return toolReply('单张工单不能引用批次编号，请用 dispatch_batch。', true);
      if (params.background && ctx.inbox) {
        const runId = newRunId();
        const result = runOrder(ctx, slots, input, ctx.roundSignal?.() ?? signal, undefined, { runId, skipDiff: true });
        ctx.inbox.add(input.title, runId, [result]);
        return toolReply(`已派出「${input.title}」，可继续处理独立工作。验收前用 wait_workers 收取汇报。`);
      }
      const r = await runOrder(ctx, slots, input, signal);
      const note = ctx.planNote?.([r.run]) ?? null;
      const text = note ? `${r.text}\n\n${note}` : r.text;
      return { content: [{ type: 'text' as const, text }], details: {}, ...(r.ok ? {} : { isError: true }) };
    },
  });
}

const toolReply = (text: string, error = false) => ({
  content: [{ type: 'text' as const, text }],
  details: {},
  ...(error ? { isError: true } : {}),
});

interface Ticket {
  group: string;
  title: string;
  index: number;
  total: number;
  ready?: OrderResult;
  error?: Error;
  done: Promise<void>;
}

/**
 * 随任务轮次收取工单结果。工具返回后仍然持有每个工单，先完成的可以先交给班头。
 * 班头只有一个会话，所有等待都由工具或主循环发起，工人不会并发调用 session.prompt。
 */
export class WorkerInbox {
  private readonly tickets = new Set<Ticket>();

  get pending(): boolean {
    return this.tickets.size > 0;
  }

  add(title: string, group: string, jobs: Promise<OrderResult>[]): void {
    jobs.forEach((job, index) => {
      const ticket: Ticket = {
        group, title, index, total: jobs.length,
        done: job.then(
          (result) => { ticket.ready = result; },
          (e) => { ticket.error = e instanceof Error ? e : new Error(String(e)); },
        ),
      };
      this.tickets.add(ticket);
    });
  }

  /** 失败退出和中止也必须等会话清理完成，才可以放开工作区。 */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tickets].map((ticket) => ticket.done));
    this.tickets.clear();
  }

  async collect(ctx: DispatchCtx, all: boolean, group?: string): Promise<string> {
    const jobs = [...this.tickets].filter((ticket) => !group || ticket.group === group);
    if (!jobs.length) return '没有待收取的工单。';
    const done = jobs.map((ticket) => ticket.done);
    if (all) await Promise.all(done);
    else if (!jobs.some((ticket) => ticket.ready)) await Promise.race(done);

    const broken = jobs.find((ticket) => ticket.error);
    if (broken) {
      this.tickets.delete(broken);
      throw broken.error;
    }
    const ready = jobs.filter((ticket) => ticket.ready && this.tickets.delete(ticket));
    const results = ready.map((ticket) => ticket.ready!);
    const passed = results.filter((r) => r.ok).length;
    const title = group ? jobs[0].title : '后台工单';
    const sections = ready.map((ticket) => {
      const r = ticket.ready!;
      const status = r.ok ? '完成' : r.run.status === 'aborted' ? '已中止' : '失败';
      const label = group ? '' : `（${ticket.title}）`;
      return `### 工单 ${ticket.index + 1}${label}：${r.run.title}（${status}）\n${r.text}`;
    });
    const remaining = [...this.tickets].map((ticket) => `${ticket.title} #${ticket.index + 1}/${ticket.total}${ticket.ready ? '（已返回）' : ''}`);
    const output = [
      `## 并行派工结果：${title}（${results.length} 张：${passed} 完成 / ${results.length - passed} 失败）`,
      ...sections,
      describeCommands(results.flatMap((r) => r.commands)),
      ctx.planNote?.(results.map((r) => r.run)),
    ];
    if (remaining.length) {
      output.push(`还有 ${remaining.length} 张待收取：${remaining.join('、')}。请先推进无关工作、复核已完成的文件或追加派工。没有可推进的工作时调用 wait_workers，收齐前不能验收或收工。`);
    } else {
      // 多个批次共享工作区，最后一次收取才给出整个工作区的 diff。
      const changes = await describeActualChanges(ctx.workDir?.() ?? '', 8000);
      output.push(`${CHANGES_HEAD}，工作区合并，以此为准）\n${changes || '工作目录不是 git 仓库，或者没有检测到文件改动；验收请以 run_check / inspect_page 的实际结果为准。'}`);
    }
    return output.filter(Boolean).join('\n\n');
  }
}

export function makeWaitWorkers(ctx: DispatchCtx, inbox: WorkerInbox) {
  return defineTool({
    name: 'wait_workers',
    label: '收取工单',
    description: '收取后台工单的新增结果。默认等下一张，有结果立即返回。只剩统一验收时填 all=true 等全部并取合并 diff。',
    parameters: Type.Object({ all: Type.Optional(Type.Boolean()) }),
    executionMode: 'sequential',
    execute: async (_id, params) => toolReply(await inbox.collect(ctx, !!params.all)),
  });
}

export function makeDispatchBatch(ctx: DispatchCtx, shared: SlotPool) {
  return defineTool({
    name: 'dispatch_batch',
    label: '并行派工',
    description: `一次派出 2~${MAX_BATCH_ORDERS} 张工单。独立工单并行，依赖满足即接力。默认收到首批结果就返回，余下工作继续执行。用 wait_workers 收取剩余结果。`,
    parameters: Type.Object({
      title: Type.String({ description: '这一批整体的目标' }),
      step: Type.Optional(Type.Integer({ minimum: 1, description: '默认清单步骤，从 1 开始，可被工单自己的 step 覆盖。' })),
      wait: Type.Optional(Type.Union([Type.Literal('next'), Type.Literal('all'), Type.Literal('background')], {
        description: 'next=等首个结果，all=等全部，background=立即返回，适合还有独立工作时。',
      })),
      orders: Type.Array(Type.Object({
        ...ORDER_FIELDS,
        dependsOn: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), {
          description: '前置工单的编号，从 1 开始，只能引用排在前面的工单。例如 [1] 表示只等第 1 张成功。文件重叠必须排好先后。',
        })),
      }), { minItems: 2, maxItems: MAX_BATCH_ORDERS }),
    }),
    executionMode: 'parallel',
    async execute(_toolCallId, params, signal) {
      const orders = params.orders as WorkOrderInput[];
      if (!Array.isArray(orders) || orders.length < 2 || orders.length > MAX_BATCH_ORDERS) {
        return toolReply(`一次请派 2~${MAX_BATCH_ORDERS} 张工单。`, true);
      }
      const invalid = orders.flatMap((order, i) => {
        const bad = validateWorkOrder(order);
        return bad.length ? [`工单 ${i + 1}「${order?.title ?? ''}」：\n  - ${bad.join('\n  - ')}`] : [];
      });
      if (invalid.length) return toolReply(`这批里有工单不合格，程序直接打回：\n${invalid.join('\n')}`, true);
      const problem = validateDependencies(orders, ctx.workDir?.() ?? process.cwd());
      if (problem) return toolReply(problem, true);

      const batchId = newRunId().replace(/^r_/, 'b_');
      const runIds = orders.map(() => newRunId());
      const batch = { t: 'worker_batch' as const, batchId, title: params.title, runIds };
      ctx.onEvent({ ...batch, status: 'running' });
      const jobs: Promise<OrderResult>[] = [];
      // 每张只等待自己的直接前置，等待期间不创建会话、不拿名额。
      const round = ctx.roundSignal?.() ?? signal;
      for (const [i, order] of orders.entries()) {
        const input = { ...order, step: order.step ?? params.step };
        const parents = [...new Set(order.dependsOn)].map((n) => jobs[n - 1]);
        jobs.push(runOrder(ctx, shared, input, round, { id: batchId, index: i }, { skipDiff: true, runId: runIds[i], parents }));
      }
      void Promise.allSettled(jobs).then(() => ctx.onEvent({ ...batch, status: 'done' }));
      const inbox = ctx.inbox ?? new WorkerInbox();
      inbox.add(params.title, batchId, jobs);
      if (ctx.inbox && params.wait === 'background') {
        return toolReply(`已派出「${params.title}」共 ${jobs.length} 张工单。请继续独立工作，调用 wait_workers 收取结果。`);
      }
      return toolReply(await inbox.collect(ctx, !ctx.inbox || params.wait === 'all', batchId));
    },
  });
}

/**
 * 工单要写到的程度：一个没参与过这个项目的人，只看这张工单也能一次做对。
 * 结构固定成「说明 + 现场情报 + 施工方案 + 允许改的文件 + 验收 + 质量」，缺项由 validateWorkOrder 打回。
 */
export interface WorkOrderInput {
  title: string;
  instructions: string;
  files: string[];
  acceptance: string;
  quality?: string;
  dependsOn?: number[];
  /** 施工方案：按顺序的步骤 */
  plan?: string[];
  /** 现场情报：班头已经查到的现状（文件 + 行号 + 关键代码、用户原话要点） */
  evidence?: string;
  /** 工作区里已有的改动（上次中断留下的）：告诉工人先核对、别重做 */
  existingChanges?: string;
  /** 这张工单属于任务清单的第几步（从 1 开始） */
  step?: number;
}

/** 空话清单：这些写法一律打回，让班头改成可执行/可观察的验收 */
const EMPTY_ACCEPTANCE = /功能正常|没问题|可以了|能用就行|看着没问题|应该没问题/;

export function validateWorkOrder(p: WorkOrderInput): string[] {
  const bad: string[] = [];
  if (!p || typeof p.title !== 'string' || !p.title.trim()) return ['title：必须有工单标题'];
  if ([p.instructions, p.evidence, p.acceptance, p.quality].some((v) => v != null && typeof v !== 'string')) {
    return ['工单说明、验收标准、现场情报和质量要求必须是文字'];
  }
  if (p.step !== undefined && (!Number.isInteger(p.step) || p.step < 1)) return ['step：必须是从 1 开始的整数'];
  const instructions = (p.instructions ?? '').trim();
  const evidence = (p.evidence ?? '').trim();
  const acceptance = (p.acceptance ?? '').trim();
  const plan = Array.isArray(p.plan) ? p.plan.filter((s) => String(s ?? '').trim().length > 0) : [];

  if (!Array.isArray(p.files) || !p.files.length || p.files.some((f) => typeof f !== 'string' || !f.trim())) {
    bad.push('files：必须列出允许修改的文件或目录，空着工人只能乱改');
  }
  if (instructions.length < 30) {
    bad.push('instructions：太短，要写清现状 + 改哪个文件 + 改成什么样（至少 30 字）');
  }
  if (plan.length < 2) {
    bad.push('plan：至少 2 步，按顺序写清先做什么、再做什么（工人照着做，不许让它自己摸索）');
  }
  plan.forEach((step, i) => {
    if (typeof step !== 'string' || step.trim().length < 10) bad.push(`plan[${i}]：太含糊，写清「哪个文件、把什么改成什么」`);
  });
  if (evidence.length < 30) {
    bad.push('evidence：把已查到的现场写进来（文件 + 行号 + 关键代码 / 用户原话），不能让工人猜（至少 30 字）');
  }
  if (acceptance.length < 8) {
    bad.push('acceptance：必须写可执行的命令或可观察的结果');
  } else if (EMPTY_ACCEPTANCE.test(acceptance)) {
    bad.push('acceptance：这是空话，写可执行命令或可观察结果，只覆盖这张工单的范围（「vitest run 改到的测试文件 全绿」「inspect_page 无必修问题」）');
  }
  return bad;
}

/** 拼给工人看的第一条消息。顺序很重要：先讲清现状，再给方案，最后给范围和验收。 */
export function buildWorkOrderStructured(p: WorkOrderInput): string {
  const files =
    p.files.length > 0 ? p.files.map((f) => `- ${f}`).join('\n') : '（未限定，只改与工单直接相关的文件）';
  const evidence = (p.evidence ?? '').trim();
  const existingChanges = (p.existingChanges ?? '').trim();
  // 上次中断留下的改动并进「现场情报」：工人一眼看到工作区现在什么样，已完成的部分不许重做
  const evidenceWithState = [
    evidence,
    existingChanges
      ? `工作区里已经有这些改动（可能是上次中断留下的，先核对；已完成的部分不要重做）：\n${existingChanges}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const plan = (p.plan ?? []).filter((s) => String(s ?? '').trim().length > 0);
  const quality = (p.quality ?? '').trim();

  const parts = [
    `# 工单：${p.title}`,
    `## 要做什么\n${p.instructions.trim()}`,
    evidenceWithState ? `## 现场情报（班头已经查过，不必重新摸索）\n${evidenceWithState}` : '',
    plan.length > 0 ? `## 施工方案（按顺序做，不要跳步）\n${plan.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
    `## 允许修改的文件\n${files}`,
    `## 验收标准（必须自己先验证过）\n${p.acceptance.trim()}`,
    quality ? `## 这张工单的质量要求\n${quality}` : '',
    // 质量底线由程序附上：通用的每张都带，界面 / 图形的只在工单涉及时才带
    qualityBars(p),
  ];
  return parts.filter(Boolean).join('\n\n');
}

/**
 * 从工作目录取「实际改了什么」。班头验收看事实，不看工人的自我汇报。
 * 不是 git 仓库时返回空串——不算错，验收改看 run_check / inspect_page 的结果。
 */
export async function describeActualChanges(dir: string, maxChars = 6000): Promise<string> {
  if (!dir) return '';
  const git = (args: string[]) =>
    new Promise<string>((resolve) => {
      execFile(
        'git',
        ['-c', 'core.quotepath=false', '-C', dir, ...args],
        { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => resolve(err ? '' : String(stdout)),
      );
    });
  const [status, stat, diff] = await Promise.all([
    git(['status', '--porcelain']),
    git(['diff', '--stat']),
    git(['diff', '--unified=2']),
  ]);
  if (!status.trim() && !diff.trim()) return '';
  const parts: string[] = [];
  if (status.trim()) parts.push(`改动文件清单（git status）：\n${status.trim()}`);
  if (stat.trim()) parts.push(`改动量（git diff --stat）：\n${stat.trim()}`);
  if (diff.trim()) {
    const body = diff.length > maxChars ? `${diff.slice(0, maxChars)}\n…（diff 太长已截断）` : diff;
    parts.push(`实际 diff：\n${body}`);
  }
  return parts.join('\n\n');
}

/** 程序记下的一条工人命令 */
export interface RecordedCommand {
  id: string;
  command: string;
  done: boolean;
  exitCode: number | null;
  isError: boolean;
  tail: string;
  /** 命令跑了多久；没跑完或事件里没带是 null */
  durationMs?: number | null;
}

function noteCommandStart(list: RecordedCommand[], id: string, args: unknown): void {
  const command = typeof (args as { command?: unknown })?.command === 'string' ? (args as { command: string }).command : '';
  list.push({ id, command, done: false, exitCode: null, isError: false, tail: '', durationMs: null });
}

function noteCommandEnd(
  list: RecordedCommand[],
  id: string,
  result: unknown,
  isError: boolean,
  preview: string | undefined,
  durationMs?: number,
): RecordedCommand | null {
  const c = list.find((x) => x.id === id);
  if (!c) return null;
  c.done = true;
  c.isError = isError;
  // 退出码：超时、被中止时没有（见 bashExitCode）
  c.exitCode = bashExitCode(result, isError);
  c.tail = (preview ?? '').replace(/\s+/g, ' ').trim();
  c.durationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null;
  return c;
}

/** 拼进派工结果的「程序记录的命令」。没跑过任何命令也要明说：工人说测试通过了，但一条命令都没跑过，就是没测 */
export function describeCommands(list: RecordedCommand[], max = 10): string {
  const head = COMMANDS_HEAD;
  if (list.length === 0) return `${head}\n工人这次没有执行任何命令（没有跑过测试、构建或脚本）。`;
  const shown = list.slice(-max);
  const lines = shown.map((c) => {
    const cmd = c.command.replace(/\s+/g, ' ').trim().slice(0, 160) || '（空命令）';
    const status = !c.done
      ? '没有执行完（被中断）'
      : c.exitCode === 0
        ? '成功，退出码 0'
        : c.exitCode !== null
          ? `失败，退出码 ${c.exitCode}`
          : c.isError
            ? '失败（超时、被中止或没能启动）'
            : '结束（没有退出码）';
    const tail = c.tail ? `。输出末尾：${c.tail.slice(-160)}` : '';
    return `- \`${cmd}\` → ${status}${tail}`;
  });
  const more = list.length > shown.length ? `\n（前面还有 ${list.length - shown.length} 条，只列最后 ${max} 条）` : '';
  return `${head}\n${lines.join('\n')}${more}`;
}

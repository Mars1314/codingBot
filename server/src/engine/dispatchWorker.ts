import { defineTool } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { Type } from 'typebox';
import type { UiEvent, WorkerRun } from '../types.js';
import { assistantText, lastAssistantError, progressMark, toolPreview } from './pi.js';
import type { PiSession } from './pi.js';
import { RESUME_NUDGE, limitedAdvice, makeRetryReporter, promptWithRecovery } from './resilience.js';
import type { RecoveryPolicy } from './resilience.js';
import { qualityBars } from './prompts.js';
import { guardAdvice } from './promptsWorker.js';
import { WorkerGuard, guardPolicyFor } from './workerGuard.js';
import type { GuardPolicy, GuardVerdict } from './workerGuard.js';

export interface DispatchCtx {
  /** 已派工次数（含已结束的） */
  runCount: () => number;
  maxRuns: () => number;
  createWorkerSession: (title: string, runId: string) => Promise<PiSession>;
  /**
   * 工人上下文预算 + 看门狗策略。contextWindow 用来判断「这张工单是不是太大了」，
   * 测试可以注入更激进的策略和假时钟。
   */
  guard?: { contextWindow?: number | null; policy?: GuardPolicy; tickMs?: number; now?: () => number };
  /** 每次状态变化都会调用，传入的是快照 */
  onRunUpdate: (run: WorkerRun) => void;
  onEvent: (e: UiEvent) => void;
  addWorkerCost: (usd: number) => void;
  /** 打工会话创建后、结束后分别调用，用于让 TaskRunner 在中止时直接停掉它 */
  onWorkerSession?: (s: PiSession | null) => void;
  /** 断线自愈参数。测试里设成很小的值，避免真等 */
  recovery?: { policy?: Partial<RecoveryPolicy>; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number };
  /** 工人的工作目录：用来在派工结束后取真实 diff，供班头按事实验收 */
  workDir?: () => string;
  /** 工作区现状（上次中断留下的改动）：派工时带给工人，避免它把已做的重做一遍 */
  existingChanges?: () => Promise<string>;
}

const MAX_SUMMARY = 4000;

export function buildWorkOrder(p: { title: string; instructions: string; files: string[]; acceptance: string; quality?: string }): string {
  const files = p.files.length > 0 ? p.files.map((f) => `- ${f}`).join('\n') : '（未限定，请只改与工单直接相关的文件）';
  const quality = p.quality?.trim() ? `\n\n## 这张工单的质量要求\n${p.quality.trim()}` : '';
  // 质量底线由程序强制附上：主模型经常只写"能跑就行"，不靠它自觉
  return `# 工单：${p.title}\n\n## 说明\n${p.instructions}\n\n## 允许修改的文件\n${files}\n\n## 验收标准（必须可执行、可观察）\n${p.acceptance}${quality}\n\n${qualityBars(p)}`;
}

function newRunId(): string {
  return `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function makeDispatchWorker(ctx: DispatchCtx) {
  return defineTool({
    name: 'dispatch_worker',
    label: '派工',
    description:
      '把一个小工单派给打工模型执行，并返回它的汇报。打工模型看不到你和用户的对话，所以工单必须自包含。一个工单只做一件事。' +
      '工人的上下文窗口可能很小：instructions 要具体到「改哪个文件、第一步做什么、验收命令是什么」，别让它在自己摸索中把上下文烧完；工作量明显超过一处改动时，拆成多张工单。',
    parameters: Type.Object({
      title: Type.String({ description: '工单标题' }),
      instructions: Type.String({ description: '具体要做什么' }),
      files: Type.Array(Type.String(), { description: '允许修改的文件或目录' }),
      acceptance: Type.String({
        description: '验收标准：必须是可执行的命令或可观察的结果（例如"npm test 全绿"、"inspect_page issues=0"）。禁止写"功能正常"这类空话。',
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
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, signal) {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });

      if (ctx.runCount() >= ctx.maxRuns()) {
        return fail(`已达到最大派工次数（${ctx.maxRuns()}），不能再派工。请根据现有结果向用户收尾。`);
      }
      const run: WorkerRun = {
        id: newRunId(),
        title: params.title,
        status: 'running',
        sessionFile: null,
        cost: 0,
        startedAt: Date.now(),
        endedAt: null,
        summary: null,
      };
      const publish = () => ctx.onRunUpdate({ ...run });
      publish();

      let worker: PiSession | null = null;
      let unsubscribe: () => void = () => undefined;
      let guardTimer: ReturnType<typeof setInterval> | null = null;
      // 看门狗判定的结果：中断是异步发生的，成功/抛错两条路都得认它
      const guardState: { verdict: GuardVerdict | null } = { verdict: null };
      const onAbort = () => {
        void worker?.abort();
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
          const v = guard.check();
          if (v) trip(v);
        }, tickMs);
        guardTimer.unref?.();

        let thinkingStarted = 0;
        const reporter = makeRetryReporter((e) => ctx.onEvent(e), 'worker', run.id, ctx.recovery?.now);
        // 工人实际跑过的命令和退出码，由程序记录：班头验收看这个，而不是听工人说「测试都过了」
        const commands: RecordedCommand[] = [];
        unsubscribe = worker.subscribe((e) => {
          // 任何动静都算「没卡死」；重复操作 / 反复撞同一个错 / 上下文被压缩交给 guard 判
          if (e.type === 'message_update' || e.type === 'message_end') guard.touch();
          else if (e.type === 'tool_execution_start') guard.call(e.toolName, e.args);
          else if (e.type === 'tool_execution_end') guard.error(e.isError ? toolPreview(e.toolName, e.result) : undefined);
          else if (e.type === 'compaction_end') guard.compact();
          const early = guardState.verdict ? null : guard.check();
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
              ctx.onEvent({ t: 'tool_start', scope: 'worker', runId: run.id, name: e.toolName, args: e.args });
              break;
            case 'tool_execution_end':
              {
                const preview = toolPreview(e.toolName, e.result);
                if (e.toolName === 'bash') noteCommandEnd(commands, e.toolCallId, e.result, !!e.isError, preview);
                ctx.onEvent({
                  t: 'tool_end',
                  scope: 'worker',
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
        const outcome = await promptWithRecovery({
          prompt: () => worker!.prompt(firstOrder),
          resume: () => worker!.prompt(RESUME_NUDGE),
          lastError: () => lastAssistantError(worker!),
          progress: () => progressMark(worker!),
          signal,
          policy: ctx.recovery?.policy,
          ...(ctx.recovery?.sleep ? { sleep: ctx.recovery.sleep } : {}),
          ...(ctx.recovery?.now ? { now: ctx.recovery.now } : {}),
          onWait: (i) => reporter.wait({ attempt: i.attempt, delayMs: i.delayMs, errorMessage: i.detail }),
          onRecovered: (i) => reporter.recovered({ attempts: i.attempts }),
          onGiveUp: (i) => reporter.gaveUp({ attempts: i.attempts, error: i.error, cls: i.cls }),
        });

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
        const err = outcome.error;
        if (err) {
          run.status = 'error';
          run.summary = err.slice(0, MAX_SUMMARY);
          const advice = outcome.cls === 'limited' ? `\n\n${limitedAdvice()}` : '';
          return fail(
            `打工模型调用失败（这是模型调用的问题，不是工单本身的问题，可以原样再派一次工单）：${err.slice(0, 500)}${advice}`,
          );
        }
        const summary = (worker.getLastAssistantText() ?? '').trim().slice(0, MAX_SUMMARY);
        run.status = 'done';
        run.summary = summary || null;
        // 先把事实取出来：班头验收要看它到底改了什么，而不是听它说自己做了什么
        const changes = await describeActualChanges(ctx.workDir?.() ?? '', 6000);
        const head = summary || '（打工模型没有给出汇报）';
        const text = changes
          ? `${head}\n\n## 实际改动（程序从 git 取的，以此为准，别只看汇报）\n${changes}`
          : `${head}\n\n（工作目录不是 git 仓库，或者没有检测到文件改动；验收请以 run_check / inspect_page 的实际结果为准）`;
        const ran = describeCommands(commands);
        return { content: [{ type: 'text' as const, text: `${text}\n\n${ran}` }], details: {} };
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
        return fail(`派工失败：${message.slice(0, 500)}`);
      } finally {
        if (guardTimer) clearInterval(guardTimer);
        signal?.removeEventListener('abort', onAbort);
        unsubscribe();
        run.endedAt = Date.now();
        publish();
        ctx.onWorkerSession?.(null);
        try {
          worker?.dispose();
        } catch {
          /* ignore */
        }
      }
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
  /** 施工方案：按顺序的步骤 */
  plan?: string[];
  /** 现场情报：班头已经查到的现状（文件 + 行号 + 关键代码、用户原话要点） */
  evidence?: string;
  /** 工作区里已有的改动（上次中断留下的）：告诉工人先核对、别重做 */
  existingChanges?: string;
}

/** 空话清单：这些写法一律打回，让班头改成可执行/可观察的验收 */
const EMPTY_ACCEPTANCE = /功能正常|没问题|可以了|能用就行|看着没问题|应该没问题/;

export function validateWorkOrder(p: WorkOrderInput): string[] {
  const bad: string[] = [];
  const instructions = (p.instructions ?? '').trim();
  const evidence = (p.evidence ?? '').trim();
  const acceptance = (p.acceptance ?? '').trim();
  const plan = Array.isArray(p.plan) ? p.plan.filter((s) => String(s ?? '').trim().length > 0) : [];

  if (!Array.isArray(p.files) || p.files.length === 0) {
    bad.push('files：必须列出允许修改的文件或目录，空着工人只能乱改');
  }
  if (instructions.length < 30) {
    bad.push('instructions：太短，要写清现状 + 改哪个文件 + 改成什么样（至少 30 字）');
  }
  if (plan.length < 2) {
    bad.push('plan：至少 2 步，按顺序写清先做什么、再做什么（工人照着做，不许让它自己摸索）');
  }
  plan.forEach((step, i) => {
    if (String(step).trim().length < 10) bad.push(`plan[${i}]：太含糊，写清「哪个文件、把什么改成什么」`);
  });
  if (evidence.length < 30) {
    bad.push('evidence：把已查到的现场写进来（文件 + 行号 + 关键代码 / 用户原话），不能让工人猜（至少 30 字）');
  }
  if (acceptance.length < 8) {
    bad.push('acceptance：必须写可执行的命令或可观察的结果');
  } else if (EMPTY_ACCEPTANCE.test(acceptance)) {
    bad.push('acceptance：这是空话，写可执行命令或可观察结果（「npm test 全绿」「inspect_page issues=0」）');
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
        ['-C', dir, ...args],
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
}

function noteCommandStart(list: RecordedCommand[], id: string, args: unknown): void {
  const command = typeof (args as { command?: unknown })?.command === 'string' ? (args as { command: string }).command : '';
  list.push({ id, command, done: false, exitCode: null, isError: false, tail: '' });
}

function noteCommandEnd(list: RecordedCommand[], id: string, result: unknown, isError: boolean, preview: string | undefined): void {
  const c = list.find((x) => x.id === id);
  if (!c) return;
  c.done = true;
  c.isError = isError;
  // 退出码：优先取 pi bash 工具的 structuredContent；事件里没带的话，从它写在输出末尾的
  // 「Command exited with code N」里取；正常结束（不是错误）就是 0。超时、被中止时没有退出码
  const r = result as { structuredContent?: { exit_code?: unknown }; content?: Array<{ type?: string; text?: string }> } | null;
  const code = r?.structuredContent?.exit_code;
  const text = Array.isArray(r?.content) ? r!.content.map((x) => (x?.type === 'text' ? (x.text ?? '') : '')).join('\n') : '';
  const m = text.match(/Command exited with code (\d+)/);
  c.exitCode = typeof code === 'number' ? code : m ? Number(m[1]) : isError ? null : 0;
  c.tail = (preview ?? '').replace(/\s+/g, ' ').trim();
}

/** 拼进派工结果的「程序记录的命令」。没跑过任何命令也要明说：工人说测试通过了，但一条命令都没跑过，就是没测 */
export function describeCommands(list: RecordedCommand[], max = 10): string {
  const head = '## 程序记录的命令（工人实际执行的，不是它的自述）';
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

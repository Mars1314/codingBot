/**
 * 断线自愈的纯逻辑：错误分类、退避、可中止的等待、带恢复的 prompt 调用。
 * 这里不碰任何现有会话代码，S1b（打工模型）和 S1c（主模型）都用它。
 */
import { isToolImageUnsupportedError } from './toolImageCompat.js';

import { tr } from '../i18n.js';
export type ErrorClass = 'permanent' | 'limited' | 'transient';

/** 永久性：不重试，直接报错。顺序上必须排在 429 之前（有的服务用 429 表示额度用完）。 */
const PERMANENT_RULES: RegExp[] = [
  /\b401\b/,
  /\b403\b/,
  /invalid[\s_-]*api[\s_-]*key/i,
  /unauthorized/i,
  /insufficient[_\s-]*quota/i,
  /quota[\s_-]*(exceeded|exhausted)/i,
  /exceeded your current quota/i,
  /余额不足/,
  /额度(不足|用完|已用尽)/,
  /\b400\b/,
  /bad request/i,
  /model[\s_-]*not[\s_-]*found/i,
  /模型不存在/,
  /context[\s_-]*(length|window)[\s_-]*(exceeded|too[\s_-]large)/i,
  /maximum context length/i,
  /上下文(超长|过长)/,
  /prompt is too long/i,
];

/**
 * 套餐的用量上限到了（按月 / 按天重置），等几秒、几分钟都没用。
 * 实测 OpenCode Go 用 429 返回「GoUsageLimitError: usage limit reached (monthly, resets in 16d 18h)」，
 * 以前按 429 当暂时繁忙，一直退避重试到 30 分钟预算用完，用户干等半小时。
 * 「每分钟」这类短窗口的限流仍然按暂时性处理。
 */
export function isUsageCapReached(message: string): boolean {
  const m = message ?? '';
  if (!/usage[\s_-]*limit/i.test(m)) return false;
  if (/\b(per|this|a)\s+(second|minute)\b|\b(rpm|tpm)\b/i.test(m)) return false;
  return /reached|exceeded|UsageLimitError/i.test(m);
}

/** 有限重试：多半是输出上限被思考用光，重试几次没用就报错并给出建议。 */
const LIMITED_RULES: RegExp[] = [/no displayable answer/i, /empty response/i, /returned an empty/i];

/** 暂时性：按退避一直等，直到总预算用完。 */
const TRANSIENT_RULES: RegExp[] = [
  /fetch failed/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
  /EAI_AGAIN/i,
  /ENOTFOUND/i,
  /EPIPE/i,
  /socket hang up/i,
  /network error/i,
  /connection (error|reset|refused|closed)/i,
  /timeout/i,
  /timed out/i,
  /terminated/i,
  /\b(429|500|502|503|504|520|524)\b/,
  /overloaded/i,
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /internal server error/i,
  /bad gateway/i,
  /gateway timeout/i,
  // 上游中继把流式连接断掉时经常只回一句 upstream SSE stream failed，这类不是工单本身的问题，
  // 不重试就会白白掐掉整张工单（实测一次会话连撞 4 次）
  /upstream[_\s-]*(error|sse|stream)/i,
  /stream[\s_-]*(failed|error|ended|closed|interrupted)/i,
  /\bSSE\b/i,
  /premature close/i,
  /other side closed/i,
  /UND_ERR/i,
];

/**
 * 判断错误类型：先 permanent，再 limited，最后 transient；不认识的当 permanent，
 * 不要对没见过的错误无限重试。
 *
 * 例外：网关不接受工具结果里的图片（400）。toolImageCompat 会记下这个模型、之后把图片换成文字，
 * 所以重试一两次就能接着做，不该当成永久错误把整张工单掐掉。
 */
export function classifyError(message: string): ErrorClass {
  const m = message ?? '';
  if (isToolImageUnsupportedError(m)) return 'limited';
  if (isUsageCapReached(m)) return 'permanent';
  if (PERMANENT_RULES.some((r) => r.test(m))) return 'permanent';
  if (LIMITED_RULES.some((r) => r.test(m))) return 'limited';
  if (TRANSIENT_RULES.some((r) => r.test(m))) return 'transient';
  return 'permanent';
}

export interface RecoveryPolicy {
  /** 第一次等待多久，之后翻倍 */
  baseMs: number;
  /** 单次等待上限 */
  capMs: number;
  /** 同一次连续失败累计等待上限 */
  budgetMs: number;
  /** limited 类最多再试几次 */
  limitedRetries: number;
  /** pi 自带重试用 */
  piMaxRetries: number;
  /** pi 自带重试的基础延迟 */
  piBaseDelayMs: number;
}

export const DEFAULT_RECOVERY: RecoveryPolicy = {
  baseMs: 3000,
  capMs: 60000,
  budgetMs: 30 * 60_000,
  limitedRetries: 2,
  piMaxRetries: 5,
  piBaseDelayMs: 2000,
};

/** baseMs * 2^(attempt-1)，不超过 capMs；attempt 从 1 开始。 */
export function backoffMs(policy: RecoveryPolicy, attempt: number): number {
  const a = Math.max(1, Math.floor(attempt));
  // 2^a 会溢出，先按上限截断指数
  const raw = policy.baseMs * 2 ** (a - 1);
  return Math.min(policy.capMs, Math.max(0, raw));
}

/** 给人看的短句。 */
export function describeError(message: string): string {
  const m = message ?? '';
  if (isToolImageUnsupportedError(m)) return tr('接口不接受工具结果里的图片，已改为只发文字');
  if (isUsageCapReached(m) || /insufficient[_\s-]*quota|quota[\s_-]*(exceeded|exhausted)|余额不足|额度(不足|用完|已用尽)/i.test(m)) return tr('额度用完或余额不足');
  if (/\b(401|403)\b|invalid[\s_-]*api[\s_-]*key|unauthorized/i.test(m)) return tr('密钥无效或没有权限');
  if (/\b429\b|rate[\s_-]*limit|too many requests/i.test(m)) return tr('上游服务繁忙（429）');
  if (/\b(500|502|503|504|520|524)\b|service unavailable|bad gateway|internal server error|overloaded/i.test(m)) return tr('上游服务出错（5xx）');
  if (/timeout|timed out|ETIMEDOUT/i.test(m)) return tr('请求超时');
  if (LIMITED_RULES.some((r) => r.test(m))) return tr('模型没有给出可显示的回答');
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network error|connection/i.test(m)) return tr('网络连接中断');
  if (/upstream|stream|SSE|premature close|other side closed/i.test(m)) return tr('上游流式连接中断');
  return tr('其它错误');
}

/** limited 类给用户的建议。 */
export function limitedAdvice(): string {
  return tr('模型没有给出可显示的回答，可能是输出上限（maxTokens）太小被思考用光，请调大该模型的最大输出，或降低思考强度。');
}

/** 恢复后发给同一会话的提示。不要让界面看到这条，它会被当作普通用户消息排除掉。 */
export const RESUME_NUDGE =
  '刚才因为网络或上游服务中断，上一次请求没有完成。请从中断的地方继续，不要重复已经做完的步骤。';

/** 等到超时或 signal 触发都 resolve，不 reject。 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface RecoveryHooks {
  onWait?: (i: { attempt: number; delayMs: number; retryAt: number; reason: string; detail: string; cls: ErrorClass }) => void;
  onRecovered?: (i: { attempts: number }) => void;
  onGiveUp?: (i: { attempts: number; error: string; cls: ErrorClass }) => void;
}

export interface PromptWithRecoveryOptions extends RecoveryHooks {
  /** 第一次 */
  prompt: () => Promise<void>;
  /** 之后每次 */
  resume: () => Promise<void>;
  /** 对应 pi.ts 里的 lastAssistantError(session) */
  lastError: () => string | null;
  /** 单调不减的「进展计数」 */
  progress?: () => number;
  signal?: AbortSignal;
  policy?: Partial<RecoveryPolicy>;
  /** 测试注入 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 测试注入 */
  now?: () => number;
}

export interface RecoveryResult {
  error: string | null;
  attempts: number;
  cls: ErrorClass | null;
}

/** 发 retry 事件的最小形状，避免这里依赖 types.ts 的具体联合类型。 */
export interface RetryEventSink {
  (e: {
    t: 'retry';
    scope: 'supervisor' | 'worker';
    runId?: string;
    phase: 'wait' | 'recovered' | 'gave_up';
    attempt: number;
    maxAttempts?: number;
    delayMs?: number;
    retryAt?: number;
    reason: string;
    detail?: string;
  }): void;
}

export interface RetryReporter {
  wait: (i: { attempt: number; delayMs: number; attemptMax?: number; errorMessage: string }) => void;
  recovered: (i: { attempts: number }) => void;
  gaveUp: (i: { attempts: number; error: string; cls: ErrorClass }) => void;
}

/**
 * 造一个会去重的 retry 上报器：只有先发过 wait，才发 recovered / gave_up，
 * 免得界面上出现「没在重试却说已恢复」。
 * 主模型（supervisor）和打工模型（worker + runId）共用同一份逻辑。
 */
export function makeRetryReporter(emit: RetryEventSink, scope: 'supervisor' | 'worker', runId?: string, now: () => number = () => Date.now()): RetryReporter {
  let waited = false;
  return {
    wait: (i) => {
      waited = true;
      emit({
        t: 'retry',
        scope,
        ...(runId ? { runId } : {}),
        phase: 'wait',
        attempt: i.attempt,
        ...(i.attemptMax ? { maxAttempts: i.attemptMax } : {}),
        delayMs: i.delayMs,
        retryAt: now() + i.delayMs,
        reason: describeError(i.errorMessage),
        detail: i.errorMessage.slice(0, 300),
      });
    },
    recovered: (i) => {
      if (!waited) return;
      waited = false;
      emit({ t: 'retry', scope, ...(runId ? { runId } : {}), phase: 'recovered', attempt: i.attempts, reason: tr('已恢复') });
    },
    gaveUp: (i) => {
      if (!waited) return;
      waited = false;
      emit({
        t: 'retry',
        scope,
        ...(runId ? { runId } : {}),
        phase: 'gave_up',
        attempt: i.attempts,
        reason: describeError(i.error),
        detail: i.error.slice(0, 300),
      });
    },
  };
}

/**
 * 调用 prompt；失败且属于暂时性错误时按退避继续等，恢复后向同一会话发「继续」。
 * 中止时立即返回且不报告（调用方按「已中止」处理）。
 */
export async function promptWithRecovery(o: PromptWithRecoveryOptions): Promise<RecoveryResult> {
  const policy: RecoveryPolicy = { ...DEFAULT_RECOVERY, ...o.policy };
  const sleep = o.sleep ?? sleepAbortable;
  const now = o.now ?? (() => Date.now());

  let streak = 0; // 连续失败次数（决定等待时长）
  let waited = 0; // 本轮连续失败累计等待
  let limitedUsed = 0;
  let attempts = 0; // 已经发出的重试次数
  let run: () => Promise<void> = o.prompt;

  for (;;) {
    const before = o.progress?.() ?? 0;
    let err: string | null;
    try {
      await run();
      err = o.lastError();
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }

    if (o.signal?.aborted) return { error: err, attempts, cls: null };
    if (!err) {
      if (attempts > 0) o.onRecovered?.({ attempts });
      return { error: null, attempts, cls: null };
    }

    const cls = classifyError(err);
    if (cls === 'permanent') {
      if (attempts > 0) o.onGiveUp?.({ attempts, error: err, cls });
      return { error: err, cls, attempts };
    }

    // 有进展（例如恢复后又做了几步工具调用）就把等待重新计时
    if (o.progress && o.progress() > before) {
      streak = 0;
      waited = 0;
      limitedUsed = 0;
    }

    if (cls === 'limited') {
      limitedUsed++;
      if (limitedUsed > policy.limitedRetries) {
        o.onGiveUp?.({ attempts, error: err, cls });
        return { error: err, cls, attempts };
      }
    }

    streak++;
    const delay = backoffMs(policy, streak);
    if (waited + delay > policy.budgetMs) {
      o.onGiveUp?.({ attempts, error: err, cls });
      return { error: err, cls, attempts };
    }

    attempts++;
    o.onWait?.({ attempt: streak, delayMs: delay, retryAt: now() + delay, reason: describeError(err), detail: err, cls });
    await sleep(delay, o.signal);
    waited += delay;
    if (o.signal?.aborted) return { error: err, attempts, cls: null };
    run = o.resume;
  }
}

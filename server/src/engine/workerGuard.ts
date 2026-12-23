/**
 * 工人（打工模型）看门狗：防止三件事把一张工单拖死。
 *
 * 1. 卡死：很久没有任何新动作（模型挂了、网络卡了、工具永远不返回）
 * 2. 死循环：同一个工具同样的参数反复做，或反复撞同一个错
 * 3. 工单太大：上下文压缩了一次以上 —— 小窗口模型压一次就丢一大段早期信息，
 *    继续跑下去它的「记忆」已经不可信了，不如早点中断让主模型拆小重派
 *
 * 这里只放纯逻辑，真正的中断动作在 dispatchWorker 里做。
 */
import type { GuardKind } from './workerGuardTypes.js';

import { tr } from '../i18n.js';
export type { GuardKind };

export interface GuardPolicy {
  /** 多久没有任何新动静算卡死 */
  stallMs: number;
  /** 同一工具+同样参数连续重复几次算死循环 */
  repeatCalls: number;
  /** 同一个报错连续重复几次算死循环 */
  repeatErrors: number;
  /** 上下文被压缩几次就说明工单太大 */
  compactions: number;
}

export interface GuardVerdict {
  kind: GuardKind;
  /** 给用户/主模型看的一句话，说清楚发生了什么 */
  text: string;
}

const MIN = 60_000;

export const DEFAULT_GUARD: GuardPolicy = { stallMs: 6 * MIN, repeatCalls: 4, repeatErrors: 3, compactions: 2 };

/**
 * 模型静默到该重发的条件。纯函数，方便单测。
 * 只有「没有工具在跑」（正在等模型）才算静默：长命令跑着不算，否则会把正常工作当卡死。
 */
export function shouldKickSilent(o: {
  openTools: number;
  idleMs: number;
  afterMs: number;
  retries: number;
  max: number;
  aborted: boolean;
  tripped: boolean;
}): boolean {
  return !o.aborted && !o.tripped && o.openTools === 0 && o.idleMs >= o.afterMs && o.retries < o.max;
}

/** 窗口越小越不容忍压缩：小窗口一次压缩就能把一个文件的内容挤出去 */
export function guardPolicyFor(contextWindow?: number | null): GuardPolicy {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_GUARD;
  if (contextWindow <= 64_000) return { ...DEFAULT_GUARD, compactions: 1 };
  if (contextWindow <= 200_000) return { ...DEFAULT_GUARD, compactions: 2 };
  return { ...DEFAULT_GUARD, compactions: 3 };
}

const KEEP = 8;

export class WorkerGuard {
  private lastAt: number;
  private calls: string[] = [];
  private errors: string[] = [];
  private compactions = 0;
  private contextWindow: number | null;

  constructor(
    private policy: GuardPolicy = DEFAULT_GUARD,
    private now: () => number = Date.now,
    contextWindow?: number | null,
  ) {
    this.lastAt = this.now();
    this.contextWindow = contextWindow && Number.isFinite(contextWindow) ? contextWindow : null;
  }

  /** 有任何动静都算「没卡死」 */
  touch(): void {
    this.lastAt = this.now();
  }

  /** 记一次工具调用；同工具同参数连续重复会被判死循环 */
  call(name: string, args: unknown): void {
    this.touch();
    this.calls.push(`${name}\u0000${safeJson(args)}`);
    if (this.calls.length > KEEP) this.calls.shift();
  }

  /** 记一次工具报错（成功时传 undefined 清空连续错误计数，避免非连续误杀） */
  error(preview: string | undefined): void {
    this.touch();
    if (!preview) {
      this.errors.length = 0;
      return;
    }
    this.errors.push(preview.replace(/\s+/g, ' ').trim().slice(0, 120));
    if (this.errors.length > KEEP) this.errors.shift();
  }

  /** 记一次上下文压缩 */
  compact(): void {
    this.touch();
    this.compactions += 1;
  }

  get compactionCount(): number {
    return this.compactions;
  }

  /**
   * 当前还没返回的工具数。卡死只看「工具跑了很久不返回」，模型静默由 dispatchWorker 的
   * 自动重发处理，不能在这里把整张工单掐掉。
   */
  private openTools = 0;

  setOpenTools(n: number): void {
    this.openTools = Math.max(0, n);
  }

  check(openTools?: number): GuardVerdict | null {
    if (openTools !== undefined) this.setOpenTools(openTools);
    const idle = this.now() - this.lastAt;
    // 模型本身没动静由 dispatchWorker 的「诊断后自动重发」处理，这里只管工具（例如命令）卡住不返回的情况
    if (this.openTools > 0 && idle >= this.policy.stallMs) {
      return { kind: 'stall', text: tr('工人有工具已经 {Math} 秒没有返回（疑似卡死）', { Math: Math.round(idle / 1000) }) };
    }
    const repeat = this.policy.repeatCalls;
    if (this.calls.length >= repeat) {
      const tail = this.calls.slice(-repeat);
      if (tail.every((c) => c === tail[0])) {
        const name = tail[0].split('\u0000')[0];
        return { kind: 'loop', text: tr('工人连续 {repeat} 次在重复同一个操作「{name}」（疑似死循环）', { repeat, name }) };
      }
    }
    const repeats = this.policy.repeatErrors;
    if (this.errors.length >= repeats) {
      const tail = this.errors.slice(-repeats);
      if (tail.every((e) => e === tail[0])) {
        return { kind: 'loop', text: tr('工人连续 {repeats} 次撞同一个错误「{p}」（疑似死循环）', { repeats, p: tail[0] }) };
      }
    }
    if (this.compactions >= this.policy.compactions) {
      const size = this.contextWindow ? tr('（窗口约 {Math}k tokens）', { Math: Math.round(this.contextWindow / 1000) }) : '';
      return {
        kind: 'too-big',
        text: tr('工人的上下文已经压缩了 {compactions} 次{size}，早期信息很可能已经丢了', { compactions: this.compactions, size }),
      };
    }
    return null;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return String(v);
  }
}

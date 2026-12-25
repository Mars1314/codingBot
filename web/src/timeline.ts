import type { ApprovalDecision, ApprovalInfo, AttachmentMeta, AuditCounts, AuditIssue, JobDraft, PlanItem, StoredEvent, UiEvent, WorkerRun } from './types';

import { tr } from './i18n';
const hiddenSupervisorTools = new Set(['dispatch_worker', 'dispatch_batch', 'wait_workers', 'run_check', 'inspect_page', 'propose_memory', 'propose_schedule', 'update_plan', 'review_delivery']);

// 不同会话可能使用相同的调用编号。旧记录没有编号时，仍按会话内的同名调用倒序匹配。
function toolKey(e: Extract<UiEvent, { t: 'tool_start' | 'tool_end' }>): string {
  return `${e.scope}:${e.runId ?? ''}:${e.name}:${e.toolCallId ?? ''}`;
}

export type TimelineItem =
  | { kind: 'user'; seq: number; text: string; attachments?: AttachmentMeta[] }
  | { kind: 'sup'; seq: number; text: string; done: boolean }
  | { kind: 'thinking'; seq: number; text: string; done: boolean; durationMs: number; scope: 'supervisor' }
  /** 班头连续的工具调用合成一组（中间没有别的时间线条目），界面上只占一行 */
  | { kind: 'tools'; seq: number; tools: Array<{ name: string; args: unknown; done: boolean; isError: boolean }> }
  | { kind: 'run'; seq: number; runId: string }
  /** 一批并行派出的工单：并排显示成一块看板，里面的工单不再各自单列 */
  | { kind: 'batch'; seq: number; batchId: string; title: string; runIds: string[]; done: boolean }
  | { kind: 'check'; seq: number; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  /** 班头想跑检查，但这个项目没配检查命令 */
  | { kind: 'check_missing'; seq: number; projectPath: string; suggested: string | null }
| { kind: 'browser_shot'; seq: number; url: string; title: string; attachment: AttachmentMeta; text?: string }
  | { kind: 'audit'; seq: number; url: string; title?: string; ok: boolean; issues: AuditIssue[]; counts?: AuditCounts; consoleErrors?: number }
  /** 交付审查：不只看做没做，还判该不该这么做、位置对不对 */
  | {
      kind: 'review';
      seq: number;
      verdict: 'pass' | 'rework' | 'skipped';
      demand?: string;
      items?: { name: string; where: string; ok: boolean; note?: string }[];
      placement?: string;
      rationale?: string;
      extras?: string;
      rework?: string;
      message?: string;
    }
  | { kind: 'failover'; seq: number; from: string; to: string; reason: string; ok: boolean }
  | { kind: 'diagnosis'; seq: number; title: string; detail: string; actions: string[]; advice: string[] }
  | { kind: 'approval'; seq: number; approval: ApprovalInfo; decision: ApprovalDecision | null; feedback?: string }
  | {
      kind: 'compaction';
      seq: number;
      reason: string;
      done: boolean;
      ok?: boolean;
      error?: string;
      /** 上下文瘦身（reason 是 trim）：清了几条、省了多少，文字在渲染时按当前语言拼 */
      trim?: { count: number; savedTokens: number; before: number; contextWindow: number };
    }
  | { kind: 'memory'; seq: number; id: string; text: string; accepted: boolean | null }
  /** 班头提议的定时任务，等用户确认 */
  | { kind: 'job'; seq: number; id: string; job: JobDraft; accepted: boolean | null; jobId?: string }
  | { kind: 'merged'; seq: number; commit: string; into: string }
  /** 多任务改同一文件时的协调记录（排队 / 轮到 / 拦下 / 重读 / 重叠 / 对方在改 / 接手） */
  | {
      kind: 'coord';
      seq: number;
      coordKind: 'wait' | 'acquired' | 'blocked' | 'stale' | 'overlap' | 'busy-read' | 'takeover';
      file: string;
      otherTitle: string;
      text: string;
    }
  | { kind: 'error'; seq: number; message: string };

export interface WorkerTool {
  name: string;
  args: unknown;
  done: boolean;
  isError: boolean;
  /** 打工模型在这一步之前说的话：为什么要做这一步（把「为什么执行这条命令」讲给用户看） */
  intent?: string;
  /** 工具耗时（毫秒），来自 tool_end.durationMs */
  durationMs?: number;
  /** 结果摘要，来自 tool_end.preview */
  preview?: string;
  /** 开始时间，用于算未结束工具的已耗时 */
  startedAt?: number;
}

export interface RunDetail {
  run: WorkerRun;
  /** 正在输出、尚未结束的文字 */
  streaming: string;
  /** 正在思考的内容、已结束的思考耗时 */
  thinking: string;
  thinkingDone: boolean;
  thinkingMs: number;
  tools: WorkerTool[];
  /** 打工每条结束的文字消息，最后一条通常是汇报 */
  reports: string[];
  /** 这个工单里等待用户处理的审批 */
  approvals: Array<{ approval: ApprovalInfo; decision: ApprovalDecision | null; feedback?: string }>;
  /** 重试状态：wait 表示正在等；recovered / gave_up 是已结束的一次重试过程 */
  retry?: { phase: 'wait' | 'recovered' | 'gave_up'; attempt: number; retryAt?: number; reason: string; detail?: string };
  /** 这个工单最后一个事件的时间戳，界面用它算「多久没动静」 */
  lastEventAt: number;
}

/** 把事件流整理成界面要显示的时间线。纯函数，可重复调用。 */
export function buildTimeline(events: StoredEvent[]): { items: TimelineItem[]; runs: Record<string, RunDetail> } {
  const items: TimelineItem[] = [];
  const runs: Record<string, RunDetail> = {};
  let openSup: Extract<TimelineItem, { kind: 'sup' }> | null = null;
  let openThink: Extract<TimelineItem, { kind: 'thinking' }> | null = null;
  let openCompaction: Extract<TimelineItem, { kind: 'compaction' }> | null = null;
  const approvals = new Map<string, Extract<TimelineItem, { kind: 'approval' }>>();
  const memories = new Map<string, Extract<TimelineItem, { kind: 'memory' }>>();
  const jobProposals = new Map<string, Extract<TimelineItem, { kind: 'job' }>>();
  /** 已出现的并行批次，按 batchId 找；后到的 worker_run 据此判断要不要单列 */
  const batches = new Map<string, Extract<TimelineItem, { kind: 'batch' }>>();
  /** 打工模型最近一条说明；下一条工具开始时就作为它的「目的」贴上去 */
  const pendingNeed = new Map<string, string>();
  const openTools = new Map<string, WorkerTool[]>();

  const detail = (id: string, fallback?: WorkerRun): RunDetail => {
    if (!runs[id]) {
      runs[id] = {
        run: fallback ?? { id, title: tr('未命名工单'), status: 'running', sessionFile: null, cost: 0, startedAt: 0, endedAt: null, summary: null },
        streaming: '',
        thinking: '',
        thinkingDone: false,
        thinkingMs: 0,
        tools: [],
        reports: [],
        approvals: [],
        lastEventAt: fallback?.startedAt ?? 0,
      };
    }
    return runs[id];
  };

  for (const { seq, ts, event: e } of events) {
    if ('scope' in e && e.scope === 'worker' && 'runId' in e && e.runId) detail(e.runId).lastEventAt = ts;
    switch (e.t) {
      case 'user':
        openSup = null;
        openThink = null;
        items.push({ kind: 'user', seq, text: e.text, ...(e.attachments && e.attachments.length > 0 ? { attachments: e.attachments } : {}) });
        break;
      case 'thinking_delta':
        if (e.scope === 'supervisor') {
          if (!openThink) {
            openThink = { kind: 'thinking', seq, text: '', done: false, durationMs: 0, scope: 'supervisor' };
            items.push(openThink);
          }
          openThink.text += e.delta;
        } else if (e.runId) {
          const d = detail(e.runId);
          d.thinking += e.delta;
          d.thinkingDone = false;
        }
        break;
      case 'thinking_end':
        if (e.scope === 'supervisor') {
          if (openThink) {
            openThink.text = e.text || openThink.text;
            openThink.done = true;
            openThink.durationMs = e.durationMs;
          } else if (e.text.trim()) {
            items.push({ kind: 'thinking', seq, text: e.text, done: true, durationMs: e.durationMs, scope: 'supervisor' });
          }
          openThink = null;
        } else if (e.runId) {
          const d = detail(e.runId);
          d.thinking = e.text || d.thinking;
          d.thinkingDone = true;
          d.thinkingMs = e.durationMs;
        }
        break;
      case 'assistant_delta':
        if (e.scope === 'supervisor') {
          if (!openSup) {
            openSup = { kind: 'sup', seq, text: '', done: false };
            items.push(openSup);
          }
          openSup.text += e.delta;
        } else if (e.runId) {
          detail(e.runId).streaming += e.delta;
        }
        break;
      case 'assistant_end':
        if (e.scope === 'supervisor') {
          if (openSup) {
            openSup.text = e.text || openSup.text;
            openSup.done = true;
            if (!openSup.text.trim()) {
              const idx = items.indexOf(openSup);
              if (idx >= 0) items.splice(idx, 1);
            }
          } else if (e.text.trim()) {
            items.push({ kind: 'sup', seq, text: e.text, done: true });
          }
          openSup = null;
          if (openThink) {
            openThink.done = true;
            openThink = null;
          }
        } else if (e.runId) {
          const d = detail(e.runId);
          if (e.text.trim()) d.reports.push(e.text);
          // 这段说明很可能是「下一步为什么这么做」，先记下，等下一条工具开始时挂上去
          if (e.text.trim()) pendingNeed.set(e.runId, e.text.trim());
          d.streaming = '';
        }
        break;
      case 'tool_start': {
        const tool: WorkerTool = { name: e.name, args: e.args, done: false, isError: false };
        if (e.scope === 'supervisor') {
          // 派工和检查有各自的卡片；清单在别处显示，更新清单这一行是噪音：都不重复显示
          if (hiddenSupervisorTools.has(e.name)) break;
          // 连着调的工具合成一组，别一步一行把时间线堆满
          const last = items[items.length - 1];
          if (last && last.kind === 'tools') last.tools.push(tool);
          else items.push({ kind: 'tools', seq, tools: [tool] });
        } else {
          if (!e.runId) break;
          tool.startedAt = ts;
          const need = pendingNeed.get(e.runId);
          if (need) {
            tool.intent = need;
            pendingNeed.delete(e.runId);
          }
          detail(e.runId).tools.push(tool);
        }
        const key = toolKey(e);
        const stack = openTools.get(key);
        if (stack) stack.push(tool);
        else openTools.set(key, [tool]);
        break;
      }
      case 'tool_end': {
        const key = toolKey(e);
        const stack = openTools.get(key);
        if (!stack) break;
        const tool = stack.pop()!;
        if (!stack.length) openTools.delete(key);
        tool.done = true;
        tool.isError = e.isError;
        if (e.scope === 'worker') {
          if (typeof e.durationMs === 'number') tool.durationMs = e.durationMs;
          if (e.preview) tool.preview = e.preview;
        }
        break;
      }
      case 'retry': {
        // 只有打工的重试挂在工单上；主模型的重试由 RetryBanner 显示
        if (e.scope === 'worker' && e.runId) {
          const d = detail(e.runId);
          d.retry = { phase: e.phase, attempt: e.attempt, ...(e.retryAt ? { retryAt: e.retryAt } : {}), reason: e.reason, ...(e.detail ? { detail: e.detail } : {}) };
          d.lastEventAt = ts;
        }
        break;
      }
      case 'worker_run': {
        const existed = !!runs[e.run.id];
        const d = detail(e.run.id, e.run);
        d.run = e.run;
        d.lastEventAt = ts;
        // 批次内的工单显示在看板里，不再单列成卡；没有收到 worker_batch（旧数据/竞态）时退回原来的行为
        const inBatch = !!e.run.batchId && batches.has(e.run.batchId);
        if (!inBatch && (!existed || !items.some((it) => it.kind === 'run' && it.runId === e.run.id))) {
          items.push({ kind: 'run', seq, runId: e.run.id });
        }
        break;
      }
      case 'worker_batch': {
        const existing = batches.get(e.batchId);
        if (e.status === 'running') {
          if (existing) {
            existing.title = e.title;
            existing.runIds = e.runIds;
          } else {
            const it: Extract<TimelineItem, { kind: 'batch' }> = {
              kind: 'batch',
              seq,
              batchId: e.batchId,
              title: e.title,
              runIds: e.runIds,
              done: false,
            };
            items.push(it);
            batches.set(e.batchId, it);
          }
        } else if (existing) {
          existing.done = true;
        }
        break;
      }
      case 'approval_request': {
        const it: Extract<TimelineItem, { kind: 'approval' }> = { kind: 'approval', seq, approval: e.approval, decision: null };
        approvals.set(e.approval.id, it);
        items.push(it);
        // 单干模式由班头直接申请权限，仍显示审批，但没有对应的工单。
        if (!e.approval.runId || e.approval.runId === 'supervisor') break;
        const d = detail(e.approval.runId);
        d.approvals.push(it);
        d.lastEventAt = ts;
        break;
      }
      case 'approval_resolved': {
        const it = approvals.get(e.id);
        if (it) {
          const d = runs[it.approval.runId];
          if (d) d.lastEventAt = ts;
          it.decision = e.decision;
          if (e.feedback) it.feedback = e.feedback;
        }
        break;
      }
      case 'compaction':
        if (e.phase === 'start') {
          openCompaction = { kind: 'compaction', seq, reason: e.reason, done: false };
          items.push(openCompaction);
        } else if (openCompaction) {
          openCompaction.done = true;
          openCompaction.ok = e.ok;
          if (e.error) openCompaction.error = e.error;
          openCompaction = null;
        } else {
          items.push({ kind: 'compaction', seq, reason: e.reason, done: true, ok: e.ok, ...(e.error ? { error: e.error } : {}) });
        }
        break;
      case 'context_trim':
        items.push({
          kind: 'compaction',
          seq,
          reason: 'trim',
          done: true,
          ok: true,
          trim: { count: e.count, savedTokens: e.savedTokens, before: e.before, contextWindow: e.contextWindow },
        });
        break;
      case 'memory_proposal': {
        const it: Extract<TimelineItem, { kind: 'memory' }> = { kind: 'memory', seq, id: e.id, text: e.text, accepted: null };
        memories.set(e.id, it);
        items.push(it);
        break;
      }
      case 'memory_resolved': {
        const it = memories.get(e.id);
        if (it) it.accepted = e.accepted;
        break;
      }
      case 'job_proposal': {
        const it: Extract<TimelineItem, { kind: 'job' }> = { kind: 'job', seq, id: e.id, job: e.job, accepted: null };
        jobProposals.set(e.id, it);
        items.push(it);
        break;
      }
      case 'job_resolved': {
        const it = jobProposals.get(e.id);
        if (it) {
          it.accepted = e.accepted;
          if (e.jobId) it.jobId = e.jobId;
        }
        break;
      }
      case 'merged':
        items.push({ kind: 'merged', seq, commit: e.commit, into: e.into });
        break;
      case 'file_coord': {
        // 相邻的同一条协调记录只留一条，避免反复等待把时间线刷屏
        const prev = items[items.length - 1];
        if (prev && prev.kind === 'coord' && prev.coordKind === e.kind && prev.file === e.file && prev.otherTitle === e.otherTitle) break;
        items.push({ kind: 'coord', seq, coordKind: e.kind, file: e.file, otherTitle: e.otherTitle, text: e.text });
        break;
      }
      case 'check':
        items.push({ kind: 'check', seq, exitCode: e.exitCode, timedOut: e.timedOut, durationMs: e.durationMs, output: e.output });
        break;
      case 'check_missing':
        items.push({ kind: 'check_missing', seq, projectPath: e.projectPath, suggested: e.suggested });
        break;
      case 'review':
        items.push({
          kind: 'review',
          seq,
          verdict: e.verdict,
          ...(e.demand ? { demand: e.demand } : {}),
          ...(e.items ? { items: e.items } : {}),
          ...(e.placement ? { placement: e.placement } : {}),
          ...(e.rationale ? { rationale: e.rationale } : {}),
          ...(e.extras ? { extras: e.extras } : {}),
          ...(e.rework ? { rework: e.rework } : {}),
          ...(e.message ? { message: e.message } : {}),
        });
        break;
      case 'browser_shot':
        items.push({ kind: 'browser_shot', seq, url: e.url, title: e.title, attachment: e.attachment, text: e.text });
        break;
      case 'browser_action':
        // 浏览器的每一步记在浏览器面板的操作记录里，不进对话时间线，免得把连续的工具调用切成好几组
        break;
      case 'audit':
        items.push({ kind: 'audit', seq, url: e.url, title: e.title, ok: e.ok, issues: e.issues ?? [], counts: e.counts, consoleErrors: e.consoleErrors });
        break;
      case 'failover': {
        // 同一次切换会发两条（开始 ok:false / 结果 ok:true|false），合成一条展示
        const last = items[items.length - 1];
        if (last && last.kind === 'failover' && last.reason === e.reason && last.from === e.from && last.to === e.to) {
          last.ok = e.ok;
        } else {
          items.push({ kind: 'failover', seq, from: e.from, to: e.to, reason: e.reason, ok: e.ok });
        }
        break;
      }
      case 'diagnosis':
        items.push({ kind: 'diagnosis', seq, title: e.title, detail: e.detail, actions: e.actions, advice: e.advice });
        break;
      case 'error':
        items.push({ kind: 'error', seq, message: e.message });
        break;
      default:
        break; // status、cost、context 不进时间线
    }
  }
  return { items, runs };
}

/** 当前还在等用户处理的审批（按时间顺序） */
export function pendingApprovals(items: TimelineItem[]): Array<Extract<TimelineItem, { kind: 'approval' }>> {
  return items.filter((i): i is Extract<TimelineItem, { kind: 'approval' }> => i.kind === 'approval' && i.decision === null);
}

/** 主模型当前的重试状态（W4 的条幅用）。只看最后一条 retry，恢复/放弃后不再提示。 */
export interface SupervisorRetry {
  phase: 'wait' | 'recovered' | 'gave_up';
  attempt: number;
  retryAt?: number;
  reason: string;
  detail?: string;
  /** 这条事件的时间戳，界面用来算「已等待多久」和「已恢复几秒」 */
  ts: number;
}

export function supervisorRetry(events: StoredEvent[]): SupervisorRetry | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const { event: e, ts } = events[i];
    if (e.t !== 'retry' || e.scope !== 'supervisor') continue;
    return {
      phase: e.phase,
      attempt: e.attempt,
      ...(e.retryAt ? { retryAt: e.retryAt } : {}),
      reason: e.reason,
      ...(e.detail ? { detail: e.detail } : {}),
      ts,
    };
  }
  return null;
}

/** 任务清单：取最后一个 plan 事件的完整快照。没有 plan 事件时返回 null（界面不渲染）。 */
export function latestPlan(events: StoredEvent[]): PlanItem[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const { event: e } = events[i];
    if (e.t === 'plan') return e.items;
  }
  return null;
}

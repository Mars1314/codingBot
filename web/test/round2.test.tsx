import { describe, expect, it } from 'vitest';
import { buildTimeline, pendingApprovals } from '../src/timeline';
import type { ApprovalInfo, StoredEvent, UiEvent } from '../src/types';

let seq = 0;
const ev = (event: UiEvent): StoredEvent => ({ taskId: 't_x', seq: ++seq, ts: 0, event });
const approval = (over: Partial<ApprovalInfo> = {}): ApprovalInfo => ({
  id: 'a1', runId: 'r1', tool: 'bash', kind: 'bash', summary: 'npm test', detail: 'npm test', createdAt: 1, ...over,
});

describe('第二轮新增事件的时间线（C2、A4、M1、M4、C8）', () => {
  it('主模型思考：delta 累积，end 后折叠并记录耗时', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'thinking_delta', scope: 'supervisor', delta: '先想' }),
      ev({ t: 'thinking_delta', scope: 'supervisor', delta: '一下' }),
      ev({ t: 'thinking_end', scope: 'supervisor', text: '先想一下', durationMs: 2500 }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'thinking', text: '先想一下', done: true, durationMs: 2500 });
  });

  it('打工模型的思考归到对应工单卡片', () => {
    seq = 0;
    const { runs } = buildTimeline([
      ev({ t: 'thinking_delta', scope: 'worker', runId: 'r1', delta: '看看文件' }),
      ev({ t: 'thinking_end', scope: 'worker', runId: 'r1', text: '看看文件', durationMs: 1200 }),
    ]);
    expect(runs.r1.thinking).toBe('看看文件');
    expect(runs.r1.thinkingDone).toBe(true);
    expect(runs.r1.thinkingMs).toBe(1200);
  });

  it('审批：请求后为待处理，处理后有决定和反馈', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'approval_request', approval: approval() }),
      ev({ t: 'approval_resolved', id: 'a1', decision: 'deny', feedback: '换个办法' }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'approval', decision: 'deny', feedback: '换个办法' });
  });

  it('pendingApprovals 只返回还没处理的', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'approval_request', approval: approval({ id: 'a1' }) }),
      ev({ t: 'approval_request', approval: approval({ id: 'a2' }) }),
      ev({ t: 'approval_resolved', id: 'a1', decision: 'allow' }),
    ]);
    expect(pendingApprovals(items).map((a) => a.approval.id)).toEqual(['a2']);
  });

  it('单干模式的审批保留在主时间线，审批前后均不会创建虚假工单', () => {
    const request = ev({ t: 'approval_request', approval: approval({ runId: 'supervisor' }) });
    const pending = buildTimeline([request]);
    expect(pendingApprovals(pending.items)).toMatchObject([{ approval: { summary: 'npm test' } }]);
    expect(pending.runs).toEqual({});
    const complete = buildTimeline([request, ev({ t: 'approval_resolved', id: 'a1', decision: 'allow' })]);
    expect(pendingApprovals(complete.items)).toHaveLength(0);
    expect(complete.items).toMatchObject([{ kind: 'approval', decision: 'allow' }]);
    expect(complete.runs).toEqual({});
  });

  it('压缩：start 后未完成，end 后标记成功与原因', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'compaction', phase: 'start', reason: 'threshold' }),
      ev({ t: 'compaction', phase: 'end', reason: 'threshold', ok: true }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'compaction', done: true, ok: true, reason: 'threshold' });
  });

  it('记忆提议：接受/忽略后状态更新', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'memory_proposal', id: 'm1', text: '项目用 pnpm' }),
      ev({ t: 'memory_resolved', id: 'm1', accepted: true }),
    ]);
    expect(items[0]).toMatchObject({ kind: 'memory', text: '项目用 pnpm', accepted: true });
  });

  it('合并事件单独成一条', () => {
    seq = 0;
    const { items } = buildTimeline([ev({ t: 'merged', commit: 'abc1234def', into: 'main' })]);
    expect(items[0]).toMatchObject({ kind: 'merged', commit: 'abc1234def', into: 'main' });
  });
});

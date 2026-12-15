import { describe, expect, it, vi } from 'vitest';
import { applyBatch } from '../src/store';
import type { StoredEvent, TaskRecord, UiEvent } from '../src/types';

const event = (taskId: string, seq: number, event: UiEvent): StoredEvent => ({ taskId, seq, ts: seq * 10, event });
const delta = (id: string, seq: number, runId: string, delta: string) =>
  event(id, seq, { t: 'assistant_delta', scope: 'worker', runId, delta });

describe('WebSocket 批量事件', () => {
  it('每个有新消息的任务只复制一次历史，合并连续输出且不改动上一个快照', () => {
    const a = [delta('a', 1, 'r1', '开')];
    const b = [delta('b', 1, 'r1', '首')];
    const c = [delta('c', 1, 'r1', '原样')];
    const copyA = vi.spyOn(a, 'slice');
    const copyB = vi.spyOn(b, 'slice');
    const state = { events: { a, b, c }, tasks: [], context: {} };
    const batch = [
      delta('a', 2, 'r1', '始'),
      delta('a', 2, 'r1', '重复'),
      delta('b', 2, 'r1', '条'),
      delta('a', 3, 'r2', '来自另一个工人'),
      delta('c', 1, 'r1', '重播'),
      ...Array.from({ length: 128 }, (_, i) => delta('a', 4 + i, 'r1', '字')),
      event('b', 3, { t: 'thinking_delta', scope: 'worker', runId: 'r1', delta: '思考' }),
    ];
    const next = applyBatch(state, batch);
    expect(copyA).toHaveBeenCalledTimes(1);
    expect(copyB).toHaveBeenCalledTimes(1);
    expect(next.events.c).toBe(c);
    expect(next.events.a).toEqual([
      delta('a', 2, 'r1', '开始'),
      delta('a', 3, 'r2', '来自另一个工人'),
      delta('a', 131, 'r1', '字'.repeat(128)),
    ]);
    expect(next.events.b).toEqual([delta('b', 2, 'r1', '首条'), batch.at(-1)]);
    expect(a[0]).toEqual(delta('a', 1, 'r1', '开'));
    expect(b[0]).toEqual(delta('b', 1, 'r1', '首'));
    expect(applyBatch(next, batch)).toBe(next);
  });

  it('交错更新状态、费用和上下文，旧序号不会覆盖新值', () => {
    const state = {
      events: {},
      tasks: [{ id: 'a', status: 'idle' }, { id: 'b', status: 'idle' }] as TaskRecord[],
      context: {},
    };
    const usage = { tokens: 50, contextWindow: 100, percent: 50 };
    const next = applyBatch(state, [
      event('b', 1, { t: 'status', status: 'queued' }),
      event('a', 1, { t: 'status', status: 'running' }),
      event('a', 2, { t: 'cost', cost: { supervisor: 1, worker: 2 } }),
      event('a', 3, { t: 'context', usage }),
      event('a', 2, { t: 'status', status: 'error' }),
      event('b', 2, { t: 'status', status: 'running' }),
    ]);
    expect(next.tasks).toMatchObject([
      { id: 'a', status: 'running', cost: { supervisor: 1, worker: 2 } },
      { id: 'b', status: 'running' },
    ]);
    expect(next.context).toEqual({ a: usage });
    expect(state.tasks.map((t) => t.status)).toEqual(['idle', 'idle']);
    expect(state.context).toEqual({});
  });
});

// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { WorkerRunCard } from '../src/components/WorkerRunCard';
import type { RunDetail } from '../src/timeline';

/**
 * 用户报的真实问题：打工卡片里的步骤列表越堆越多，滚动条却停在上方，
 * 跑在第 36 步时墙上看的是第 3 步。这里锁住「跟着长到底」这个契约。
 */
function detail(status: 'running' | 'done', steps: number): RunDetail {
  return {
    run: {
      id: 'r1',
      title: '鹈鹕骑自行车',
      status,
      sessionFile: null,
      cost: 0.012,
      startedAt: Date.now() - 60_000,
      endedAt: status === 'running' ? null : Date.now(),
      summary: status === 'running' ? null : '做完了',
    },
    streaming: '',
    thinking: '',
    thinkingDone: true,
    thinkingMs: 0,
    tools: Array.from({ length: steps }, (_, i) => ({
      name: 'bash',
      args: { command: `echo step ${i + 1}` },
      done: true,
      isError: false,
      durationMs: 900,
      preview: `第 ${i + 1} 步的输出`,
      startedAt: Date.now() - 30_000,
    })),
    reports: [],
    approvals: [],
    lastEventAt: Date.now(),
    retry: undefined,
  } as RunDetail;
}

function withStubbedHeights(run: () => void) {
  const sh = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
  const ch = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 220 });
  try {
    run();
  } finally {
    if (sh) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', sh);
    if (ch) Object.defineProperty(HTMLElement.prototype, 'clientHeight', ch);
  }
}

describe('打工卡片的步骤列表跟到底', () => {
  it('卡片展开且还在跑时，列表自动滚到最新一步', () => {
    withStubbedHeights(() => {
      const { container } = render(<WorkerRunCard d={detail('running', 8)} />);
      const list = container.querySelector('.max-h-\\[220px\\]') as HTMLDivElement;
      expect(list).toBeTruthy();
      expect(list.scrollTop).toBe(800);
    });
  });

  it('新步骤进来后继续跟到底（用户中途往上翻过也照样跟）', () => {
    withStubbedHeights(() => {
      const { container, rerender } = render(<WorkerRunCard d={detail('running', 8)} />);
      const list = container.querySelector('.max-h-\\[220px\\]') as HTMLDivElement;
      list.scrollTop = 0;
      rerender(<WorkerRunCard d={detail('running', 9)} />);
      expect(list.scrollTop).toBe(800);
    });
  });
});

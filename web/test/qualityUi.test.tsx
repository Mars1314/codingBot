// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AuditCard } from '../src/components/AuditCard';
import { ThinkingBlock } from '../src/components/Thinking';
import { buildTimeline } from '../src/timeline';
import type { StoredEvent, UiEvent } from '../src/types';

/**
 * 质量闸门在界面上的两个落点：
 * 1) 思考是流式的，新内容要在看得见的地方（滚到底部跟随，用户手动上翻时让位）。
 * 2) 质量审查结论要能看见问题，而不是一行「已通过」。
 */

describe('思考块跟随最新内容', () => {
  it('流式追加文字时自动滚到底部', () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    try {
      const { container, rerender } = render(<ThinkingBlock text={'第一段'} done={false} durationMs={0} />);
      const box = container.querySelector('.overflow-auto') as HTMLDivElement;
      expect(box).toBeTruthy();
      expect(box.scrollTop).toBe(800);

      rerender(<ThinkingBlock text={'第一段\n第二段\n第三段'} done={false} durationMs={0} />);
      expect(box.scrollTop).toBe(800);
    } finally {
      if (scrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeight);
      if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
    }
  });

  it('用户自己往上翻的时候不抢滚动位置', () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    try {
      const { container, rerender } = render(<ThinkingBlock text={'第一段'} done={false} durationMs={0} />);
      const box = container.querySelector('.overflow-auto') as HTMLDivElement;
      box.scrollTop = 0;
      fireEvent.scroll(box);
      rerender(<ThinkingBlock text={'第一段\n第二段'} done={false} durationMs={0} />);
      expect(box.scrollTop).toBe(0);
    } finally {
      if (scrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeight);
      if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
    }
  });
});

describe('质量审查卡片', () => {
  it('不通过时默认展开问题清单', () => {
    render(
      <AuditCard
        url="http://127.0.0.1:5173/"
        title="任务页"
        ok={false}
        issues={[
          { kind: 'h-overflow', detail: '页面横向溢出 12px（视口 1280px）' },
          { kind: 'overlap', detail: '点击区重叠 6×6px', selector: 'button.a × button.b' },
        ]}
        counts={{ elements: 30, clickable: 4, textLen: 120, viewport: 1280 }}
        consoleErrors={1}
      />,
    );
    expect(screen.getByText('质量审查 2 个问题')).toBeTruthy();
    expect(screen.getByText(/横向溢出 12px/)).toBeTruthy();
    expect(screen.getByText(/点击区重叠/)).toBeTruthy();
    expect(screen.getByText('1 条控制台错误')).toBeTruthy();
  });

  it('通过时默认收起，也能点开看检查范围', () => {
    render(<AuditCard url="http://127.0.0.1:5173/" ok={true} issues={[]} counts={{ elements: 9, clickable: 2, textLen: 40, viewport: 1280 }} />);
    expect(screen.getByText('质量审查通过')).toBeTruthy();
    expect(screen.queryByText(/没有横向溢出/)).toBeNull();
    fireEvent.click(screen.getByText('质量审查通过'));
    expect(screen.getByText(/没有横向溢出/)).toBeTruthy();
  });
});

describe('时间线里的质量审查', () => {
  it('audit 事件变成 audit 条目，inspect_page 不再重复显示成普通工具调用', () => {
    let seq = 0;
    const ev = (event: UiEvent): StoredEvent => ({ taskId: 't_x', seq: ++seq, ts: 0, event });
    const { items } = buildTimeline([
      ev({ t: 'tool_start', scope: 'supervisor', name: 'inspect_page', args: {} }),
      ev({
        t: 'audit',
        scope: 'supervisor',
        url: 'http://127.0.0.1:5173/',
        ok: false,
        issues: [{ kind: 'blank', detail: '页面几乎是空白' }],
      }),
    ]);
    expect(items.filter((i) => i.kind === 'tool')).toHaveLength(0);
    const audit = items.find((i) => i.kind === 'audit');
    expect(audit).toBeTruthy();
    if (audit && audit.kind === 'audit') {
      expect(audit.ok).toBe(false);
      expect(audit.issues).toHaveLength(1);
    }
  });
});

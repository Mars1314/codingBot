// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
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

  // 这条是用户报过的真实问题：中途顺手滑一下滚轮，思考就永远停在上方不再跟。
  // 现在的契约是「只要还在流，就一直跟到底」，滑上去也一样要回到最新内容。
  it('流式中用户往上翻过，新内容照样跟到底', () => {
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
      expect(box.scrollTop).toBe(800);
    } finally {
      if (scrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeight);
      if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
    }
  });

  it('思考结束后不再抢滚动，用户可以安心回看', () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
    try {
      // 流式中先跟到底，然后上翻，再收到「思考结束」——结束后不许再把用户拽回去
      const { container, rerender } = render(<ThinkingBlock text={'写到一半'} done={false} durationMs={0} />);
      const box = container.querySelector('.overflow-auto') as HTMLDivElement;
      expect(box.scrollTop).toBe(800);
      box.scrollTop = 300;
      rerender(<ThinkingBlock text={'写完了'} done durationMs={1200} />);
      expect(box.scrollTop).toBe(300);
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
    expect(screen.getByText('质量审查 2 个必修问题')).toBeTruthy();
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

  it('只有建议核对时算通过，建议单独列出，不和必修问题混在一起', () => {
    const { container } = render(
      <AuditCard
        url="http://127.0.0.1:5173/"
        ok={true}
        issues={[{ kind: 'penetrates', detail: '两个物体疑似穿模', level: 'warn' }]}
        counts={{ elements: 9, clickable: 2, textLen: 40, viewport: 1280 }}
      />,
    );
    const card = within(container);
    fireEvent.click(card.getByText('质量审查通过 · 1 条建议核对'));
    expect(card.getByText(/没有横向溢出/)).toBeTruthy();
    expect(card.getByText(/建议核对（推测规则/)).toBeTruthy();
    expect(card.getByText('疑似穿模')).toBeTruthy();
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
    expect(items.filter((i) => i.kind === 'tools')).toHaveLength(0);
    const audit = items.find((i) => i.kind === 'audit');
    expect(audit).toBeTruthy();
    if (audit && audit.kind === 'audit') {
      expect(audit.ok).toBe(false);
      expect(audit.issues).toHaveLength(1);
    }
  });
});

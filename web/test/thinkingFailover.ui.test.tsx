// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ThinkingBlock } from '../src/components/Thinking';
import { buildTimeline } from '../src/timeline';
import type { StoredEvent, UiEvent } from '../src/types';

/** 思考必须看得见、点得开；模型切换与诊断要能落到时间线上 */

let seq = 0;
const ev = (event: UiEvent): StoredEvent => ({ taskId: 't_x', seq: ++seq, ts: 0, event });

afterEach(() => cleanup());

describe('思考块', () => {
  it('思考进行中就直接显示正文（不是只显示「正在思考」）', () => {
    render(<ThinkingBlock text="先看看这个项目结构，再决定改哪里" done={false} durationMs={0} />);
    // 默认展开，正文可见
    expect(screen.getByText(/先看看这个项目结构/)).toBeTruthy();
    expect(screen.getByText(/正在思考/)).toBeTruthy();
  });

  it('结束后折叠，但一定点得开', () => {
    render(<ThinkingBlock text="分析完了" done durationMs={3200} />);
    // 折叠时看不到正文
    expect(screen.queryByText('分析完了')).toBeNull();
    const head = screen.getByRole('button');
    expect((head as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(head);
    expect(screen.getByText('分析完了')).toBeTruthy();
  });

  it('没有正文时也能点开，并说明为什么是空的', () => {
    render(<ThinkingBlock text="  " done durationMs={0} />);
    const head = screen.getByRole('button');
    expect((head as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(head);
    expect(screen.getByText(/这次没拿到思考正文/)).toBeTruthy();
  });

  it('没有正文也没有时长时，不要显示「持续了 0 秒」这种噪音', () => {
    render(<ThinkingBlock text="" done durationMs={0} />);
    expect(screen.queryByText(/持续了 0 秒/)).toBeNull();
    expect(screen.getByText(/思考/)).toBeTruthy();
  });
});

describe('时间线：模型切换 / 诊断', () => {
  it('同一次模型切换发两条事件，合并成一条并更新结果', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({ t: 'failover', from: 'bad-model', to: 'good-model', reason: 'relay rejected', ok: false }),
      ev({ t: 'failover', from: 'bad-model', to: 'good-model', reason: 'relay rejected', ok: true }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'failover', ok: true, from: 'bad-model', to: 'good-model' });
  });

  it('诊断事件原样进时间线，带着「已尝试」和「你可以这样做」', () => {
    seq = 0;
    const { items } = buildTimeline([
      ev({
        t: 'diagnosis',
        title: '模型服务不认这把 API Key（401）',
        detail: 'invalid api key',
        actions: ['已经自动切到「good-model」重跑过一次，仍然失败'],
        advice: ['去设置里核对 Key'],
      }),
    ]);
    expect(items[0]).toMatchObject({ kind: 'diagnosis', title: '模型服务不认这把 API Key（401）' });
    expect((items[0] as { advice: string[] }).advice).toHaveLength(1);
  });
});

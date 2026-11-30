// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ReviewCard } from '../src/components/TaskView';
import { buildTimeline } from '../src/timeline';
import type { StoredEvent, UiEvent } from '../src/types';

/**
 * 交付审查在界面上的呈现：主模型判「该不该这么做、位置对不对」的结论要能被用户看到，
 * 而不是埋在它自己的一段总结里。
 */

const ev = (seq: number, event: UiEvent): StoredEvent => ({ taskId: 't1', seq, ts: Date.now(), event });

const passReview = (): UiEvent => ({
  t: 'review',
  scope: 'supervisor',
  verdict: 'pass',
  demand: '画一个站在地面上的人',
  items: [
    { name: '头', where: '躯干正上方居中，半径约躯干的 0.4 倍', ok: true },
    { name: '两只手', where: '从肩膀两侧水平伸出，左右等长', ok: true },
    { name: '两只脚', where: '躯干底部左右各一只，贴住地面线', ok: false, note: '右脚比左脚长一截' },
  ],
  placement: '头在躯干正上方，手左右等长，脚踩地面线',
  rationale: '符合人体常识与需求要求，头身比约 1:6',
  extras: '没有多余的构件',
});

afterEach(() => cleanup());

describe('交付审查：时间线 + 卡片', () => {
  it('事件进时间线，字段齐全', () => {
    const { items } = buildTimeline([ev(1, passReview())]);
    const it = items.find((i) => i.kind === 'review')!;
    expect(it.kind).toBe('review');
    if (it.kind !== 'review') throw new Error('unreachable');
    expect(it.verdict).toBe('pass');
    expect(it.items).toHaveLength(3);
    expect(it.rationale).toContain('人体常识');
  });

  it('卡片标出「几项位置/关系、几项不对」，展开能看到逐项核对与「该不该这么做」', () => {
    const { items } = buildTimeline([ev(1, passReview())]);
    const it = items.find((i) => i.kind === 'review')!;
    render(<ReviewCard it={it as Extract<typeof it, { kind: 'review' }>} />);
    expect(screen.getByText('审查通过')).toBeTruthy();
    expect(screen.getByText('3 项位置/关系 · 1 项不对')).toBeTruthy();
    fireEvent.click(screen.getByText(/展开/));
    expect(screen.getByText('要的是什么：')).toBeTruthy();
    expect(screen.getByText(/躯干正上方居中/)).toBeTruthy();
    expect(screen.getByText(/右脚比左脚长一截/)).toBeTruthy();
    expect(screen.getByText('该不该这么做：')).toBeTruthy();
  });

  it('返工结论要显示返工要求', () => {
    render(
      <ReviewCard
        it={{
          kind: 'review',
          seq: 1,
          verdict: 'rework',
          demand: '画一个人',
          items: [{ name: '左手', where: '从左肩外侧水平伸出', ok: false, note: '从胸口长出来了' }],
          rework: '把左手起点移到左肩外侧，长度与右手一致',
        }}
      />,
    );
    expect(screen.getByText('要返工')).toBeTruthy();
    fireEvent.click(screen.getByText(/展开/));
    expect(screen.getByText(/把左手起点移到左肩外侧/)).toBeTruthy();
  });

  it('漏审要如实标注，不能显示成通过', () => {
    render(<ReviewCard it={{ kind: 'review', seq: 2, verdict: 'skipped', message: '这一轮派了工，但没有做交付审查。' }} />);
    expect(screen.getByText('未做审查')).toBeTruthy();
    expect(screen.queryByText('审查通过')).toBeNull();
    fireEvent.click(screen.getByText(/展开/));
    expect(screen.getByText(/没有做交付审查/)).toBeTruthy();
  });
});

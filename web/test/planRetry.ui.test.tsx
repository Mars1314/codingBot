// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanList } from '../src/components/PlanList';
import { ContinueBar, RetryBanner } from '../src/components/RetryBanner';
import { latestPlan, supervisorRetry } from '../src/timeline';
import type { StoredEvent, UiEvent } from '../src/types';

/** W4：任务清单、重试条幅、继续按钮 */

const ev = (seq: number, ts: number, event: UiEvent): StoredEvent => ({ taskId: 't1', seq, ts, event });

describe('W4 从事件流取清单和重试', () => {
  it('清单取最后一个 plan 的完整快照，没有就不显示', () => {
    expect(latestPlan([])).toBeNull();
    const events = [
      ev(1, 1, { t: 'plan', items: [{ text: 'A', status: 'pending' }] }),
      ev(2, 2, { t: 'plan', items: [{ text: 'A', status: 'done' }, { text: 'B', status: 'in_progress' }] }),
    ];
    expect(latestPlan(events)).toEqual([
      { text: 'A', status: 'done' },
      { text: 'B', status: 'in_progress' },
    ]);
  });

  it('重试只看主模型，并且取最后一条', () => {
    const events = [
      ev(1, 10, { t: 'retry', scope: 'worker', runId: 'r1', phase: 'wait', attempt: 1, reason: '打工断了' }),
      ev(2, 20, { t: 'retry', scope: 'supervisor', phase: 'wait', attempt: 1, retryAt: 30, reason: '网络连接中断' }),
      ev(3, 25, { t: 'retry', scope: 'supervisor', phase: 'recovered', attempt: 1, reason: '网络连接中断' }),
    ];
    const r = supervisorRetry(events);
    expect(r).toMatchObject({ phase: 'recovered', attempt: 1, ts: 25 });
    // 只有打工的重试时不返回
    expect(supervisorRetry([events[0]])).toBeNull();
  });
});

describe('W4 界面', () => {
  afterEach(() => cleanup());

  it('清单显示完成数与进行中项', () => {
    render(
      <PlanList
        items={[
          { text: '读代码', status: 'done' },
          { text: '改登录', status: 'in_progress' },
          { text: '跑测试', status: 'pending' },
        ]}
      />,
    );
    expect(screen.getByText('1/3 完成')).toBeTruthy();
    expect(screen.getByText('进行中')).toBeTruthy();
    expect(screen.getByText('改登录')).toBeTruthy();
  });

  it('重试等待条幅显示原因、次数和倒计时', () => {
    render(
      <RetryBanner retry={{ phase: 'wait', attempt: 2, retryAt: Date.now() + 8000, reason: '网络连接中断', ts: Date.now() }} />,
    );
    expect(screen.getByText(/网络连接中断，第 2 次重试/)).toBeTruthy();
    expect(screen.getByText(/秒后/)).toBeTruthy();
  });

  it('放弃重试变红并给出「继续」，点了会触发发送', () => {
    const onContinue = vi.fn();
    render(<RetryBanner retry={{ phase: 'gave_up', attempt: 5, reason: '上游 503', ts: Date.now() - 120_000 }} onContinue={onContinue} />);
    expect(screen.getByText(/已等待 2 分钟仍未恢复/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('出错/中止时显示继续条，点击发送「继续」', () => {
    const onContinue = vi.fn();
    render(<ContinueBar reason="error" onContinue={onContinue} />);
    expect(screen.getByText(/上一次执行中断了/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe('W4 清单收起展开', () => {
  afterEach(() => cleanup());

  it('点标题收起，只剩一行汇总；再点展开', () => {
    render(<PlanList items={[{ text: '第一步', status: 'done' }, { text: '第二步', status: 'in_progress' }]} />);
    expect(screen.getByText('第二步')).toBeTruthy();
    const head = screen.getByRole('button');
    fireEvent.click(head);
    expect(screen.queryByText('第二步')).toBeNull();
    expect(screen.getByText('进行中：第二步')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('第二步')).toBeTruthy();
  });

  it('任务已结束时，清单全部打勾才默认收起并显示「全部完成」', () => {
    render(<PlanList items={[{ text: '第一步', status: 'done' }, { text: '第二步', status: 'done' }]} />);
    expect(screen.queryByText('第一步')).toBeNull();
    expect(screen.getByText('全部完成')).toBeTruthy();
  });

  it('任务还在跑时，清单全部打勾也不说「全部完成」，只说阶段完成（避免误读成任务结束）', () => {
    render(
      <PlanList
        items={[
          { text: '第一步', status: 'done' },
          { text: '第二步', status: 'done' },
        ]}
        taskActive
      />,
    );
    // 收起后汇总行不能出现「全部完成」
    expect(screen.queryByText('全部完成')).toBeNull();
    expect(screen.getByText(/阶段完成/)).toBeTruthy();
  });
});

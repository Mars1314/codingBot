import { describe, expect, it } from 'vitest';
import { closePlan } from '../src/engine/planClose.js';
import type { PlanItem } from '../src/types.js';

const plan = (statuses: PlanItem['status'][]): PlanItem[] => statuses.map((status, i) => ({ text: `第 ${i + 1} 步`, status }));

describe('任务收尾时合上清单', () => {
  it('正常结束：只把「进行中」归位为完成，待办项如实保留（绝不假装做完）', () => {
    const out = closePlan(plan(['done', 'in_progress', 'pending', 'pending']), 'done');
    expect(out.map((i) => i.status)).toEqual(['done', 'done', 'pending', 'pending']);
  });

  it('异常/中止：进行中退回待办，不替它打勾', () => {
    const out = closePlan(plan(['done', 'in_progress', 'pending']), 'stopped');
    expect(out.map((i) => i.status)).toEqual(['done', 'pending', 'pending']);
  });

  it('正常结束但已经没有进行中：清单原样不动（含待办项，不强行打勾）', () => {
    const items = plan(['done', 'done', 'pending']);
    expect(closePlan(items, 'done')).toBe(items);
  });

  it('中止时本来就没有进行中，也不动', () => {
    const items = plan(['done', 'pending']);
    expect(closePlan(items, 'stopped')).toBe(items);
  });
});

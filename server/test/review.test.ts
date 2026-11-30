import { describe, expect, it } from 'vitest';
import { REVIEW_NUDGE, createReviewTool, validateReview } from '../src/engine/reviewGate.js';
import type { UiEvent } from '../src/types.js';

/**
 * 交付审查闸门：主模型不能只判「工人做没做」，还要判「该不该这么做、放的位置对不对」。
 * 这里验的是程序侧硬约束，不是提示词自觉。
 */

type ToolOut = { content: Array<{ text: string }>; isError?: boolean; details?: { problems?: string[]; verdict?: unknown } };
const exec = async (tool: unknown, params: Record<string, unknown>): Promise<ToolOut> =>
  (await (tool as { execute: (id: string, p: Record<string, unknown>, s?: AbortSignal) => Promise<ToolOut> }).execute('id', params)) as ToolOut;

const goodReview = () => ({
  demand: '画一个站在地面上的人，头在上、两手在肩两侧、两脚踩地',
  items: [
    { name: '头', where: '躯干正上方居中，半径约为躯干的 0.4 倍', ok: true },
    { name: '两只手', where: '从肩膀两侧水平伸出，左右等长', ok: true },
    { name: '两只脚', where: '躯干底部左右各一只，底边贴住地面线', ok: true },
  ] as Array<{ name: string; where: string; ok: boolean; note?: string }>,
  placement: '头在躯干正上方，手从肩膀两侧伸出且左右等长，两只脚踩在地面线上，没有部件穿进身体',
  rationale: '这个排布符合人体解剖常识和需求里「站直、不悬空」的要求，头身比约 1:6，也没有多余的构件',
  verdict: 'pass' as const,
});

describe('交付审查：程序化校验', () => {
  it('写清楚了的审查能通过', () => {
    expect(validateReview(goodReview())).toEqual([]);
  });

  it('空话一律打回：无 / 正常 / 没问题 / 只要有个东西', () => {
    const bad = validateReview({
      demand: '无',
      items: [{ name: '人', where: '正常', ok: true }],
      placement: '正常',
      rationale: '没问题',
      verdict: 'pass',
    });
    expect(bad.length).toBeGreaterThanOrEqual(4);
    expect(bad.join('\n')).toMatch(/demand/);
    expect(bad.join('\n')).toMatch(/where/);
    expect(bad.join('\n')).toMatch(/placement/);
    expect(bad.join('\n')).toMatch(/rationale/);
  });

  it('一项都不列（只写"都做完了"）打回', () => {
    const bad = validateReview({ ...goodReview(), items: [] });
    expect(bad.join('\n')).toMatch(/items/);
  });

  it('位置只写"有手有脚"不够长会打回：位置/比例写不清等于没审', () => {
    const r = goodReview();
    r.items[1] = { name: '两只手', where: '有', ok: true };
    const bad = validateReview(r);
    expect(bad.join('\n')).toMatch(/items\[1\]\.where/);
  });

  it('verdict=pass 但有项标了不满足 → 自相矛盾，打回', () => {
    const r = goodReview();
    r.items[2] = { name: '两只脚', where: '躯干底部左右各一只', ok: false, note: '右脚比左脚长一截' };
    const bad = validateReview(r);
    expect(bad.join('\n')).toMatch(/verdict=pass/);
  });

  it('判了返工却不写返工要求 → 打回', () => {
    const bad = validateReview({ ...goodReview(), verdict: 'rework' });
    expect(bad.join('\n')).toMatch(/rework/);
  });
});

describe('交付审查工具', () => {
  it('通过时：记录结论 + 往时间线发一条 review 事件', async () => {
    const events: UiEvent[] = [];
    const records: unknown[] = [];
    const tool = createReviewTool({
      onEvent: (e) => events.push(e),
      scope: () => 'supervisor',
      onRecord: (r) => records.push(r),
    });
    const out = await exec(tool, goodReview() as unknown as Record<string, unknown>);
    expect(out.isError).toBeFalsy();
    expect(out.content[0].text).toContain('审查通过');
    expect(records).toHaveLength(1);
    expect(events).toHaveLength(1);
    const e = events[0] as Extract<UiEvent, { t: 'review' }>;
    expect(e.t).toBe('review');
    expect(e.verdict).toBe('pass');
    expect(e.items).toHaveLength(3);
  });

  it('敷衍时：打回且不记录、不发事件', async () => {
    const events: UiEvent[] = [];
    const records: unknown[] = [];
    const tool = createReviewTool({
      onEvent: (e) => events.push(e),
      scope: () => 'supervisor',
      onRecord: (r) => records.push(r),
    });
    const out = await exec(tool, { demand: '无', items: [], placement: '正常', rationale: '没问题', verdict: 'pass' });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('打回');
    expect(records).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('返工结论要能把不达标项和返工要求带出来', async () => {
    const out = await exec(
      createReviewTool({ onEvent: () => undefined, scope: () => 'supervisor', onRecord: () => undefined }),
      {
        ...goodReview(),
        items: [
          { name: '头', where: '躯干正上方居中', ok: true },
          { name: '两只手', where: '从肩膀两侧水平伸出，左右等长', ok: false, note: '左手从胸口长出来了，改到肩外侧' },
        ],
        verdict: 'rework',
        rework: '把左手起点从胸口移到左肩外侧，长度和右手一样',
      } as unknown as Record<string, unknown>,
    );
    expect(out.isError).toBeFalsy();
    expect(out.content[0].text).toContain('返工');
    expect(out.content[0].text).toContain('两只手');
  });
});

describe('补审提示词', () => {
  it('把三问说清楚：要什么 / 位置对不对 / 该不该这么做', () => {
    expect(REVIEW_NUDGE).toContain('该不该这么做');
    expect(REVIEW_NUDGE).toContain('正确的位置');
    expect(REVIEW_NUDGE).toContain('review_delivery');
  });
});

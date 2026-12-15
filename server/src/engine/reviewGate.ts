/**
 * 交付审查闸门：主模型收工前必须回答「该不该这么做」，不能只看「工人做没做」。
 *
 * 为什么单独做一个工具，而不是写在提示词里：
 * 提示词靠自觉——模型可以嘴上说「都检查过了」然后直接收工。这里做成工具 + 程序校验：
 *   1) 字段敷衍（"无""正常""没问题"）程序直接打回，逼它写真话；
 *   2) verdict=pass 但 items 里有不满足项 → 自相矛盾，同样打回；
 *   3) 派过工之后不调用这个工具就不能收工（TaskRunner 会把模型拉回来补审）。
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { Scope, UiEvent } from '../types.js';

export interface ReviewItem {
  /** 交付物是什么 */
  name: string;
  /** 它该在的位置 / 比例 / 与周围的关系 */
  where: string;
  /** 实际交付物是否满足这条 */
  ok: boolean;
  /** 不满足时差在哪 */
  note?: string;
}

export interface ReviewRecord {
  demand: string;
  items: ReviewItem[];
  placement: string;
  rationale: string;
  extras?: string;
  verdict: 'pass' | 'rework';
  rework?: string;
}

/** 敷衍写法：这些词单独出现就等于没写 */
const EMPTY = /^(无|没有|暂无|正常|没问题|无问题|都正常|ok|okay|pass|好的|可以|是|否|已完成|同上|不适用|不涉及|n\/a|none|null|—|-|\.)+[。.！!，,、\s]*$/i;

export function isSubstantive(v: unknown, min: number): boolean {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length >= min && !EMPTY.test(s);
}

/** 程序化校验：返回问题清单，空数组表示通过 */
export function validateReview(r: Partial<ReviewRecord> & { items?: unknown }): string[] {
  const bad: string[] = [];
  if (!isSubstantive(r.demand, 8)) {
    bad.push('demand：先用一句话复述「用户到底要什么」（至少 8 个字，不能写"无/正常/已完成"）');
  }
  const items = Array.isArray(r.items) ? (r.items as Partial<ReviewItem>[]) : [];
  if (items.length === 0) {
    bad.push('items：至少列一项交付物，逐项写它该在的位置/比例/与周围的关系');
  }
  items.forEach((it, i) => {
    // 单字名称是合理的（头 / 手 / 脚 / 轮），只要不是"无/是"这种敷衍词
    if (!isSubstantive(it?.name, 1)) bad.push(`items[${i}].name：写清这项交付物是什么`);
    if (!isSubstantive(it?.where, 4)) {
      bad.push(`items[${i}].where：写清它该在的位置/比例/顺序（例："头部正下方居中、宽度是头的 2 倍"），不能写"正常"`);
    }
    if (typeof it?.ok !== 'boolean') bad.push(`items[${i}].ok：必须明确写 true / false`);
    if (it?.ok === false && !isSubstantive(it?.note, 3)) bad.push(`items[${i}].note：不满足要说清差在哪，否则工人没法返工`);
  });
  if (!isSubstantive(r.placement, 8)) {
    bad.push('placement：位置与关系的核对结论不能是空话，要写清"谁在哪、跟谁对齐、比例对不对"');
  }
  if (!isSubstantive(r.rationale, 15)) {
    bad.push('rationale：必须说明「为什么这么做是对的」——是否合乎需求本意、常识、物理规律和项目已有约定');
  }
  if (r.verdict !== 'pass' && r.verdict !== 'rework') bad.push('verdict 只能是 pass 或 rework');
  if (r.verdict === 'pass' && items.some((it) => it?.ok === false)) {
    bad.push('verdict=pass 但有 items 标了不满足：要么改成 rework 并写返工要求，要么老实核对后把 ok 改对——不许自欺欺人');
  }
  if (r.verdict === 'rework' && !isSubstantive(r.rework, 6)) {
    bad.push('verdict=rework 时必须写 rework：要返工的具体要求');
  }
  return bad;
}

/** 程序在收工前塞给主模型的话：不是建议，是必须补的一步 */
export const REVIEW_NUDGE = `【收工前必须做交付审查】
这一轮改了界面 / 图形，但你还没有调用 review_delivery。现在不能收工。

审查不是复述工人的汇报，也不是再跑一遍检查，而是你自己回答三问：
1. 用户要的到底是什么（一句话复述，要跟用户原话对得上）。
2. 做出来的每一项，是不是在**正确的位置、正确的比例、正确的顺序/层级**上。
   存在 ≠ 正确：画个人，有头有手有脚只是"有"——头要在最上面，手要从肩膀两侧长出来，两只脚要一样长地踩在地上；
   做界面，按钮要在它该在的那一栏里，弹层要贴着触发它的控件，层级要压在该压的地方。
3. **该不该这么做**：这个做法本身对不对？有没有违背需求本意、常识、物理规律、项目已有约定？有没有多做了用户没要的、漏掉了用户明说的？

逐项写清楚再下结论。有问题就 verdict=rework，把返工要求写具体（哪个部位、该放到哪、改成什么样），然后继续派工。`;

/**
 * 审查判了「要返工」之后，程序自动发给主模型的话：逼它当场改，不把抉择丢给用户。
 * 这是「自动返工」的驱动——不是建议，是必须马上照做的一步。
 */
export function reworkNudge(requirement: string): string {
  return `【审查要求返工——现在必须自动改到通过，不要问用户】
上一轮交付审查的结论是「要返工」，返工要求是：
${requirement}

现在就按这个要求动手：该派工就派工、该自己改就自己改，把上面每一条不达标项改到位。
改完必须再调用 review_delivery 重新核对并给结论。
不要停下来问用户「要不要返工」，也不要用解释代替修改。`;
}

export function createReviewTool(ctx: {
  onEvent: (e: UiEvent) => void;
  scope: () => Scope;
  onRecord: (r: ReviewRecord) => void;
}) {
  return defineTool({
    name: 'review_delivery',
    executionMode: 'sequential',
    label: '交付审查',
    description:
      '界面 / 图形类交付的收工审查：不是复述工人汇报，而是回答三问——用户要的是什么、每项交付物是否在正确的位置/比例/顺序上、这个做法该不该这么做。' +
      'items 逐项写"是什么 + 该在哪 + 满足没有"；placement 写位置与关系的核对结论；rationale 写"为什么这么做是对的"。' +
      '字段写成"无/正常/没问题"会被程序打回；verdict=pass 但 items 有不满足项也会被打回。这一轮改了界面/图形时，不调用它就不能收工；其它任务可以不用。',
    parameters: Type.Object({
      demand: Type.String({ description: '一句话复述用户要的东西' }),
      items: Type.Array(
        Type.Object({
          name: Type.String({ description: '交付物是什么（部件 / 功能区 / 模块）' }),
          where: Type.String({
            description: '它该在的位置、比例、顺序，或与周围元素的关系（例：头部正下方居中，宽度是头的 2 倍；按钮在该栏最右，高度 32px）',
          }),
          ok: Type.Boolean({ description: '实际交付物是否满足这条' }),
          note: Type.Optional(Type.String({ description: '不满足时：差在哪，要改成什么样' })),
        }),
      ),
      placement: Type.String({ description: '位置与关系的核对结论：逐项说明谁在哪、跟谁对齐、比例/层级对不对' }),
      rationale: Type.String({ description: '为什么这么做是对的：是否合乎需求本意、常识、物理规律、项目已有约定；有没有更直接的做法' }),
      extras: Type.Optional(Type.String({ description: '有没有多做了用户没要的、或漏掉了用户明说的' })),
      verdict: Type.Union([Type.Literal('pass'), Type.Literal('rework')], { description: 'pass=可以收工；rework=要返工' }),
      rework: Type.Optional(Type.String({ description: 'verdict=rework 时必填：返工的具体要求' })),
    }),
    execute: async (_id, params) => {
      const r = params as ReviewRecord;
      const problems = validateReview(r);
      const items = Array.isArray(r.items) ? r.items : [];
      const failed = items.filter((i) => !i?.ok);
      let text: string;
      if (problems.length > 0) {
        text = `审查被打回，补齐后再调一次：\n- ${problems.join('\n- ')}`;
      } else {
        ctx.onRecord(r);
        ctx.onEvent({
          t: 'review',
          scope: ctx.scope(),
          verdict: r.verdict,
          demand: r.demand,
          items,
          placement: r.placement,
          rationale: r.rationale,
          ...(r.extras ? { extras: r.extras } : {}),
          ...(r.rework ? { rework: r.rework } : {}),
        });
        text =
          r.verdict === 'pass'
            ? `审查通过：${items.length} 项的位置/关系已逐项核对。可以收工。`
            : `审查结论：返工。${failed.length > 0 ? `不达标项：${failed.map((i) => i.name).join('、')}。` : ''}返工要求：${r.rework}`;
      }
      return {
        content: [{ type: 'text' as const, text }],
        details: { problems, verdict: problems.length === 0 ? r.verdict : null },
        isError: problems.length > 0,
      };
    },
  });
}

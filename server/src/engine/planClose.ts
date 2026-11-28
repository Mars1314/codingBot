import type { PlanItem } from '../types.js';

/**
 * 任务收尾时把清单「合上」。
 *
 * 用户报过：任务明明做完了，清单还显示「1/4 完成」并且有一项挂在「进行中」转圈。
 * 原因是清单完全靠主模型自己调 update_plan 维护，它一旦忘了（很常见），
 * 服务端也不会拉一把，界面就永远停在最后一次写入的状态。
 *
 * 规则：
 * - 正常结束（主模型给出了最终答复、状态回 idle）：还没打勾的都按完成收尾。
 *   主模型自己已经宣布做完了，清单再挂着「进行中」就是骗人。
 * - 异常 / 用户中止：把「进行中」退回「待办」，如实表示没做完，不替它打勾。
 *
 * 没有变化时返回同一个数组引用，调用方据此跳过发事件。
 */
export function closePlan(items: PlanItem[], outcome: 'done' | 'stopped'): PlanItem[] {
  if (outcome === 'stopped') {
    if (!items.some((it) => it.status === 'in_progress')) return items;
    return items.map((it) => (it.status === 'in_progress' ? { ...it, status: 'pending' as const } : it));
  }
  if (!items.some((it) => it.status !== 'done')) return items;
  return items.map((it) => (it.status === 'done' ? it : { ...it, status: 'done' as const }));
}

import type { GuardKind } from './workerGuardTypes.js';

export type { GuardKind };

/** 上下文预算：给主模型看的「一张工单能做多大」的人话提示 */
export function workerBudgetHint(contextWindow: number | null | undefined): string {
  if (!contextWindow || !Number.isFinite(contextWindow)) {
    return '【工人上下文预算】未读到工人的上下文窗口大小，按“一次只做一件事、最多改两三个文件”派工。';
  }
  const perTicket = Math.round((contextWindow * (contextWindow <= 64_000 ? 0.08 : 0.15)) / 1000);
  const k = Math.round(contextWindow / 1000);
  return [
    `【工人上下文预算】工人模型的上下文窗口只有约 ${k}k tokens。`,
    `单张工单的工作量要控在 ${perTicket}k tokens 以内（大约：一处改动 / 一个文件 / 一轮验证），实在做不完就拆成多张。`,
    contextWindow <= 64_000
      ? '窗口偏小：压缩一次就会丢掉一大段早期内容，宁拆细勿贪多；需要大范围搜索、通读、重构时，先自己读关键文件，把结论写进工单里。'
      : '窗口够用时也别贪多：一张工单一个目标，工单里带上必要背景（路径、约定、验收命令），别让工人自己摸索。',
    '工人被系统中断（工单太大/卡死/死循环）时，不要原样重派：要么拆小、要么换思路、要么自己动手做完这几步。',
  ].join('\n');
}

export function guardAdvice(kind: GuardKind): string {
  if (kind === 'stall') {
    return [
      '下一步怎么办（选一个）：',
      '1) 拆小后重派，并在工单里写清具体文件路径和第一步动作；',
      '2) 换思路（例如改用命令行工具验证，而不是反复开浏览器）；',
      '3) 这几步自己做完，别再派给工人。',
    ].join('\n');
  }
  if (kind === 'loop') {
    return [
      '下一步怎么办（选一个）：',
      '1) 换成更具体的工单（把已知信息、失败过的做法写进去，明确禁止重复那个做法）；',
      '2) 把这一步收窄成单一目标重派；',
      '3) 自己用工具把这一步做掉。',
    ].join('\n');
  }
  return [
    '这张工单对工人的上下文来说太大了，压缩几次之后早期信息已经不可信。改造办法：',
    '1) 拆成 2-3 张更小的工单，每张只改一处、自带必要背景；',
    '2) 大文件先由你自己或前一张工单读出关键结论，写进下一张工单里，别让工人从头摸索；',
    '3) 重新派工时把已经做完的部分写清楚，不让工人重复劳动。',
  ].join('\n');
}

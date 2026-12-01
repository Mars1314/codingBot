/**
 * 续跑简报：点「继续」时发给模型的「上次做到哪」。纯函数，从 TaskRunner 里拆出来便于单测。
 */
import type { TaskProgress } from '../types.js';

/** 把工具参数压成一行，用来记「上次到底在干什么」。续跑时这条信息最值钱。 */
export function briefArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  const pick = a.path ?? a.file ?? a.url ?? a.command ?? a.title ?? a.query;
  const s = typeof pick === 'string' ? pick.trim() : '';
  return s ? ` ${s.slice(0, 120)}` : '';
}

/**
 * 接力简报（纯函数，便于单测）。
 * 用户的原话：「中断了点继续，主模型就不知道上次到哪了，这个也是个问题。」
 * 所以这里把「做到哪、最后一步跑成什么、还差什么、不许重做」写死给模型看。
 */
export function composeResumeBrief(input: { title: string; progress: TaskProgress; openSteps: string[] }): string {
  const p = input.progress;
  const open = input.openSteps;
  const lines = [
    '【接力：下面是程序自动带上的上次进度，不是用户新提的需求】',
    `- 这次任务：${input.title}`,
    `- 上次停在哪：${p.orderTitle ? `工单「${p.orderTitle}」` : '还没开工单'}`,
    p.lastTool ? `- 最后一步动作：${p.lastTool}` : '',
    p.lastToolSummary ? `- 它返回了：${p.lastToolSummary.slice(0, 400)}` : '',
    p.interruptedReason ? `- 中断原因：${p.interruptedReason}` : '',
    open.length > 0 ? `- 还没做完：${open.slice(0, 8).join('；')}` : '',
    '',
    '要求：',
    '1. 先用只读工具核对现状（文件到底改成什么样了），不要凭记忆下结论。',
    '2. 上面这些里已经完成的部分，一律不许重做；尤其是已经通过检查的改动。',
    '3. 从未完成的那一步接着做，直到整件事做完、验收通过。',
    '4. 如果发现上次的做法本身有问题，先说明问题再改，不要闷头继续。',
  ];
  return lines.filter(Boolean).join('\n');
}

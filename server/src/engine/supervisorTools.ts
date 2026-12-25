/**
 * 班头的三个自带小工具：提议记忆、记项目笔记、更新任务清单。
 * 从 TaskRunner 里拆出来：它们只依赖传进来的回调，不碰会话和调度，单独看、单独测都容易。
 *
 * 这三个都声明 executionMode: 'parallel'：它们只改内存 / 追加文件，瞬时完成；而 pi 的规则是
 * 同一批工具调用里只要有一个声明了 sequential，整批都串行（agent-loop 的 hasSequentialToolCall）。
 * 班头常在同一条回复里既 update_plan 又派工，留 sequential 会把 dispatch_worker 一起拖成串行。
 * 检查类工具（run_check / inspect_page / browser）仍保持 sequential：检查应该在工单之后跑。
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { appendNote } from '../storage/projectNotes.js';
import type { JobDraft, PlanItem } from '../types.js';
import { describeSchedule, validateJobDraft } from './schedule.js';

const MAX_PLAN_ITEMS = 12;
const MAX_PLAN_TEXT = 120;

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });

/** 提议记忆：不直接生效，交给用户确认 */
export function createProposeMemoryTool(ctx: { propose: (text: string) => Promise<void> }) {
  return defineTool({
    name: 'propose_memory',
    label: '提议记忆',
    description: '提议把一条长期的项目约定或用户偏好记下来。用户确认后，以后的任务才会带上它。一次只提一条，用一句话写清楚。',
    parameters: Type.Object({ text: Type.String({ description: '要记住的内容，一句话' }) }),
    executionMode: 'parallel',
    execute: async (_id, params) => {
      const text = params.text.replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!text) return fail('内容为空，没有提交');
      await ctx.propose(text);
      return ok('已提交给用户确认。用户同意后会在以后的任务里生效，不需要再提。');
    },
  });
}

/** 提议定时任务：不直接生效，用户在对话里确认后才建 */
export function createProposeScheduleTool(ctx: { propose: (draft: JobDraft) => Promise<void> }) {
  return defineTool({
    name: 'propose_schedule',
    label: '提议定时任务',
    description:
      '用户想让一件事按时、定期或者在某个时间之前自动做（每天、每周几、每隔几小时、某个日期前）时，提议建一个定时任务，不要只是口头答应。' +
      '不直接生效：用户在对话里确认后才建。建好以后，码班会在可以提前做的时间段里自己看要不要做、能不能提前做完（不是到点才做），' +
      '做的时候用这个项目、完全访问权限，每次都在这件事自己的会话里接着做。一次提一个。',
    parameters: Type.Object({
      title: Type.String({ description: '一句话的名字，例如「每天的提交小结」' }),
      instructions: Type.String({ description: '每次要做什么、做到什么程度、结果放在哪，写清楚（执行时原样交给码班）' }),
      repeat: Type.Union([Type.Literal('daily'), Type.Literal('weekly'), Type.Literal('interval'), Type.Literal('once')], {
        description: 'daily=每天，weekly=每周几，interval=每隔几小时，once=某个时间前做一次',
      }),
      time: Type.Optional(Type.String({ description: 'daily / weekly：最晚几点要好，HH:MM（本机时间）' })),
      days: Type.Optional(Type.Array(Type.Number(), { description: 'weekly：星期几，0=周日、1=周一 … 6=周六' })),
      hours: Type.Optional(Type.Number({ description: 'interval：每隔几小时' })),
      at: Type.Optional(Type.String({ description: 'once：最晚什么时候要好，本机时间 YYYY-MM-DD HH:MM' })),
      leadMinutes: Type.Optional(
        Type.Number({ description: '最早能提前多少分钟开始做；不填按默认：每天的提前 6 小时、每周的提前 1 天、间隔的一半、一次性的提前 1 天' }),
      ),
      watch: Type.Optional(
        Type.Array(Type.Union([Type.Literal('git'), Type.Literal('task'), Type.Literal('back'), Type.Literal('wake')]), {
          description: '哪些事发生时要想起它、看看要不要做：git=项目有新提交或改动，task=这个项目里有任务做完或出错，back=用户回到电脑前，wake=开机或电脑睡醒',
        }),
      ),
    }),
    executionMode: 'parallel',
    execute: async (_id, params) => {
      let draft: JobDraft;
      try {
        draft = validateJobDraft({ ...params, events: params.watch ?? [] });
      } catch (e) {
        return fail(`没有提交：${e instanceof Error ? e.message : String(e)}`);
      }
      await ctx.propose(draft);
      return ok(`已提交给用户确认（${describeSchedule(draft.schedule)}）。用户在对话里点确认后才会建，不需要再提。`);
    },
  });
}

/**
 * 项目笔记：把「这个项目是什么样 / 踩过什么坑 / 定了什么做法」写进
 * <项目>/.maban/NOTES.md。下一个会话开工就能看到，不用重新遍历项目。
 * 只写本地（.maban/ 已进 .gitignore），所以直接写、不用审批。
 */
export function createNoteProjectTool(ctx: { projectPath: () => string }) {
  return defineTool({
    name: 'note_project',
    label: '记进项目笔记',
    description:
      '把一条值得留给以后会话的信息写进项目笔记：项目概况（技术栈/启动命令/目录约定）、关键决策（为什么这么做）、踩过的坑（问题+解法）。收工纪要由程序自动写，你不用重复。一次写一条，具体、可复现。',
    parameters: Type.Object({
      section: Type.Union([Type.Literal('profile'), Type.Literal('decision'), Type.Literal('pitfall')], {
        description: 'profile=项目概况，decision=关键决策，pitfall=踩过的坑',
      }),
      text: Type.String({ description: '具体内容，一到三句。写事实和做法，不要写感想。' }),
    }),
    executionMode: 'parallel',
    execute: async (_id, params) => {
      const text = String(params.text ?? '').trim().slice(0, 1200);
      if (text.length < 5) return fail('内容太短，没记。');
      const section = params.section === 'profile' ? 'profile' : params.section === 'decision' ? 'decision' : 'pitfall';
      try {
        // 概况是单独一节，直接追加在「项目概况」下面
        if (section === 'profile') await appendNote(ctx.projectPath(), 'decision', `（概况）${text}`);
        else await appendNote(ctx.projectPath(), section, text);
        return ok('已记进项目笔记，下次会话能看到。');
      } catch (e) {
        return fail(`没写进去：${e instanceof Error ? e.message : String(e)}`);
      }
    },
  });
}

/**
 * 校验并规范化一份清单。返回错误文字（给模型看，让它改）或规范化后的清单。
 * 纯函数，单独导出方便测试。
 */
export function normalizePlan(raw: unknown): { items: PlanItem[] } | { error: string } {
  const list = Array.isArray(raw) ? (raw as Array<{ text?: unknown; status?: PlanItem['status'] }>) : [];
  if (list.length === 0) return { error: '清单不能为空，请列出 3 到 8 个步骤。' };
  if (list.length > MAX_PLAN_ITEMS) return { error: `清单最多 ${MAX_PLAN_ITEMS} 项，请合并成更少的步骤。` };
  const items: PlanItem[] = [];
  for (const it of list) {
    const text = String(it.text ?? '').replace(/[ \t]+/g, ' ').trim();
    if (!text) return { error: '有一项没有写内容，请把每一步都写清楚。' };
    if (text.length > MAX_PLAN_TEXT) return { error: `「${text.slice(0, 20)}…」太长了，每一步最多 ${MAX_PLAN_TEXT} 个字。` };
    items.push({ text, status: it.status as PlanItem['status'] });
  }
  return { items };
}

/** 任务清单：每次整体替换，模型不用记 id。界面取任务里最后一个 plan 事件。 */
export function createUpdatePlanTool(ctx: { onPlan: (items: PlanItem[]) => Promise<void> }) {
  return defineTool({
    name: 'update_plan',
    label: '更新计划',
    description:
      '更新给用户看的任务清单。每次调用整体替换上一次的清单。开工前先列 3 到 8 个步骤，可同时标记多个独立步骤为 in_progress，仅在验收后标记 done。',
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          text: Type.String({ description: '这一步要做什么，一句话' }),
          status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('done')]),
        }),
      ),
    }),
    executionMode: 'parallel',
    execute: async (_id, params) => {
      const r = normalizePlan(params.items);
      if ('error' in r) return fail(r.error);
      await ctx.onPlan(r.items);
      return ok('计划已更新');
    },
  });
}

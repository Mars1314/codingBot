// 定时任务在界面上怎么写：多久一次、什么时候、在干什么、看了一眼之后怎么判断的。
import { N, locale, tr } from './i18n';
import type { JobDecision, JobEventKind, JobRecord, JobSchedule } from './types';

const DAYS = [N('周日'), N('周一'), N('周二'), N('周三'), N('周四'), N('周五'), N('周六')];

/** 「12/26 09:00」这样的本地时间 */
export function when(ms: number): string {
  return new Date(ms).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function scheduleText(s: JobSchedule): string {
  switch (s.kind) {
    case 'daily':
      return tr('每天 {time} 前', { time: s.time });
    case 'weekly':
      return tr('每{days} {time} 前', { days: s.days.map((d) => tr(DAYS[d] ?? '')).join(tr('、')), time: s.time });
    case 'interval':
      return tr('每 {n} 小时', { n: s.hours });
    case 'once':
      return tr('{date} 前做一次', { date: when(s.at) });
  }
}

export const DAY_LABELS = DAYS;

/** 「最早提前 6 小时开始做」：整天的按天说，整小时的按小时说 */
export function leadText(minutes: number): string {
  if (minutes <= 0) return tr('到最晚时间才做');
  if (minutes % 1440 === 0) return tr('最早提前 {n} 天开始做', { n: minutes / 1440 });
  if (minutes % 60 === 0) return tr('最早提前 {n} 小时开始做', { n: minutes / 60 });
  return tr('最早提前 {n} 分钟开始做', { n: minutes });
}

/** 「这些事发生时也看一眼：项目有新提交或改动、我回到电脑前」；一个事件都没选时是空串 */
export function eventsText(events: JobEventKind[]): string {
  if (events.length === 0) return '';
  return tr('这些事发生时也看一眼：{list}', { list: events.map((e) => tr(EVENT_LABELS[e])).join(tr('、')) });
}

export const EVENT_LABELS: Record<JobEventKind, string> = {
  git: N('项目有新提交或改动'),
  task: N('项目里有任务做完或出错'),
  back: N('我回到电脑前'),
  wake: N('开机或电脑睡醒'),
};

export const STATE_LABELS: Record<JobRecord['state'], string> = {
  waiting: N('等着'),
  running: N('在做'),
  asking: N('等你拿主意'),
};

export const DECISION_LABELS: Record<JobDecision, string> = {
  run: N('现在做'),
  later: N('过会儿再看'),
  skip: N('这次不用做'),
  ask: N('问你'),
};

export const RUN_LABELS: Record<NonNullable<JobRecord['lastRun']>['status'], string> = {
  running: N('在做'),
  done: N('做完了'),
  error: N('出错了'),
  skipped: N('这次不用做'),
};

/** 定时任务这会儿的一句话状态：在做 / 等你拿主意 / 下一次最晚什么时候、几点开始看 */
export function jobStatusText(j: JobRecord): string {
  if (!j.enabled) return tr('已停用');
  if (j.state === 'running') return tr('在做');
  if (j.state === 'asking') return tr('等你拿主意：{q}', { q: j.question ?? '' });
  if (j.dueAt === null) return tr('做完了，没有下一次');
  // 一次性的：时间已经写在前面了，这里只说做没做
  if (j.schedule.kind === 'once') return tr('还没做');
  return tr('下一次最晚 {due}', { due: when(j.dueAt) });
}

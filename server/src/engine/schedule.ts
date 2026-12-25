// 定时任务的时间怎么算：每一次「最晚什么时候要好」（due），最早能提前多久开始（lead），下次什么时候再看。
// 全部按本机时区算（码班跑在用户自己的电脑上）。这里只做计算和校验，不碰存储和模型，单独测。
import { tr } from '../i18n.js';
import { JOB_EVENT_KINDS } from '../types.js';
import type { JobDraft, JobEventKind, JobSchedule } from '../types.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** 两次看一眼之间至少隔多久 */
export const MIN_CHECK_GAP = 5 * MINUTE;

export class JobDraftError extends Error {}

/** "9:05" / "09:05" → 时、分；格式不对返回 null */
export function parseHm(s: string): { h: number; m: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  return h <= 23 && mm <= 59 ? { h, m: mm } : null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** after 之后（不含）的第一个最晚时间；一次性的已经过了返回 null。anchor：间隔从哪个时刻起算（建任务的时候） */
export function nextDueAfter(s: JobSchedule, after: number, anchor: number): number | null {
  switch (s.kind) {
    case 'daily': {
      const t = parseHm(s.time);
      if (!t) return null;
      const d = new Date(after);
      d.setHours(t.h, t.m, 0, 0);
      if (d.getTime() <= after) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    case 'weekly': {
      const t = parseHm(s.time);
      if (!t || s.days.length === 0) return null;
      const days = new Set(s.days);
      for (let i = 0; i <= 7; i++) {
        const d = new Date(after);
        d.setDate(d.getDate() + i);
        d.setHours(t.h, t.m, 0, 0);
        if (days.has(d.getDay()) && d.getTime() > after) return d.getTime();
      }
      return null;
    }
    case 'interval': {
      const step = s.hours * HOUR;
      if (!(step > 0)) return null;
      const k = Math.max(1, Math.floor((after - anchor) / step) + 1);
      return anchor + k * step;
    }
    case 'once':
      return s.at > after ? s.at : null;
  }
}

/**
 * 这一次的最晚时间：上一次做完之后的下一个；还没做过的就是建任务之后的第一个。
 * 一次性的：没做完就一直是它（过了也是，算错过、要补做）。
 */
export function currentDue(s: JobSchedule, doneDueAt: number | null, anchor: number): number | null {
  if (s.kind === 'once') return doneDueAt !== null && doneDueAt >= s.at ? null : s.at;
  return nextDueAfter(s, doneDueAt ?? anchor, anchor);
}

/** 做完（或判定不用做）这一次之后的下一次：错过了好几次的只补一次，下一次从现在往后算 */
export function dueAfterDone(s: JobSchedule, dueAt: number, now: number, anchor: number): number | null {
  if (s.kind === 'once') return null;
  return nextDueAfter(s, Math.max(dueAt, now), anchor);
}

/** 什么时候开始可以做：最晚时间往前推 lead 分钟 */
export function windowOpensAt(dueAt: number, leadMinutes: number): number {
  return dueAt - Math.max(0, leadMinutes) * MINUTE;
}

/**
 * 下次什么时候再看：模型说的时间，但至少隔 5 分钟；离最晚时间越近看得越勤（最多等剩下时间的一半），
 * 最晚不过最晚时间；没有最晚时间的最多一周。
 */
export function boundNextCheck(now: number, proposed: number | null, dueAt: number | null): number {
  let v = proposed !== null && Number.isFinite(proposed) ? proposed : now + HOUR;
  if (dueAt !== null && dueAt > now) v = Math.min(v, now + Math.max(MIN_CHECK_GAP, (dueAt - now) / 2), dueAt);
  return Math.round(Math.max(now + MIN_CHECK_GAP, Math.min(v, now + 7 * DAY)));
}

/** 没写提前多久时的默认值：每天的 6 小时、每周的 1 天、间隔的一半、一次性的 1 天 */
export function defaultLead(s: JobSchedule): number {
  switch (s.kind) {
    case 'daily':
      return 6 * 60;
    case 'weekly':
      return 24 * 60;
    case 'interval':
      return Math.max(5, Math.round((s.hours * 60) / 2));
    case 'once':
      return 24 * 60;
  }
}

/** 本机时间写成「2026-12-25 09:00」（给模型看、给 once 解析用） */
export function formatLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「2026-12-25 09:00」（或带 T、带秒）按本机时间解析 */
export function parseLocal(s: string): number | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(s).trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** 给模型看的时间说明（模型用，不翻译） */
export function describeSchedule(s: JobSchedule): string {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  switch (s.kind) {
    case 'daily':
      return `每天 ${s.time} 前`;
    case 'weekly':
      return `每${s.days.map((d) => names[d]).join('、')} ${s.time} 前`;
    case 'interval':
      return `每 ${s.hours} 小时一次`;
    case 'once':
      return `${formatLocal(s.at)} 前做一次`;
  }
}

/**
 * 校验要建的定时任务（界面表单、班头的提议都走这里）。schedule 可以是结构化的，也可以用扁平字段：
 * repeat=daily/weekly/interval/once，time="09:00"，days=[1,3]，hours=6，at="2026-12-25 09:00" 或毫秒数。
 */
export function validateJobDraft(input: unknown, now = Date.now()): JobDraft {
  const v = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const title = String(v.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!title) throw new JobDraftError(tr('定时任务要有名字'));
  const instructions = String(v.instructions ?? '').trim().slice(0, 4000);
  if (instructions.length < 4) throw new JobDraftError(tr('写清楚每次要做什么'));
  const raw = (v.schedule && typeof v.schedule === 'object' ? v.schedule : v) as Record<string, unknown>;
  const kind = String(raw.kind ?? raw.repeat ?? '');
  let schedule: JobSchedule;
  if (kind === 'daily' || kind === 'weekly') {
    const t = parseHm(String(raw.time ?? ''));
    if (!t) throw new JobDraftError(tr('时间要写成 HH:MM，例如 09:00'));
    const time = `${pad(t.h)}:${pad(t.m)}`;
    if (kind === 'daily') schedule = { kind, time };
    else {
      const days = [...new Set((Array.isArray(raw.days) ? raw.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
      if (days.length === 0) throw new JobDraftError(tr('每周的要选星期几'));
      schedule = { kind, days, time };
    }
  } else if (kind === 'interval') {
    const hours = Number(raw.hours);
    if (!Number.isFinite(hours) || hours < 0.25 || hours > 24 * 30) throw new JobDraftError(tr('间隔要在 0.25 到 720 小时之间'));
    schedule = { kind, hours: Math.round(hours * 100) / 100 };
  } else if (kind === 'once') {
    const at = typeof raw.at === 'number' ? raw.at : parseLocal(String(raw.at ?? ''));
    if (at === null || !Number.isFinite(at)) throw new JobDraftError(tr('一次性的要写最晚时间，例如 2026-12-25 09:00'));
    if (at < now - DAY) throw new JobDraftError(tr('这个时间已经过去了'));
    schedule = { kind, at: Math.round(at) };
  } else {
    throw new JobDraftError(tr('重复方式只能是每天、每周、每隔几小时或一次'));
  }
  const leadRaw = v.leadMinutes === undefined || v.leadMinutes === null || v.leadMinutes === '' ? defaultLead(schedule) : Number(v.leadMinutes);
  if (!Number.isFinite(leadRaw) || leadRaw < 0 || leadRaw > 30 * 24 * 60) throw new JobDraftError(tr('提前时间要在 0 到 43200 分钟之间'));
  const evRaw = Array.isArray(v.events) ? v.events : Array.isArray(v.watch) ? v.watch : [];
  const events = [...new Set(evRaw.map(String).filter((e): e is JobEventKind => (JOB_EVENT_KINDS as readonly string[]).includes(e)))];
  return { title, instructions, schedule, leadMinutes: Math.round(leadRaw), events };
}

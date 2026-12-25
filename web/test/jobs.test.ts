import { afterEach, describe, expect, it } from 'vitest';
import { getLang, setLang } from '../src/i18n';
import { eventsText, jobStatusText, leadText, scheduleText } from '../src/jobs';
import { buildTimeline } from '../src/timeline';
import type { JobDraft, JobRecord, StoredEvent, UiEvent } from '../src/types';

// 定时任务在界面上的说法（中英文、单复数），以及班头提议的定时任务在时间线上怎么显示
const saved = getLang();
afterEach(() => setLang(saved));

const draft: JobDraft = { title: '每天的提交小结', instructions: '整理昨天的提交', schedule: { kind: 'daily', time: '09:00' }, leadMinutes: 360, events: ['git'] };
const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  ...draft,
  id: 'j_1',
  projectPath: '/p',
  enabled: true,
  taskId: null,
  createdAt: 0,
  updatedAt: 0,
  dueAt: new Date(2026, 11, 26, 9, 0).getTime(),
  nextCheckAt: null,
  doneDueAt: null,
  state: 'waiting',
  lastRun: null,
  checks: [],
  ...over,
});

describe('定时任务的说法', () => {
  it('中文：多久一次、最早提前多久（整天按天、整小时按小时）、哪些事发生时也看一眼', () => {
    setLang('zh');
    expect(scheduleText({ kind: 'daily', time: '09:00' })).toBe('每天 09:00 前');
    expect(scheduleText({ kind: 'weekly', days: [1, 5], time: '18:00' })).toBe('每周一、周五 18:00 前');
    expect(scheduleText({ kind: 'interval', hours: 6 })).toBe('每 6 小时');
    expect(leadText(1440)).toBe('最早提前 1 天开始做');
    expect(leadText(360)).toBe('最早提前 6 小时开始做');
    expect(leadText(90)).toBe('最早提前 90 分钟开始做');
    expect(leadText(0)).toBe('到最晚时间才做');
    expect(eventsText(['git', 'back'])).toBe('这些事发生时也看一眼：项目有新提交或改动、我回到电脑前');
    expect(eventsText([])).toBe('');
  });

  it('英文：单复数', () => {
    setLang('en');
    expect(scheduleText({ kind: 'interval', hours: 1 })).toBe('Every hour');
    expect(scheduleText({ kind: 'interval', hours: 6 })).toBe('Every 6 hours');
    expect(scheduleText({ kind: 'weekly', days: [1, 5], time: '18:00' })).toBe('Every Mon, Fri by 18:00');
    expect(leadText(60)).toBe('Can start up to 1 hour early');
    expect(leadText(2880)).toBe('Can start up to 2 days early');
    expect(leadText(1)).toBe('Can start up to 1 minute early');
  });

  it('状态一句话：停用、在做、等你拿主意、做完没有下一次；一次性的只说做没做', () => {
    setLang('zh');
    expect(jobStatusText(job({ enabled: false }))).toBe('已停用');
    expect(jobStatusText(job({ state: 'running' }))).toBe('在做');
    expect(jobStatusText(job({ state: 'asking', question: '要发给客户吗？' }))).toBe('等你拿主意：要发给客户吗？');
    expect(jobStatusText(job({ dueAt: null }))).toBe('做完了，没有下一次');
    expect(jobStatusText(job({ schedule: { kind: 'once', at: 1 } }))).toBe('还没做');
    expect(jobStatusText(job())).toMatch(/^下一次最晚 /);
  });
});

describe('时间线：班头提议的定时任务', () => {
  let seq = 0;
  const ev = (event: UiEvent): StoredEvent => ({ taskId: 't_x', seq: ++seq, ts: 0, event });

  it('提议时等用户点；建好的记下定时任务 id，忽略的标成已忽略', () => {
    const { items } = buildTimeline([
      ev({ t: 'job_proposal', id: 'jp1', job: draft }),
      ev({ t: 'job_proposal', id: 'jp2', job: { ...draft, title: '周报' } }),
      ev({ t: 'job_resolved', id: 'jp1', accepted: true, jobId: 'j_9' }),
      ev({ t: 'job_resolved', id: 'jp2', accepted: false }),
      ev({ t: 'job_proposal', id: 'jp3', job: draft }),
    ]);
    expect(items.map((it) => (it.kind === 'job' ? [it.id, it.accepted, it.jobId ?? null] : it.kind))).toEqual([
      ['jp1', true, 'j_9'],
      ['jp2', false, null],
      ['jp3', null, null],
    ]);
  });
});

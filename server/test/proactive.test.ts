import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { JobEngine, parseDecision, parseSuggestions } from '../src/engine/proactive.js';
import type { AskRequest } from '../src/engine/proactive.js';
import { boundNextCheck, currentDue, dueAfterDone, nextDueAfter, validateJobDraft } from '../src/engine/schedule.js';
import { TaskBusyError } from '../src/engine/taskRunner.js';
import type { JobStore, SuggestionState } from '../src/storage/jobStore.js';
import type { JobRecord, Settings } from '../src/types.js';

/**
 * 定时任务和主动帮忙：钉住几条规则——
 *   * 进了可以提前做的时间段才看；模型定的再看时间不超过剩下时间的一半；到最晚时间还没做就照做；
 *   * 做的时候在这件事自己的会话里做（完全访问），第二次接着用同一个会话；错过的只补一次；
 *   * 事件只想起关心它、已经可以开始做的那几件；
 *   * 主动帮忙总开关关着时不看、不问模型；开着时离开够久才看，建议去重，点了「不用」的不再提。
 */

const MIN = 60_000;
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m, 0, 0).getTime();
const ref = { provider: 'p', modelId: 'm', thinkingLevel: 'off' as const };

function memoryStore(initial: JobRecord[] = []) {
  const s = { jobs: initial.map((j) => structuredClone(j)), sugg: { open: [], dismissed: {}, lastSuggestAt: 0 } as SuggestionState };
  const store = {
    loadJobs: async () => structuredClone(s.jobs),
    saveJobs: async (jobs: JobRecord[]) => {
      s.jobs = structuredClone(jobs);
    },
    loadSuggestions: async () => structuredClone(s.sugg),
    saveSuggestions: async (v: SuggestionState) => {
      s.sugg = structuredClone(v);
    },
  } as unknown as JobStore;
  return { s, store };
}

interface FakeRunner {
  task: { id: string; title: string; status: string; projectPath: string; updatedAt: number };
  sent: string[];
  /** send 的第三个参数：定时任务替用户发的要标成 auto */
  sendOpts: unknown[];
  send: (p: string, ids?: string[], opts?: unknown) => Promise<void>;
  /** 状态已经是空闲、这一轮还在收尾 */
  finishing: Promise<void> | null;
  isBusy: () => boolean;
  whenIdle: () => Promise<void>;
}

function fakeManager(clock: () => number) {
  const runners = new Map<string, FakeRunner>();
  const created: Array<Record<string, unknown>> = [];
  const make = (id: string, title: string, projectPath: string, status = 'running'): FakeRunner => {
    const r: FakeRunner = {
      task: { id, title, status, projectPath, updatedAt: clock() },
      sent: [],
      sendOpts: [],
      send: async (p, _ids, opts) => {
        if (r.finishing) throw new TaskBusyError('还在收尾');
        r.sent.push(p);
        r.sendOpts.push(opts);
        r.task.status = 'running';
      },
      finishing: null,
      isBusy: () => r.finishing !== null || r.task.status === 'running',
      whenIdle: async () => {
        while (r.finishing) await r.finishing;
      },
    };
    runners.set(id, r);
    return r;
  };
  return {
    runners,
    created,
    make,
    manager: {
      get: (id: string) => runners.get(id),
      list: () => [...runners.values()].map((r) => r.task),
      create: async (input: Record<string, unknown>) => {
        created.push(input);
        const r = make(`t_job${created.length}aaaaaa`, String(input.prompt).split('\n')[0], String(input.projectPath));
        r.sent.push(String(input.prompt));
        return r;
      },
    },
  };
}

function setup(opts: { jobs?: JobRecord[]; settings?: Partial<Settings>; start?: number } = {}) {
  let now = opts.start ?? at(25, 6);
  const clock = () => now;
  const replies: string[] = [];
  const asked: AskRequest[] = [];
  const mem = memoryStore(opts.jobs);
  const m = fakeManager(clock);
  const settings = { supervisor: ref, worker: ref, permissionMode: 'ask', mode: 'solo', language: 'zh', ...opts.settings } as Settings;
  let git = 'h1';
  const engine = new JobEngine({
    manager: m.manager as never,
    models: { getUsableModel: () => ({}), modelAcceptsImages: () => true, runtime: {} } as never,
    getSettings: () => settings,
    store: mem.store,
    now: clock,
    timers: false,
    ask: async (req) => {
      asked.push(req);
      const r = replies.shift();
      if (r === undefined) throw new Error('没有准备回复');
      return r;
    },
    gitState: async () => git,
    gitSummary: async () => '分支 main，没提交的改动 0 个文件',
  });
  return {
    engine,
    asked,
    replies,
    mem,
    m,
    settings,
    setNow: (v: number) => {
      now = v;
    },
    setGit: (v: string) => {
      git = v;
    },
  };
}

const project = mkdtempSync(path.join(os.tmpdir(), 'cb-jobs-'));
afterAll(() => rmSync(project, { recursive: true, force: true }));
const daily = { title: '昨天的提交小结', instructions: '把昨天的提交整理成小结，写进 docs/daily.md', schedule: { kind: 'daily', time: '09:00' }, leadMinutes: 120, events: [] };
const reply = (decision: string, extra: Record<string, unknown> = {}) => JSON.stringify({ decision, reason: `模型说 ${decision}`, ...extra });

describe('定时任务的时间', () => {
  it('每天、每周、间隔、一次性：下一次最晚时间', () => {
    expect(nextDueAfter({ kind: 'daily', time: '09:00' }, at(25, 8), 0)).toBe(at(25, 9));
    expect(nextDueAfter({ kind: 'daily', time: '09:00' }, at(25, 9), 0)).toBe(at(26, 9));
    // 2026-12-25 是周五：下一个周一、周三
    expect(nextDueAfter({ kind: 'weekly', days: [1, 3], time: '18:00' }, at(25, 10), 0)).toBe(at(28, 18));
    expect(nextDueAfter({ kind: 'interval', hours: 6 }, at(25, 13), at(25, 0))).toBe(at(25, 18));
    expect(nextDueAfter({ kind: 'once', at: at(26, 9) }, at(25, 9), 0)).toBe(at(26, 9));
    expect(nextDueAfter({ kind: 'once', at: at(26, 9) }, at(27, 9), 0)).toBeNull();
  });

  it('错过了好几次只补一次：做完以后从现在往后算；一次性的没做完一直算错过', () => {
    const s = { kind: 'daily', time: '09:00' } as const;
    expect(currentDue(s, null, at(20, 12))).toBe(at(21, 9));
    expect(dueAfterDone(s, at(21, 9), at(25, 10), at(20, 12))).toBe(at(26, 9));
    expect(currentDue({ kind: 'once', at: at(21, 9) }, null, at(20, 12))).toBe(at(21, 9));
    expect(currentDue({ kind: 'once', at: at(21, 9) }, at(21, 9), at(20, 12))).toBeNull();
  });

  it('下次再看：至少隔 5 分钟，离最晚时间越近看得越勤，不晚于最晚时间', () => {
    const now = at(25, 7);
    expect(boundNextCheck(now, now + 3 * 60 * MIN, at(25, 9))).toBe(now + 60 * MIN);
    expect(boundNextCheck(now, now + MIN, at(25, 9))).toBe(now + 5 * MIN);
    expect(boundNextCheck(now, null, null)).toBe(now + 60 * MIN);
  });

  it('校验：扁平写法和结构化写法都认，写错了说清楚', () => {
    expect(validateJobDraft({ title: ' 周报 ', instructions: '写周报草稿', repeat: 'weekly', days: [5, 5, 1], time: '9:30', watch: ['git', 'nope'] })).toEqual({
      title: '周报',
      instructions: '写周报草稿',
      schedule: { kind: 'weekly', days: [1, 5], time: '09:30' },
      leadMinutes: 24 * 60,
      events: ['git'],
    });
    expect(validateJobDraft({ ...daily }).schedule).toEqual({ kind: 'daily', time: '09:00' });
    expect(validateJobDraft({ title: '发布', instructions: '发布 v1', repeat: 'once', at: '2026-12-31 18:00' }, at(25, 9)).schedule).toEqual({ kind: 'once', at: at(31, 18) });
    expect(() => validateJobDraft({ title: '', instructions: 'xxxx', repeat: 'daily', time: '09:00' })).toThrow('定时任务要有名字');
    expect(() => validateJobDraft({ title: 'a', instructions: 'xxxx', repeat: 'daily', time: '9点' })).toThrow('HH:MM');
    expect(() => validateJobDraft({ title: 'a', instructions: 'xxxx', repeat: 'weekly', time: '09:00' })).toThrow('星期几');
    expect(() => validateJobDraft({ title: 'a', instructions: 'xxxx', repeat: 'monthly' })).toThrow('重复方式');
  });

  it('解析模型的回答：前后有别的字也认；看不懂就报错', () => {
    const now = at(25, 7);
    expect(parseDecision('好的：{"decision":"later","reason":"数据还不齐","nextCheckMinutes":30}', now)).toEqual({ decision: 'later', reason: '数据还不齐', nextCheckAt: now + 30 * MIN });
    expect(() => parseDecision('现在就做', now)).toThrow();
    expect(parseSuggestions('{"suggestions":[{"key":"commit-wip","title":"提交没提交的改动","detail":"有 3 个文件","action":{"kind":"none"}},{"title":"","action":{}}]}')).toEqual([
      { key: 'commit-wip', title: '提交没提交的改动', detail: '有 3 个文件', action: { kind: 'none' } },
    ]);
  });
});

describe('定时任务：什么时候看、怎么做', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it('进了时间段才看；模型说过会儿再看按它说的（不超过剩下时间的一半）；说做就在完全访问的新会话里做，做完算下一次；第二次接着用同一个会话', async () => {
    await t.engine.init();
    const j = await t.engine.create(daily, project);
    expect(j.dueAt).toBe(at(25, 9));
    t.engine.tick();
    await t.engine.idle();
    expect(t.asked).toHaveLength(0);

    t.setNow(at(25, 7, 30));
    t.replies.push(reply('later', { nextCheckMinutes: 60 }));
    t.engine.tick();
    await t.engine.idle();
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0].text).toContain('这次为什么看：到了可以开始做的时间');
    expect(t.engine.get(j.id)?.nextCheckAt).toBe(at(25, 8, 15));

    t.setNow(at(25, 8, 15));
    t.replies.push(reply('run'));
    t.engine.tick();
    await t.engine.idle();
    expect(t.m.created).toHaveLength(1);
    // auto：到点替用户发的话不算用户说话（用户叫停了操控电脑，定时任务不能替用户解除）
    expect(t.m.created[0]).toMatchObject({ projectPath: project, permissionMode: 'full', mode: 'solo', auto: true });
    expect(String(t.m.created[0].prompt)).toContain('【定时任务】昨天的提交小结');
    const running = t.engine.get(j.id)!;
    expect(running.state).toBe('running');

    const runner = t.m.runners.get(running.taskId!)!;
    runner.task.status = 'idle';
    t.engine.pollTasks();
    await t.engine.idle();
    const done = t.engine.get(j.id)!;
    expect(done).toMatchObject({ state: 'waiting', doneDueAt: at(25, 9), dueAt: at(26, 9) });
    expect(done.lastRun?.status).toBe('done');

    t.setNow(at(26, 7, 10));
    t.replies.push(reply('run'));
    t.engine.tick();
    await t.engine.idle();
    expect(t.m.created).toHaveLength(1);
    expect(runner.sent).toHaveLength(2);
    expect(runner.sent[1]).toContain('上一次');
    expect(runner.sendOpts.at(-1)).toEqual({ auto: true });
  });

  it('会话状态已经是空闲、这一轮还在收尾：等它收完再发；发的时候说正在忙就过会儿再看，不算出错', async () => {
    await t.engine.init();
    const j = await t.engine.create(daily, project);
    t.setNow(at(25, 8, 15));
    t.replies.push(reply('run'));
    t.engine.tick();
    await t.engine.idle();
    const runner = t.m.runners.get(t.engine.get(j.id)!.taskId!)!;
    runner.task.status = 'idle';
    t.engine.pollTasks();
    runner.finishing = new Promise<void>((resolve) =>
      setTimeout(() => {
        runner.finishing = null;
        resolve();
      }, 50),
    );
    expect((await t.engine.runNow(j.id)).state).toBe('running');
    expect(runner.sent).toHaveLength(2);

    runner.task.status = 'idle';
    t.engine.pollTasks();
    runner.send = async () => {
      throw new TaskBusyError('正在忙');
    };
    const busy = await t.engine.runNow(j.id);
    expect(busy.state).toBe('waiting');
    expect(busy.lastRun?.status).toBe('done');
    expect(busy.checks.at(-1)?.decision).toBe('later');
  });

  it('码班没开着、错过了好几次：启动后补做一次，之后从现在往后算', async () => {
    await t.engine.init();
    const j = await t.engine.create(daily, project);
    const saved = t.mem.s.jobs;
    const later = setup({ jobs: saved, start: at(28, 10) });
    later.replies.push(reply('run'));
    await later.engine.init();
    await later.engine.idle();
    expect(later.asked[0].text).toContain('补做');
    const r = later.engine.get(j.id)!;
    expect(r.state).toBe('running');
    later.m.runners.get(r.taskId!)!.task.status = 'idle';
    later.engine.pollTasks();
    await later.engine.idle();
    expect(later.engine.get(j.id)?.dueAt).toBe(at(29, 9));
  });

  it('问不了模型：没到最晚时间就过会儿再看，到了最晚时间照做', async () => {
    await t.engine.init();
    const j = await t.engine.create(daily, project);
    t.setNow(at(25, 7, 30));
    t.engine.tick();
    await t.engine.idle();
    expect(t.engine.get(j.id)?.checks.at(-1)).toMatchObject({ decision: 'later' });
    expect(t.m.created).toHaveLength(0);
    t.setNow(at(25, 9, 1));
    t.engine.tick();
    await t.engine.idle();
    expect(t.engine.get(j.id)?.checks.at(-1)).toMatchObject({ decision: 'run', trigger: '到最晚时间了' });
    expect(t.m.created).toHaveLength(1);
  });

  it('项目有新提交：只想起关心 git、已经可以开始做的那件；5 分钟内不重复看', async () => {
    await t.engine.init();
    const a = await t.engine.create({ ...daily, title: '看提交', events: ['git'] }, project);
    await t.engine.create({ ...daily, title: '不看提交' }, project);
    t.setNow(at(25, 7, 30));
    t.replies.push(reply('later', { nextCheckMinutes: 40 }), reply('later', { nextCheckMinutes: 40 }));
    t.engine.tick();
    await t.engine.idle();
    expect(t.asked).toHaveLength(2);
    await t.engine.pollGit();
    t.setGit('h2');
    t.setNow(at(25, 7, 33));
    await t.engine.pollGit();
    await t.engine.idle();
    expect(t.asked).toHaveLength(2);
    t.setGit('h3');
    t.setNow(at(25, 7, 40));
    t.replies.push(reply('skip'));
    await t.engine.pollGit();
    await t.engine.idle();
    expect(t.asked).toHaveLength(3);
    expect(t.asked[2].text).toContain('定时任务：看提交');
    expect(t.asked[2].text).toContain('有新的提交或改动');
    expect(t.engine.get(a.id)).toMatchObject({ doneDueAt: at(25, 9), dueAt: at(26, 9) });
  });

  it('要用户拿主意：挂一条建议，用户点了就做', async () => {
    await t.engine.init();
    const j = await t.engine.create(daily, project);
    t.setNow(at(25, 7, 30));
    t.replies.push(reply('ask', { question: '要不要连周末的提交一起算？' }));
    t.engine.tick();
    await t.engine.idle();
    expect(t.engine.get(j.id)).toMatchObject({ state: 'asking', question: '要不要连周末的提交一起算？' });
    const [s] = t.engine.suggestions();
    expect(s).toMatchObject({ source: 'job', title: '「昨天的提交小结」要你拿主意', action: { kind: 'run_job', jobId: j.id } });
    const r = await t.engine.actOnSuggestion(s.id, 'accept');
    expect(r.taskId).toBe(t.engine.get(j.id)?.taskId);
    expect(t.engine.get(j.id)?.state).toBe('running');
    expect(t.engine.suggestions()).toHaveLength(0);
  });
});

describe('主动帮忙：用户回到电脑前', () => {
  it('总开关关着：不看、不问模型', async () => {
    const t = setup();
    await t.engine.init();
    expect(await t.engine.presence({ kind: 'back', awaySec: 3600, screenshot: 'AAAA', windowTitle: 'VS Code' })).toEqual({ suggested: 0 });
    expect(t.asked).toHaveLength(0);
  });

  it('开着：离开够久才看（带截图和窗口标题），建议去重；点了不用就不再提；两次之间隔够久', async () => {
    const t = setup({ settings: { proactive: { watch: true, screenshot: true, awayMinutes: 15, quietMinutes: 120 } } });
    await t.engine.init();
    t.m.make('t_abcdef01', '修登录页', project, 'error');
    expect(await t.engine.presence({ kind: 'back', awaySec: 5 * 60 })).toEqual({ suggested: 0 });
    expect(t.asked).toHaveLength(0);

    const two = JSON.stringify({
      suggestions: [
        { key: 'fix-login', title: '看看出错的「修登录页」', detail: '离开期间出错了', action: { kind: 'open_task', taskId: 't_abcdef01' } },
        { key: 'commit-wip', title: '提交没提交的改动', detail: '有 3 个文件没提交', action: { kind: 'new_task', projectPath: project, prompt: '整理并提交没提交的改动' } },
      ],
    });
    t.replies.push(two);
    expect(await t.engine.presence({ kind: 'back', awaySec: 30 * 60, screenshot: 'QUJD', windowTitle: 'VS Code — login.ts' })).toEqual({ suggested: 2 });
    expect(t.asked[0].image).toEqual({ data: 'QUJD', mimeType: 'image/jpeg' });
    expect(t.asked[0].text).toContain('用户现在用的窗口：VS Code — login.ts');
    expect(t.asked[0].text).toContain('[t_abcdef01] 修登录页（error');
    const open = t.engine.suggestions();
    expect(open.map((s) => s.key).sort()).toEqual(['commit-wip', 'fix-login']);

    await t.engine.actOnSuggestion(open.find((s) => s.key === 'commit-wip')!.id, 'dismiss');
    t.setNow(at(25, 7));
    expect(await t.engine.presence({ kind: 'back', awaySec: 30 * 60 })).toEqual({ suggested: 0 });
    expect(t.asked).toHaveLength(1);

    t.setNow(at(25, 9));
    t.replies.push(two);
    expect(await t.engine.presence({ kind: 'back', awaySec: 30 * 60 })).toEqual({ suggested: 0 });
    expect(t.asked[1].text).toContain('用户说过不用的（key）：commit-wip');
    expect(t.engine.suggestions()).toHaveLength(1);

    const r = await t.engine.actOnSuggestion(t.engine.suggestions()[0].id, 'accept');
    expect(r).toEqual({ taskId: 't_abcdef01' });
  });

  it('关了截屏：不带截图；新建任务的建议按默认权限建；模型编的项目路径不算', async () => {
    const t = setup({ settings: { proactive: { watch: true, screenshot: false, awayMinutes: 1, quietMinutes: 10 } } });
    await t.engine.init();
    t.m.make('t_abcdef02', '写文档', project, 'idle');
    t.replies.push(
      JSON.stringify({
        suggestions: [
          { key: 'tests', title: '补上测试', detail: '登录页还没有测试', action: { kind: 'new_task', projectPath: project, prompt: '给登录页补测试' } },
          { key: 'elsewhere', title: '去别的目录干活', detail: '码班没在用这个目录', action: { kind: 'new_task', projectPath: os.tmpdir(), prompt: '随便做点什么' } },
        ],
      }),
    );
    expect(await t.engine.presence({ kind: 'back', awaySec: 120, screenshot: 'QUJD' })).toEqual({ suggested: 1 });
    expect(t.engine.suggestions().map((s) => s.key)).toEqual(['tests']);
    expect(t.asked[0].image).toBeUndefined();
    const r = await t.engine.actOnSuggestion(t.engine.suggestions()[0].id, 'accept');
    expect(t.m.created.at(-1)).toMatchObject({ prompt: '给登录页补测试', projectPath: project, permissionMode: 'ask' });
    expect(r.taskId).toBe(String(t.m.created.length ? `t_job${t.m.created.length}aaaaaa` : ''));
  });
});

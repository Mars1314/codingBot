// 定时任务和主动帮忙（值班）。
//
// 定时任务：每一次都有「最晚什么时候要好」。进了可以提前做的时间段以后，码班在这些时候看一眼要不要做：
//   * 它自己上次定的再看的时间（离最晚时间越近看得越勤，见 schedule.boundNextCheck）；
//   * 和这件事有关的事发生时：项目有新提交或改动、这个项目里有任务做完或出错、用户回到电脑前、开机或电脑睡醒；
//   * 到了最晚时间还没做（码班当时没开着、电脑睡着了的，下次启动补做一次）。
// 看一眼是问一次模型（不带工具，给它整理好的情况）：现在做、过会儿再看、这次不用做，或者要用户拿主意。
// 做的时候在这件事自己的会话里接着做（第一次执行时建），完全访问权限。
//
// 主动帮忙（设置里的总开关，缺省关）：用户离开一阵又回到电脑前时，看一眼离开期间发生了什么、马上要到的事、
// 项目里的情况；开着截屏时再加上屏幕截图和当前窗口的标题。有值得说的就提一两条建议，用户点了才做。
// 这里给模型的提示不翻译；给用户看的文字（判断记录、建议的标题）由模型按界面语言写。

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { tr } from '../i18n.js';
import { projectKey } from '../storage/projectStore.js';
import { DEFAULT_PROACTIVE } from '../storage/settingsStore.js';
import type { JobStore, SuggestionState } from '../storage/jobStore.js';
import type { JobCheck, JobDecision, JobEventKind, JobRecord, ModelRef, Settings, Suggestion, SuggestionAction, TaskRecord } from '../types.js';
import { DAY, HOUR, MIN_CHECK_GAP, MINUTE, boundNextCheck, currentDue, describeSchedule, dueAfterDone, formatLocal, validateJobDraft, windowOpensAt } from './schedule.js';
import type { ModelService } from './modelService.js';
import type { TaskManager } from './taskManager.js';
import { TaskBusyError } from './taskRunner.js';

/** 问一次模型：系统提示、整理好的情况，可能带一张截图 */
export interface AskRequest {
  system: string;
  text: string;
  image?: { data: string; mimeType: string };
  ref: ModelRef;
}

/** 桌面版报上来的：用户回到电脑前了（离开了多久，开着截屏时带上截图和当前窗口标题），或者电脑睡醒了 */
export interface PresenceInfo {
  kind: 'back' | 'wake';
  awaySec?: number;
  windowTitle?: string;
  /** base64 的 JPEG */
  screenshot?: string;
}

export interface JobEngineDeps {
  manager: Pick<TaskManager, 'get' | 'create' | 'list'>;
  models: Pick<ModelService, 'getUsableModel' | 'modelAcceptsImages' | 'runtime'>;
  getSettings: () => Settings;
  store: JobStore;
  now?: () => number;
  /** 测试注入：问模型 → 回复的文字 */
  ask?: (req: AskRequest) => Promise<string>;
  /** 测试注入：项目现在的 git 状态（字符串变了就算有新提交或改动） */
  gitState?: (dir: string) => Promise<string>;
  /** 测试注入：给模型看的项目情况 */
  gitSummary?: (dir: string) => Promise<string>;
  /** false：不开定时器（测试里手动 tick） */
  timers?: boolean;
}

export class JobError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const newId = (prefix: string) => prefix + randomUUID().replaceAll('-', '').slice(0, 20);
const isBusy = (s: string | undefined) => s === 'running' || s === 'queued' || s === 'waiting';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const MAX_CHECKS = 30;
const MAX_OPEN_SUGGESTIONS = 6;
/** 用户点了「不用」的建议，多久之内不再提 */
const DISMISS_MS = 7 * DAY;

function run(cmd: string, args: string[], cwd: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

/** 项目的 git 状态：HEAD 加上没提交的改动，变了就说明有新提交或改动 */
async function defaultGitState(dir: string): Promise<string> {
  const [head, status] = await Promise.all([run('git', ['rev-parse', 'HEAD'], dir), run('git', ['status', '--porcelain'], dir)]);
  return `${head.trim()}|${status.trim()}`;
}

/** 给模型看的项目情况：分支、最近几次提交、没提交的改动 */
async function defaultGitSummary(dir: string): Promise<string> {
  const [branch, log, status] = await Promise.all([
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], dir),
    run('git', ['log', '-n', '6', '--date=format-local:%Y-%m-%d %H:%M', '--format=%ad %s'], dir),
    run('git', ['status', '--porcelain'], dir),
  ]);
  if (!branch.trim()) return '不是 git 仓库，或者读不到 git 信息';
  const changed = status.split('\n').filter((l) => l.trim()).length;
  return [`分支 ${branch.trim()}，没提交的改动 ${changed} 个文件`, log.trim() ? `最近的提交：\n${log.trim()}` : '还没有提交'].join('\n');
}

/** 从模型的回复里取出第一个 JSON 对象 */
function parseJson(text: string): Record<string, unknown> | null {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try {
    const v = JSON.parse(text.slice(s, e + 1)) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const DECISIONS: JobDecision[] = ['run', 'later', 'skip', 'ask'];

export function parseDecision(text: string, now: number): { decision: JobDecision; reason: string; nextCheckAt: number | null; question?: string } {
  const v = parseJson(text);
  const decision = v && DECISIONS.includes(v.decision as JobDecision) ? (v.decision as JobDecision) : null;
  if (!v || !decision) throw new Error(tr('模型的回答看不懂'));
  const minutes = Number(v.nextCheckMinutes);
  const question = typeof v.question === 'string' && v.question.trim() ? v.question.trim().slice(0, 300) : undefined;
  return {
    decision,
    reason: String(v.reason ?? '').trim().slice(0, 300),
    nextCheckAt: Number.isFinite(minutes) && minutes > 0 ? now + minutes * MINUTE : null,
    ...(question ? { question } : {}),
  };
}

function parseAction(a: unknown): SuggestionAction | null {
  const v = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
  if (v.kind === 'new_task' && typeof v.projectPath === 'string' && typeof v.prompt === 'string' && v.prompt.trim()) {
    return { kind: 'new_task', projectPath: v.projectPath, prompt: v.prompt.trim().slice(0, 4000) };
  }
  if (v.kind === 'open_task' && typeof v.taskId === 'string') return { kind: 'open_task', taskId: v.taskId };
  if (v.kind === 'run_job' && typeof v.jobId === 'string') return { kind: 'run_job', jobId: v.jobId };
  if (v.kind === 'none' || v.kind === undefined) return { kind: 'none' };
  return null;
}

export function parseSuggestions(text: string): Array<Pick<Suggestion, 'key' | 'title' | 'detail' | 'action'>> {
  const v = parseJson(text);
  const list = v && Array.isArray(v.suggestions) ? v.suggestions : [];
  const out: Array<Pick<Suggestion, 'key' | 'title' | 'detail' | 'action'>> = [];
  for (const x of list) {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const title = String(o.title ?? '').trim().slice(0, 80);
    const action = parseAction(o.action);
    if (!title || !action) continue;
    const key = String(o.key ?? title).trim().toLowerCase().slice(0, 60) || title;
    out.push({ key, title, detail: String(o.detail ?? '').trim().slice(0, 400), action });
  }
  return out.slice(0, 2);
}

const langName = (s: Settings) => (s.language === 'zh' ? '中文' : 'English');

/** 还剩多少时间（给模型看） */
function remaining(ms: number): string {
  if (ms <= 0) return `已经过了 ${Math.round(-ms / MINUTE)} 分钟`;
  if (ms < HOUR) return `还剩 ${Math.round(ms / MINUTE)} 分钟`;
  if (ms < 2 * DAY) return `还剩 ${(ms / HOUR).toFixed(1)} 小时`;
  return `还剩 ${(ms / DAY).toFixed(1)} 天`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const nowLine = (now: number) => `现在：${formatLocal(now)}（${WEEKDAYS[new Date(now).getDay()]}）`;

function triageSystem(s: Settings): string {
  return `你是码班的值班助手：替用户盯着一件定时要做的事，判断现在要不要做。只回一个 JSON 对象，不要写别的：
{"decision": "run" | "later" | "skip" | "ask", "reason": "一句话说明为什么", "nextCheckMinutes": 过多少分钟再看（later 和 ask 时填）, "question": "ask 时要问用户的话"}
怎么判断：
- run：现在就做。条件已经齐了（比如要汇总的东西已经有了）就提前做，别拖到最晚时间；离最晚时间不远了也要做。
- later：现在做不了或者太早（数据还不齐、要等的事还没发生）。nextCheckMinutes 填合适的时间，离最晚时间越近要越短。
- skip：这一次确实不用做（比如要汇总的东西一条都没有），这一次就算完成了。
- ask：要用户拿主意才能做（比如要花钱、要发给别人、要删东西，或者说明里没写清楚）。
到了最晚时间还没做：除非确实不用做，否则选 run。上一次出错了：看错误决定重做（run）还是问用户（ask）。
reason 和 question 用${langName(s)}写。`;
}

function suggestSystem(s: Settings): string {
  return `你是码班的助手，用户刚回到电脑前。看看下面的情况，有没有值得主动跟用户说的事：离开期间做完或出错的任务、等用户确认的事、快到最晚时间的定时任务、项目里没提交的改动，以及用户眼下正在做的事（附了截图、给了窗口标题时）里码班能帮上忙的地方，或者下一步可以怎么做。
只提真正有用、用户大概率愿意让你做的，最多 2 条；没有就回 {"suggestions": []}。用户说过不用的别再提。别提要看不到的信息才能判断的事。
只回 JSON：
{"suggestions": [{"key": "去重用的短标识（英文小写加短横线）", "title": "一句话，30 字以内", "detail": "为什么、打算怎么做，一两句", "action": 下面四种之一}]}
action：
- {"kind": "new_task", "projectPath": "项目路径（只能用下面列出的项目）", "prompt": "交给码班的任务说明：要做什么、做到什么程度"}
- {"kind": "open_task", "taskId": "请用户去看的任务 id"}
- {"kind": "run_job", "jobId": "现在就执行的定时任务 id"}
- {"kind": "none"}（只是提醒一下）
title、detail、prompt 用${langName(s)}写。`;
}

function runPrompt(j: JobRecord, why: string, now: number): string {
  const lines = [
    `【定时任务】${j.title}`,
    `${describeSchedule(j.schedule)}${j.dueAt !== null ? `，这一次最晚 ${formatLocal(j.dueAt)} 要好（${remaining(j.dueAt - now)}）` : ''}。这次为什么做：${why}`,
    '',
    '要做的事：',
    j.instructions,
  ];
  if (j.lastRun && j.lastRun.status !== 'running') {
    lines.push('', `上一次（${formatLocal(j.lastRun.at)}）：${j.lastRun.status === 'done' ? '做完了' : j.lastRun.status === 'skipped' ? '判断不用做' : '出错了'}${j.lastRun.summary ? `，${j.lastRun.summary}` : ''}`);
  }
  lines.push('', '做完用一两句话说清楚这次做了什么、结果在哪。要是看下来这次其实不用做，直接说明原因就行。');
  return lines.join('\n');
}

function normalize(j: JobRecord): JobRecord {
  return {
    ...j,
    events: Array.isArray(j.events) ? j.events : [],
    checks: Array.isArray(j.checks) ? j.checks.slice(-MAX_CHECKS) : [],
    enabled: j.enabled !== false,
    taskId: typeof j.taskId === 'string' ? j.taskId : null,
    state: j.state === 'running' || j.state === 'asking' ? j.state : 'waiting',
    lastRun: j.lastRun ?? null,
    nextCheckAt: typeof j.nextCheckAt === 'number' ? j.nextCheckAt : null,
    doneDueAt: typeof j.doneDueAt === 'number' ? j.doneDueAt : null,
  };
}

export class JobEngine {
  private jobs: JobRecord[] = [];
  private sugg: SuggestionState = { open: [], dismissed: {}, lastSuggestAt: 0 };
  private queue: Array<{ jobId: string; triggers: string[] }> = [];
  private draining = false;
  private suggesting = false;
  private timer: NodeJS.Timeout | null = null;
  private pollers: NodeJS.Timeout[] = [];
  private taskStatus = new Map<string, string>();
  private gitSeen = new Map<string, string>();
  private stopped = false;

  constructor(private readonly deps: JobEngineDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  async init(): Promise<void> {
    this.jobs = (await this.deps.store.loadJobs()).map(normalize);
    this.sugg = await this.deps.store.loadSuggestions();
    for (const t of this.deps.manager.list()) this.taskStatus.set(t.id, t.status);
    for (const j of this.jobs) {
      if (j.state === 'running') {
        // 上次退出时正在做：会话已经停了，算没做完，下面按错过的补做
        const t = j.taskId ? this.deps.manager.get(j.taskId)?.task : undefined;
        if (!t || !isBusy(t.status)) {
          j.state = 'waiting';
          if (j.lastRun?.status === 'running') j.lastRun = { ...j.lastRun, status: 'error', summary: tr('码班退出时还没做完') };
        }
      }
      j.dueAt = currentDue(j.schedule, j.doneDueAt, j.createdAt);
    }
    await this.persistJobs();
    if (this.deps.timers !== false) {
      const every = (ms: number, fn: () => unknown) => {
        const t = setInterval(() => void Promise.resolve(fn()).catch(() => undefined), ms);
        t.unref();
        this.pollers.push(t);
      };
      every(10_000, () => this.pollTasks());
      every(2 * 60_000, () => this.pollGit());
      void this.pollGit();
    }
    // 启动就算一次「醒来」：错过的、已经可以开始做的都看一眼
    this.event('wake', tr('码班启动'));
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const p of this.pollers) clearInterval(p);
    this.pollers = [];
  }

  // ---------------------------------------------------------------- 定时任务的增删改

  list(): JobRecord[] {
    return [...this.jobs].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  private mustGet(id: string): JobRecord {
    const j = this.get(id);
    if (!j) throw new JobError(tr('没有这个定时任务'), 404);
    return j;
  }

  async create(input: unknown, projectPath: string): Promise<JobRecord> {
    const now = this.now();
    const draft = validateJobDraft(input, now);
    const dir = path.resolve(String(projectPath ?? ''));
    if (!projectPath || !existsSync(dir) || !statSync(dir).isDirectory()) throw new JobError(tr('项目目录不存在：{p}', { p: String(projectPath ?? '') }));
    const j: JobRecord = {
      ...draft,
      id: newId('j_'),
      projectPath: dir,
      enabled: true,
      taskId: null,
      createdAt: now,
      updatedAt: now,
      dueAt: currentDue(draft.schedule, null, now),
      nextCheckAt: null,
      doneDueAt: null,
      state: 'waiting',
      lastRun: null,
      checks: [],
    };
    this.jobs.push(j);
    await this.persistJobs();
    this.tick();
    return j;
  }

  async update(id: string, patch: Record<string, unknown>): Promise<JobRecord> {
    const j = this.mustGet(id);
    const now = this.now();
    if (typeof patch.enabled === 'boolean') j.enabled = patch.enabled;
    const editing = ['title', 'instructions', 'schedule', 'leadMinutes', 'events'].some((k) => k in patch);
    if (editing) {
      const draft = validateJobDraft({ ...j, ...patch }, now);
      const scheduleChanged = JSON.stringify(draft.schedule) !== JSON.stringify(j.schedule);
      Object.assign(j, draft);
      if (scheduleChanged) {
        // 换了时间：从现在重新算，已经做过的不算
        j.createdAt = now;
        j.doneDueAt = null;
        j.nextCheckAt = null;
        if (j.state === 'asking') j.state = 'waiting';
        j.dueAt = currentDue(j.schedule, null, now);
      }
    }
    j.updatedAt = now;
    await this.persistJobs();
    this.tick();
    return j;
  }

  async remove(id: string): Promise<void> {
    this.mustGet(id);
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.queue = this.queue.filter((q) => q.jobId !== id);
    this.sugg.open = this.sugg.open.filter((s) => !(s.action.kind === 'run_job' && s.action.jobId === id));
    await Promise.all([this.persistJobs(), this.persistSuggestions()]);
  }

  /** 用户点了「现在执行」 */
  async runNow(id: string): Promise<JobRecord> {
    const j = this.mustGet(id);
    if (j.state === 'running') throw new JobError(tr('这个定时任务正在执行'), 409);
    if (j.state === 'asking') {
      j.state = 'waiting';
      delete j.question;
    }
    await this.startRun(j, tr('你让现在做'));
    return j;
  }

  // ---------------------------------------------------------------- 什么时候看一眼

  /** 看看哪些定时任务该看一眼了，再定下一次醒来的时间 */
  tick(): void {
    if (this.stopped) return;
    const now = this.now();
    for (const j of this.jobs) {
      if (!j.enabled || j.dueAt === null || j.state === 'running') continue;
      const open = windowOpensAt(j.dueAt, j.leadMinutes);
      if (now < open) continue;
      if (now >= j.dueAt && !j.checks.some((c) => c.at >= j.dueAt!)) {
        this.queueCheck(j, now - j.dueAt > 10 * MINUTE ? tr('错过了最晚时间（码班当时没开着或电脑睡着了），补做') : tr('到最晚时间了'));
      } else if (j.nextCheckAt === null ? !j.checks.some((c) => c.at >= open) : now >= j.nextCheckAt) {
        this.queueCheck(j, j.nextCheckAt === null ? tr('到了可以开始做的时间') : tr('到了上次定的再看的时间'));
      }
    }
    this.armTimer();
  }

  private armTimer(): void {
    if (this.deps.timers === false || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    let next = now + 10 * MINUTE;
    for (const j of this.jobs) {
      if (!j.enabled || j.dueAt === null || j.state === 'running') continue;
      for (const t of [j.nextCheckAt, windowOpensAt(j.dueAt, j.leadMinutes), j.dueAt]) if (t !== null && t > now) next = Math.min(next, t);
    }
    // 最多睡 10 分钟：电脑睡醒、改了系统时间也能接上
    this.timer = setTimeout(() => this.tick(), Math.max(1000, next - now + 500));
    this.timer.unref();
  }

  /** 和定时任务有关的事发生了：已经可以开始做、又关心这件事的，看一眼 */
  event(kind: JobEventKind, detail: string, projectPath?: string): void {
    const now = this.now();
    for (const j of this.jobs) {
      if (!j.enabled || !j.events.includes(kind) || j.dueAt === null || j.state === 'running') continue;
      if (projectPath && projectKey(j.projectPath) !== projectKey(projectPath)) continue;
      if (now < windowOpensAt(j.dueAt, j.leadMinutes)) continue;
      // 一连串的同类事（比如连着几次提交）：5 分钟内看过就不再看
      const last = j.checks[j.checks.length - 1];
      if (last && now - last.at < MIN_CHECK_GAP) continue;
      this.queueCheck(j, detail);
    }
  }

  private queueCheck(j: JobRecord, trigger: string): void {
    const q = this.queue.find((x) => x.jobId === j.id);
    if (q) {
      if (!q.triggers.includes(trigger)) q.triggers.push(trigger);
    } else {
      this.queue.push({ jobId: j.id, triggers: [trigger] });
    }
    void this.drain();
  }

  /** 一件一件地看（同一时间只问一次模型） */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && !this.stopped) {
        const q = this.queue.shift()!;
        const j = this.get(q.jobId);
        if (!j || !j.enabled || j.state === 'running') continue;
        await this.check(j, q.triggers.join(tr('；'))).catch(() => undefined);
      }
    } finally {
      this.draining = false;
    }
    this.armTimer();
  }

  /** 测试用：等手头排着的都看完 */
  async idle(): Promise<void> {
    while (this.draining || this.queue.length) await new Promise((r) => setTimeout(r, 5));
  }

  private ask(req: AskRequest): Promise<string> {
    return this.deps.ask ? this.deps.ask(req) : this.askModel(req);
  }

  private async askModel(req: AskRequest): Promise<string> {
    const model = this.deps.models.getUsableModel(req.ref, tr('值班'));
    const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [{ type: 'text', text: req.text }];
    if (req.image) content.push({ type: 'image', data: req.image.data, mimeType: req.image.mimeType });
    const res = await this.deps.models.runtime.completeSimple(
      model,
      { systemPrompt: req.system, messages: [{ role: 'user', content, timestamp: Date.now() }] },
      { maxTokens: 4096, signal: AbortSignal.timeout(120_000) },
    );
    const err = (res as { errorMessage?: string }).errorMessage;
    if (err) throw new Error(err);
    return res.content
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join('')
      .trim();
  }

  private async triageText(j: JobRecord, trigger: string, now: number): Promise<string> {
    const lines = [nowLine(now), `定时任务：${j.title}`, `每次要做：${j.instructions}`];
    if (j.dueAt !== null) {
      lines.push(`什么时候：${describeSchedule(j.schedule)}；这一次最晚 ${formatLocal(j.dueAt)}（${remaining(j.dueAt - now)}），最早可以从 ${formatLocal(windowOpensAt(j.dueAt, j.leadMinutes))} 开始做`);
    }
    lines.push(`这次为什么看：${trigger}`);
    if (j.lastRun) lines.push(`上一次（${formatLocal(j.lastRun.at)}）：${j.lastRun.status}${j.lastRun.summary ? `，${j.lastRun.summary}` : ''}`);
    else lines.push('上一次：还没做过');
    const recent = j.checks.slice(-5);
    if (recent.length) lines.push('最近几次的判断：', ...recent.map((c) => `- ${formatLocal(c.at)} ${c.decision}：${c.reason}`));
    const git = await (this.deps.gitSummary ?? defaultGitSummary)(j.projectPath).catch(() => '');
    lines.push(`项目 ${j.projectPath}：`, git || '读不到项目情况');
    return lines.join('\n');
  }

  private pushCheck(j: JobRecord, c: JobCheck): void {
    j.checks.push(c);
    if (j.checks.length > MAX_CHECKS) j.checks = j.checks.slice(-MAX_CHECKS);
    j.updatedAt = c.at;
  }

  private async check(j: JobRecord, trigger: string): Promise<void> {
    const now = this.now();
    const settings = this.deps.getSettings();
    const ref = settings.worker ?? settings.supervisor;
    let d: ReturnType<typeof parseDecision>;
    try {
      if (!ref) throw new Error(tr('还没选默认的模型'));
      d = parseDecision(await this.ask({ system: triageSystem(settings), text: await this.triageText(j, trigger, now), ref }), now);
    } catch (e) {
      // 问不了模型（没配好、网络断了）：到了最晚时间就照做，没到就过会儿再看
      const late = j.dueAt !== null && now >= j.dueAt;
      d = {
        decision: late ? 'run' : 'later',
        reason: tr('没问成模型（{p}），{p1}', { p: errText(e), p1: late ? tr('到时间了先照做') : tr('过会儿再看') }),
        nextCheckAt: now + 30 * MINUTE,
      };
    }
    const c: JobCheck = { at: now, trigger, decision: d.decision, reason: d.reason };
    if (d.decision === 'run') {
      this.pushCheck(j, c);
      await this.startRun(j, [trigger, d.reason].filter(Boolean).join(tr('；')));
      return;
    }
    if (d.decision === 'later') {
      j.nextCheckAt = boundNextCheck(now, d.nextCheckAt, j.dueAt);
      c.nextCheckAt = j.nextCheckAt;
      j.state = 'waiting';
    } else if (d.decision === 'skip') {
      j.lastRun = { at: now, dueAt: j.dueAt, status: 'skipped', summary: d.reason };
      this.advance(j, now);
    } else {
      j.state = 'asking';
      j.question = d.question ?? d.reason;
      j.nextCheckAt = boundNextCheck(now, d.nextCheckAt ?? now + 2 * HOUR, j.dueAt);
      c.nextCheckAt = j.nextCheckAt;
      await this.addSuggestion({
        key: `job:${j.id}:${j.dueAt ?? 0}`,
        title: tr('「{title}」要你拿主意', { title: j.title }),
        detail: j.question,
        action: { kind: 'run_job', jobId: j.id },
        source: 'job',
      });
    }
    this.pushCheck(j, c);
    await this.persistJobs();
  }

  /** 这一次做完了（或判定不用做）：算下一次 */
  private advance(j: JobRecord, now: number): void {
    j.doneDueAt = j.dueAt;
    j.dueAt = j.dueAt === null ? null : dueAfterDone(j.schedule, j.dueAt, now, j.createdAt);
    j.nextCheckAt = null;
    j.state = 'waiting';
    delete j.question;
    this.sugg.open = this.sugg.open.filter((s) => !(s.source === 'job' && s.action.kind === 'run_job' && s.action.jobId === j.id));
    void this.persistSuggestions();
  }

  private async startRun(j: JobRecord, why: string): Promise<void> {
    const settings = this.deps.getSettings();
    const runner = j.taskId ? this.deps.manager.get(j.taskId) : undefined;
    // 状态已经是空闲、这一轮还在收尾的会话：等它收完（最多 5 秒）再发，不然会被当成正在忙拒掉
    if (runner && !isBusy(runner.task.status) && runner.isBusy()) await Promise.race([runner.whenIdle(), sleep(5000)]);
    const now = this.now();
    const busyLater = async () => {
      j.nextCheckAt = boundNextCheck(now, now + 10 * MINUTE, j.dueAt);
      this.pushCheck(j, { at: now, trigger: why, decision: 'later', reason: tr('这件事的会话还在忙，等它忙完再看'), nextCheckAt: j.nextCheckAt });
      await this.persistJobs();
    };
    if (runner && (isBusy(runner.task.status) || runner.isBusy())) return busyLater();
    try {
      const prompt = runPrompt(j, why, now);
      // auto：到点替用户发的话不算用户说话（用户叫停了操控电脑，定时任务不能替用户解除）
      if (runner) {
        await runner.send(prompt, [], { auto: true });
      } else {
        if (!settings.supervisor || !settings.worker) throw new Error(tr('还没选默认的班头和工人模型'));
        const created = await this.deps.manager.create({
          prompt,
          projectPath: j.projectPath,
          supervisor: settings.supervisor,
          worker: settings.worker,
          permissionMode: 'full',
          mode: settings.mode ?? 'crew',
          auto: true,
        });
        j.taskId = created.task.id;
      }
      j.state = 'running';
      j.lastRun = { at: now, dueAt: j.dueAt, status: 'running', summary: '' };
      if (j.taskId) this.taskStatus.set(j.taskId, 'running');
    } catch (e) {
      if (e instanceof TaskBusyError) return busyLater();
      j.state = 'waiting';
      j.lastRun = { at: now, dueAt: j.dueAt, status: 'error', summary: errText(e) };
      j.nextCheckAt = boundNextCheck(now, now + 30 * MINUTE, j.dueAt);
    }
    j.updatedAt = now;
    await this.persistJobs();
  }

  /** 任务列表里状态变了：定时任务自己的会话做完了就收尾；别的任务做完或出错算一件事，想起同项目的定时任务 */
  pollTasks(): void {
    const now = this.now();
    for (const t of this.deps.manager.list()) {
      const prev = this.taskStatus.get(t.id);
      this.taskStatus.set(t.id, t.status);
      if (!isBusy(prev) || isBusy(t.status)) continue;
      const job = this.jobs.find((j) => j.taskId === t.id);
      if (job && job.state === 'running') {
        void this.finishRun(job, t, now);
        continue;
      }
      const ok = t.status === 'idle' || t.status === 'done';
      this.event('task', tr('项目里的任务「{title}」{p}', { title: t.title, p: ok ? tr('做完了') : tr('出错了') }), t.projectPath);
    }
  }

  private async finishRun(j: JobRecord, t: TaskRecord, now: number): Promise<void> {
    if (t.status === 'aborted') {
      // 用户自己中止的：这一次就不做了
      j.lastRun = { at: j.lastRun?.at ?? now, dueAt: j.dueAt, status: 'skipped', summary: tr('你中止了这一次') };
      this.advance(j, now);
    } else if (t.status === 'error') {
      j.lastRun = { at: j.lastRun?.at ?? now, dueAt: j.dueAt, status: 'error', summary: tr('出错了，点开会话看看') };
      j.state = 'waiting';
      j.nextCheckAt = boundNextCheck(now, now + 30 * MINUTE, j.dueAt);
    } else {
      j.lastRun = { at: j.lastRun?.at ?? now, dueAt: j.dueAt, status: 'done', summary: tr('做完了') };
      this.advance(j, now);
    }
    j.updatedAt = now;
    await this.persistJobs();
    this.armTimer();
  }

  /** 关心项目改动的定时任务：项目的 HEAD 或没提交的改动变了就算一件事 */
  async pollGit(): Promise<void> {
    const dirs = new Map<string, string>();
    for (const j of this.jobs) if (j.enabled && j.events.includes('git')) dirs.set(projectKey(j.projectPath), j.projectPath);
    for (const [key, dir] of dirs) {
      const state = await (this.deps.gitState ?? defaultGitState)(dir).catch(() => '');
      if (!state) continue;
      const prev = this.gitSeen.get(key);
      this.gitSeen.set(key, state);
      if (prev !== undefined && prev !== state) this.event('git', tr('项目 {name} 有新的提交或改动', { name: path.basename(dir) || dir }), dir);
    }
  }

  // ---------------------------------------------------------------- 用户回来了：主动帮忙

  async presence(info: PresenceInfo): Promise<{ suggested: number }> {
    if (info.kind === 'wake') {
      this.event('wake', tr('电脑睡醒了'));
      this.tick();
      return { suggested: 0 };
    }
    const away = Math.max(0, Math.round(info.awaySec ?? 0));
    this.event('back', tr('你回到电脑前了（离开了 {n} 分钟）', { n: Math.round(away / 60) }));
    this.tick();
    return { suggested: await this.suggest(info, away) };
  }

  private acceptsImages(ref: ModelRef): boolean {
    try {
      return this.deps.models.modelAcceptsImages(ref);
    } catch {
      return false;
    }
  }

  private async suggestText(info: PresenceInfo, away: number, now: number, withImage: boolean): Promise<string> {
    const since = now - away * 1000;
    const tasks = this.deps.manager.list();
    const lines = [nowLine(now), `用户离开了 ${Math.round(away / 60)} 分钟，刚回来。`];
    if (info.windowTitle) lines.push(`用户现在用的窗口：${info.windowTitle.slice(0, 200)}`);
    if (withImage) lines.push('附了一张用户屏幕的截图。');
    const fmt = (t: TaskRecord) => `- [${t.id}] ${t.title}（${t.status}，项目 ${t.projectPath}，${formatLocal(t.updatedAt)} 更新）`;
    const awayTasks = tasks.filter((t) => t.updatedAt >= since).slice(0, 8);
    lines.push(awayTasks.length ? '离开期间有动静的任务：' : '离开期间没有任务有动静。', ...awayTasks.map(fmt));
    const open = tasks.filter((t) => t.updatedAt < since && (t.status === 'waiting' || t.status === 'error')).slice(0, 5);
    if (open.length) lines.push('还没收尾的任务（等确认或出错了）：', ...open.map(fmt));
    const soon = this.jobs.filter((j) => j.enabled && j.dueAt !== null && j.dueAt - now < DAY).slice(0, 6);
    if (soon.length) {
      lines.push('一天之内要到的定时任务：', ...soon.map((j) => `- [${j.id}] ${j.title}：最晚 ${formatLocal(j.dueAt!)}，${j.state}${j.question ? `，在等用户：${j.question}` : ''}`));
    }
    const projects: string[] = [];
    for (const t of tasks) if (!projects.some((p) => projectKey(p) === projectKey(t.projectPath))) projects.push(t.projectPath);
    for (const p of projects.slice(0, 3)) {
      const git = await (this.deps.gitSummary ?? defaultGitSummary)(p).catch(() => '');
      lines.push(`项目 ${p}：`, git || '读不到项目情况');
    }
    const dismissed = Object.entries(this.sugg.dismissed).filter(([, at]) => now - at < DISMISS_MS).map(([k]) => k);
    if (dismissed.length) lines.push(`用户说过不用的（key）：${dismissed.join('、')}`);
    return lines.join('\n');
  }

  private async suggest(info: PresenceInfo, away: number): Promise<number> {
    const s = this.deps.getSettings();
    const p = { ...DEFAULT_PROACTIVE, ...(s.proactive ?? {}) };
    if (!p.watch || this.suggesting) return 0;
    const now = this.now();
    if (away < p.awayMinutes * 60 || now - this.sugg.lastSuggestAt < p.quietMinutes * MINUTE) return 0;
    const ref = s.supervisor ?? s.worker;
    if (!ref) return 0;
    this.suggesting = true;
    this.sugg.lastSuggestAt = now;
    try {
      const image = p.screenshot && info.screenshot && this.acceptsImages(ref) ? { data: info.screenshot, mimeType: 'image/jpeg' } : undefined;
      const text = await this.ask({ system: suggestSystem(s), text: await this.suggestText(info, away, now, !!image), ref, ...(image ? { image } : {}) });
      let added = 0;
      for (const x of parseSuggestions(text)) {
        if (await this.addSuggestion({ ...x, source: 'back' })) added += 1;
      }
      await this.persistSuggestions();
      return added;
    } catch {
      await this.persistSuggestions();
      return 0;
    } finally {
      this.suggesting = false;
    }
  }

  private async addSuggestion(x: Omit<Suggestion, 'id' | 'createdAt'>): Promise<boolean> {
    const now = this.now();
    const at = this.sugg.dismissed[x.key];
    if (at !== undefined && now - at < DISMISS_MS) return false;
    if (this.sugg.open.some((o) => o.key === x.key)) return false;
    if (x.action.kind === 'open_task' && !this.deps.manager.get(x.action.taskId)) return false;
    if (x.action.kind === 'run_job' && !this.get(x.action.jobId)) return false;
    if (x.action.kind === 'new_task' && !this.knownProject(x.action.projectPath)) return false;
    this.sugg.open.push({ ...x, id: newId('sg_'), createdAt: now });
    this.sugg.open = this.sugg.open.slice(-MAX_OPEN_SUGGESTIONS);
    await this.persistSuggestions();
    return true;
  }

  /** 建议开的新任务只能开在码班已经在用的项目里：模型编出来的路径不算 */
  private knownProject(p: string): boolean {
    const key = projectKey(p);
    return this.deps.manager.list().some((t) => projectKey(t.projectPath) === key) || this.jobs.some((j) => projectKey(j.projectPath) === key);
  }

  suggestions(): Suggestion[] {
    return [...this.sugg.open].reverse();
  }

  /** 用户点了建议：accept 照做，dismiss 记下来一段时间不再提 */
  async actOnSuggestion(id: string, act: 'accept' | 'dismiss'): Promise<{ taskId?: string }> {
    const s = this.sugg.open.find((x) => x.id === id);
    if (!s) throw new JobError(tr('这条建议已经没了'), 404);
    this.sugg.open = this.sugg.open.filter((x) => x.id !== id);
    if (act === 'dismiss') {
      const now = this.now();
      this.sugg.dismissed[s.key] = now;
      for (const [k, at] of Object.entries(this.sugg.dismissed)) if (now - at > DISMISS_MS) delete this.sugg.dismissed[k];
      await this.persistSuggestions();
      return {};
    }
    await this.persistSuggestions();
    const a = s.action;
    if (a.kind === 'open_task') {
      if (!this.deps.manager.get(a.taskId)) throw new JobError(tr('这个任务已经没了'), 404);
      return { taskId: a.taskId };
    }
    if (a.kind === 'run_job') {
      const j = await this.runNow(a.jobId);
      return j.taskId ? { taskId: j.taskId } : {};
    }
    if (a.kind === 'new_task') {
      const settings = this.deps.getSettings();
      const dir = path.resolve(a.projectPath);
      if (!existsSync(dir)) throw new JobError(tr('项目目录不存在：{p}', { p: a.projectPath }));
      if (!settings.supervisor || !settings.worker) throw new JobError(tr('还没选默认的班头和工人模型'));
      const r = await this.deps.manager.create({
        prompt: a.prompt,
        projectPath: dir,
        supervisor: settings.supervisor,
        worker: settings.worker,
        permissionMode: settings.permissionMode,
        mode: settings.mode ?? 'crew',
      });
      return { taskId: r.task.id };
    }
    return {};
  }

  private persistJobs(): Promise<void> {
    return this.deps.store.saveJobs(this.jobs).catch(() => undefined);
  }

  private persistSuggestions(): Promise<void> {
    return this.deps.store.saveSuggestions(this.sugg).catch(() => undefined);
  }
}

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { suggestCheckCommand } from '../src/engine/checkSuggest.js';
import { describeCommands, makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import { makeLoader, makeSettingsManager } from '../src/engine/pi.js';
import { supervisorToolsFor } from '../src/engine/taskRunner.js';
import { paths } from '../src/paths.js';
import { Services } from '../src/services.js';
import { notesPath } from '../src/storage/projectNotes.js';
import { ProjectStore } from '../src/storage/projectStore.js';
import type { ModelRef, StoredEvent, UiEvent } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { useTempHome } from './helpers.js';

/**
 * 设计问题的修复（docs/REVIEW-and-todo.md 第 7 节）：
 * 1. 验收手段：检查命令按项目存；没配时提示用户并给建议；派工结果附上程序记录的工人命令和退出码
 * 2. 提示词和工具对不上：note_project 进白名单；带人守则不再说班头能跑命令
 * 3. 没提交的改动：建任务时先问，可以直接在原目录里改
 * 4. 单价为 0 的模型标「未定价」（网页端，见 web/test）
 * 5. 补审时模型调用失败：如实说是调用失败，不说成班头没审
 */

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...a], { cwd, encoding: 'utf8' });
const dispatchCall = (file: string) =>
  fauxToolCall('dispatch_worker', {
    title: `写 ${file}`,
    instructions: `在项目根目录新建 ${file}，写一行内容，不要改其它文件，写完读回确认再汇报。`,
    files: [file],
    plan: [`在项目根目录新建 ${file}`, '写入一行内容并读回确认'],
    evidence: `项目根目录目前只有 README.md，还没有 ${file}；用户要的就是这个新文件。`,
    acceptance: `读回 ${file}，内容不为空`,
  });

describe('1. 检查命令按项目存，没配时有提示和建议', () => {
  let home: ReturnType<typeof useTempHome>;
  const dirs: string[] = [];
  const dir = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-df-'));
    dirs.push(d);
    return d;
  };
  beforeEach(() => {
    home = useTempHome();
  });
  afterEach(() => {
    home.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('项目检查命令：设置、读取、清除；改最近项目列表时不会把它弄丢；非法值被拒绝', async () => {
    const store = new ProjectStore();
    const a = dir();
    expect(await store.getCheck(a)).toBeNull();
    expect(await store.setCheck(a, '  npm test  ')).toBe('npm test');
    expect(await store.getCheck(a)).toBe('npm test');
    // 大小写、结尾斜杠不同也是同一个项目（Windows）
    if (process.platform === 'win32') expect(await store.getCheck(`${a.toUpperCase()}\\`)).toBe('npm test');
    await store.touch(a);
    await store.touch(dir());
    expect(await store.getCheck(a)).toBe('npm test');
    await expect(store.setCheck(a, 'npm test\nrm -rf /')).rejects.toThrow(/一行/);
    await expect(store.setCheck(a, 'x'.repeat(2001))).rejects.toThrow(/太长/);
    await expect(store.setCheck(path.join(a, 'nope'), 'npm test')).rejects.toThrow(/目录不存在/);
    expect(await store.setCheck(a, '')).toBeNull();
    expect(await store.getCheck(a)).toBeNull();
  });

  it('建议命令按项目文件猜：npm/pnpm/yarn、占位 test 脚本不算、cargo、go、pytest；猜不出就是 null', async () => {
    const make = (files: Record<string, string>) => {
      const d = dir();
      for (const [f, c] of Object.entries(files)) writeFileSync(path.join(d, f), c);
      return d;
    };
    expect(await suggestCheckCommand(make({ 'package.json': JSON.stringify({ scripts: { test: 'vitest --run' } }) }))).toBe('npm test');
    expect(await suggestCheckCommand(make({ 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }), 'pnpm-lock.yaml': '' }))).toBe('pnpm test');
    expect(await suggestCheckCommand(make({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'yarn.lock': '' }))).toBe('yarn test');
    const placeholder = 'echo "Error: no test specified" && exit 1';
    expect(await suggestCheckCommand(make({ 'package.json': JSON.stringify({ scripts: { test: placeholder, build: 'tsc' } }) }))).toBe('npm run build');
    expect(await suggestCheckCommand(make({ 'package.json': JSON.stringify({ scripts: { test: placeholder } }) }))).toBeNull();
    expect(await suggestCheckCommand(make({ 'Cargo.toml': '[package]' }))).toBe('cargo test');
    expect(await suggestCheckCommand(make({ 'go.mod': 'module x' }))).toBe('go test ./...');
    expect(await suggestCheckCommand(make({ 'pyproject.toml': '[project]' }))).toBe('pytest');
    expect(await suggestCheckCommand(make({ 'README.md': '# x' }))).toBeNull();
  });
});

describe('1. 任务里的 run_check 先用项目自己的命令；没配时每轮只提示一次', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-df-run-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  beforeEach(async () => {
    env = await makeEnv({ checkCommand: `node -e "console.log('global-default')"`, checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('项目配了自己的检查命令：用它，不用全局默认值', async () => {
    const project = newProject();
    await env.projects.setCheck(project, `node -e "console.log('project-own')"`);
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }), fauxAssistantMessage('检查过了')]);
    const r = await env.manager.create({ prompt: '跑一下检查', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const check = (await env.store.readEvents(r.task.id)).map((e) => e.event).find((e) => e.t === 'check') as Extract<UiEvent, { t: 'check' }>;
    expect(check.output).toContain('project-own');
    expect(check.output).not.toContain('global-default');
  });

  it('哪都没配：发一次「去配置」提示（带建议命令），同一轮调两次也只发一次；班头拿到的是该怎么验收', async () => {
    env.settings.checkCommand = null;
    const project = newProject();
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { test: 'vitest --run' } }));
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    let toolText = '';
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      (ctx) => {
        const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
        toolText = (last.content ?? []).map((c) => c.text ?? '').join('');
        return fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('没有检查命令，我按 diff 验收'),
    ]);
    const r = await env.manager.create({ prompt: '跑一下检查', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const evs = (await env.store.readEvents(r.task.id)).map((e) => e.event);
    const missing = evs.filter((e) => e.t === 'check_missing');
    expect(missing).toEqual([{ t: 'check_missing', projectPath: project, suggested: 'npm test' }]);
    expect(evs.some((e) => e.t === 'check')).toBe(false); // 建议命令绝不自动执行
    expect(toolText).toContain('程序记录的命令');
  });
});

describe('1. 派工结果附上程序记录的工人命令和退出码', () => {
  let env: Env;
  let work: string;
  beforeEach(async () => {
    env = await makeEnv();
    work = mkdtempSync(path.join(os.tmpdir(), 'cb-df-cmd-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(work, { recursive: true, force: true });
  });

  async function newWorker(model: ReturnType<Env['models']['getModel']>) {
    const sm = makeSettingsManager();
    const { session } = await createAgentSession({
      cwd: work,
      agentDir: paths.piAgentDir(),
      modelRuntime: env.models.runtime,
      model,
      thinkingLevel: 'off',
      tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
      resourceLoader: await makeLoader(work, sm, 'ROLE: worker'),
      settingsManager: sm,
      sessionManager: SessionManager.inMemory(work),
    });
    return session;
  }
  const order = {
    title: '跑两条命令',
    instructions: '在项目根目录依次执行 echo hello 和 exit 3 两条命令，然后汇报结果，不要改任何文件。',
    files: ['README.md'],
    plan: ['在项目根目录执行 echo hello', '再执行 exit 3，然后汇报'],
    evidence: '这是测试用的空目录，没有任何文件；这张工单只是为了看程序有没有记下命令和退出码。',
    acceptance: '汇报里写清两条命令的结果',
  };

  it('成功和失败的命令都照实记下（退出码来自工具结果，不是工人的汇报）', async () => {
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo hello' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('bash', { command: 'exit 3' })], { stopReason: 'toolUse' }),
      // 工人在汇报里撒谎：说全都通过了
      fauxAssistantMessage('## 汇报\n- 状态：完成，所有命令都成功了'),
    ]);
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: () => newWorker(wrk.getModel() as never),
      onRunUpdate: () => undefined,
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
    });
    const r = await tool.execute('id', order as never, undefined, undefined, undefined as never);
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain('## 程序记录的命令（工人实际执行的，不是它的自述）');
    expect(text).toMatch(/`echo hello` → 成功，退出码 0/);
    expect(text).toMatch(/`exit 3` → 失败，退出码 3/);
  }, 30_000);

  it('一条命令都没跑：明说「没有执行任何命令」', () => {
    expect(describeCommands([])).toContain('工人这次没有执行任何命令');
  });

  it('只列最后 10 条，并说明前面还有几条', () => {
    const list = Array.from({ length: 13 }, (_, i) => ({ id: String(i), command: `cmd${i}`, done: true, exitCode: 0, isError: false, tail: '' }));
    const text = describeCommands(list);
    expect(text).not.toContain('`cmd2`');
    expect(text).toContain('`cmd12`');
    expect(text).toContain('前面还有 3 条');
  });
});

describe('2. 提示词和工具对得上', () => {
  let env: Env;
  let project: string;
  beforeEach(async () => {
    env = await makeEnv();
    project = mkdtempSync(path.join(os.tmpdir(), 'cb-df-note-'));
    writeFileSync(path.join(project, 'README.md'), '# demo\n');
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(project, { recursive: true, force: true });
  });

  it('note_project 在两种模式的白名单里，班头真的能调用它写进项目笔记', async () => {
    expect(supervisorToolsFor('crew')).toContain('note_project');
    expect(supervisorToolsFor('solo')).toContain('note_project');
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('note_project', { section: 'pitfall', text: '测试命令要在 server 目录里跑，根目录跑会找不到配置。' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('记下了'),
    ]);
    const r = await env.manager.create({ prompt: '记一条', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const ends = (await env.store.readEvents(r.task.id)).map((e) => e.event).filter((e) => e.t === 'tool_end' && e.name === 'note_project');
    expect(ends).toHaveLength(1);
    expect((ends[0] as { isError: boolean }).isError).toBe(false);
    expect(readFileSync(notesPath(project), 'utf8')).toContain('测试命令要在 server 目录里跑');
  });

  it('带人守则不再说班头能自己跑命令，并说明要跑命令就写进工单', async () => {
    const { CREW_RULES } = await import('../src/engine/prompts.js');
    expect(CREW_RULES).not.toContain('你自己可以跑命令');
    expect(CREW_RULES).toContain('你没有命令行');
    expect(CREW_RULES).toContain('程序会把工人实际执行的命令和退出码附在派工结果里');
  });
});

describe('3. 建任务时没提交的改动先让用户选', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  let project: string;
  beforeEach(async () => {
    home = useTempHome();
    svc = await Services.create();
    app = await buildApp(svc, { webDir: null });
    for (const [p, m] of [
      ['faux-sup', 's1'],
      ['faux-wrk', 'w1'],
    ]) {
      const h = fauxProvider({ provider: p, models: [{ id: m, name: m, reasoning: false }] });
      svc.models.runtime.registerNativeProvider(h.provider);
      await svc.models.runtime.setRuntimeApiKey(p, 'faux-key-123456');
      h.setResponses([fauxAssistantMessage('好的'), fauxAssistantMessage('好的')]);
    }
    project = mkdtempSync(path.join(os.tmpdir(), 'cb-df-git-'));
    writeFileSync(path.join(project, 'README.md'), '# demo\n');
    git(project, 'init', '-q');
    git(project, 'add', 'README.md');
    git(project, 'commit', '-q', '-m', 'init');
  });
  afterEach(async () => {
    await app.close();
    await svc.shutdown();
    home.cleanup();
    rmSync(project, { recursive: true, force: true });
  });
  const create = (extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { prompt: '你好', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), ...extra },
    });

  it('干净的仓库：照常隔离开工，不用选', async () => {
    const r = await create();
    expect(r.statusCode).toBe(201);
    expect(r.json().isolation).toBe('worktree');
  });

  it('有没提交的改动：先返回 409 和改动清单，不建任务', async () => {
    writeFileSync(path.join(project, 'README.md'), '# demo\nchanged\n');
    writeFileSync(path.join(project, 'wip.txt'), 'wip\n');
    const before = svc.manager.list().length;
    const r = await create();
    expect(r.statusCode).toBe(409);
    const body = r.json() as { error: string; code: string; files: string[] };
    expect(body.code).toBe('uncommitted');
    expect(body.files).toEqual(expect.arrayContaining(['M README.md', '?? wip.txt']));
    expect(body.error).toContain('2 个还没提交的改动');
    expect(svc.manager.list().length).toBe(before);
  });

  it('选「直接在原目录里改」：不隔离，工作目录就是项目目录，能看到没提交的改动', async () => {
    writeFileSync(path.join(project, 'wip.txt'), 'wip\n');
    const r = await create({ workspace: 'inplace' });
    expect(r.statusCode).toBe(201);
    const t = r.json() as { isolation: string; workDir: string; branch: string | null };
    expect(t.isolation).toBe('none');
    expect(path.resolve(t.workDir)).toBe(path.resolve(project));
    expect(t.branch).toBeNull();
  });

  it('选「仍然隔离」：照常建 worktree（从最后一次提交开始）', async () => {
    writeFileSync(path.join(project, 'wip.txt'), 'wip\n');
    const r = await create({ workspace: 'isolated' });
    expect(r.statusCode).toBe(201);
    expect(r.json().isolation).toBe('worktree');
  });

  it('workspace 写错：400', async () => {
    expect((await create({ workspace: 'both' })).statusCode).toBe(400);
  });

  it('项目检查命令的接口：设置后出现在项目列表里；可以清除；建议命令接口只给建议', async () => {
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { test: 'vitest --run' } }));
    expect((await app.inject({ method: 'POST', url: '/api/projects', payload: { path: project } })).statusCode).toBe(200);
    const put = await app.inject({ method: 'PUT', url: '/api/projects/check', payload: { path: project, command: 'npm test' } });
    expect(put.json()).toEqual({ path: project, checkCommand: 'npm test' });
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as Array<{ path: string; checkCommand: string | null }>;
    expect(list.find((p) => path.resolve(p.path) === path.resolve(project))?.checkCommand).toBe('npm test');
    expect((await app.inject({ method: 'PUT', url: '/api/projects/check', payload: { path: project, command: 'a\nb' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/projects/check', payload: { path: project, command: 5 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/projects/check', payload: { path: project, command: null } })).json().checkCommand).toBeNull();
    const sug = await app.inject({ method: 'GET', url: `/api/projects/check-suggestion?path=${encodeURIComponent(project)}` });
    expect(sug.json().suggested).toBe('npm test');
  });
});

describe('5. 补审时模型调用失败：照实说是调用失败', () => {
  let env: Env;
  let project: string;
  beforeEach(async () => {
    env = await makeEnv();
    project = mkdtempSync(path.join(os.tmpdir(), 'cb-df-nudge-'));
    writeFileSync(path.join(project, 'README.md'), '# demo\n');
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(project, { recursive: true, force: true });
  });

  it('界面任务收工前补审，模型返回 401：审查卡片写明是调用失败，不说成班头没审', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'index.html', content: '<p>x</p>\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('写好了'),
    ]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('index.html')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('都完成了'),
      // 程序拉回来补审的那一次：上游拒绝（永久性错误，不重试）
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: '401 invalid api key' }),
    ]);
    const r = await env.manager.create({ prompt: '建 index.html', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const reviews = (await env.store.readEvents(r.task.id)).map((e: StoredEvent) => e.event).filter((e) => e.t === 'review') as Array<{ verdict: string; message?: string }>;
    expect(reviews).toHaveLength(1);
    expect(reviews[0].verdict).toBe('skipped');
    expect(reviews[0].message).toContain('补做交付审查时模型调用失败');
    expect(reviews[0].message).toContain('invalid api key');
    expect(reviews[0].message).toContain('不是班头跳过了审查');
  });
});

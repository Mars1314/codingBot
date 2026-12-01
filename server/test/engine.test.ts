import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRunCheck } from '../src/engine/runCheck.js';
import { Scheduler, SchedulerCancelled } from '../src/engine/scheduler.js';
import { createWorkspace, removeWorkspace } from '../src/engine/workspace.js';
import { paths } from '../src/paths.js';
import { DEFAULT_SETTINGS } from '../src/storage/settingsStore.js';
import type { UiEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { useTempHome } from './helpers.js';

describe('ModelService（2.1）', () => {
  let env: Env;
  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(() => env.cleanup());

  it('faux 模型能列出且有鉴权；自定义 provider 随设置和密钥变化', async () => {
    await registerFaux(env, 'faux-a', 'm-a');
    const fa = env.models.listModels('faux-a');
    expect(fa).toHaveLength(1);
    expect(fa[0]).toMatchObject({ provider: 'faux-a', id: 'm-a', hasAuth: true });

    const withCustom = {
      ...DEFAULT_SETTINGS,
      customProviders: [
        {
          id: 'my-relay',
          name: '中转站',
          baseUrl: 'https://example.invalid/v1',
          api: 'openai-completions' as const,
          models: [{ id: 'rm', name: 'RM', reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
        },
      ],
    };
    await env.models.apply(withCustom, { 'my-relay': 'sk-relay-123456' });
    expect(env.models.isCustom('my-relay')).toBe(true);
    expect(env.models.listModels('my-relay')[0]).toMatchObject({ id: 'rm', hasAuth: true, cost: { input: 1, output: 2 } });
    expect(env.models.builtinProviderIds().has('my-relay')).toBe(false);
    expect(env.models.builtinProviderIds().has('deepseek')).toBe(true);

    await env.models.apply(withCustom, {});
    expect(env.models.listModels('my-relay')[0].hasAuth).toBe(false);

    await env.models.apply(DEFAULT_SETTINGS, {});
    expect(env.models.listModels('my-relay')).toEqual([]);
    expect(env.models.isCustom('my-relay')).toBe(false);
  });

  it('内置 provider 设置密钥后模型可用，思考强度来自 SDK', async () => {
    // 没配密钥的内置供应商不再出现在下拉里（用户要「只展示自己配的」）
    expect(env.models.listModels('deepseek')).toHaveLength(0);
    await env.models.apply(DEFAULT_SETTINGS, { deepseek: 'sk-deepseek-abcdef' });
    const ds = env.models.listModels('deepseek');
    expect(ds.length).toBeGreaterThan(0);
    expect(ds.every((m) => m.hasAuth)).toBe(true);
    expect(ds[0].thinkingLevels.length).toBeGreaterThan(0);
    expect(() => env.models.getUsableModel({ provider: 'deepseek', modelId: 'nope', thinkingLevel: 'off' }, '打工模型')).toThrow(/找不到模型/);
    await env.models.apply(DEFAULT_SETTINGS, {});
    expect(() => env.models.getUsableModel({ provider: 'deepseek', modelId: ds[0].id, thinkingLevel: 'off' }, '打工模型')).toThrow(/没有配置密钥|还没有配置密钥/);
  });

  // 用户原话：「只展示用户自己配的吧，不然太多了，眼花缭乱」。
  // 内置供应商的整本目录（Anthropic 一家十几条）没配密钥时压根用不了，列出来只是干扰。
  it('模型下拉只列用户自己配的：没配密钥的内置目录不出现，配了才出现', async () => {
    await env.models.apply(DEFAULT_SETTINGS, {});
    const empty = env.models.listModels();
    expect(empty.some((m) => m.provider === 'deepseek')).toBe(false);
    expect(empty.every((m) => m.hasAuth)).toBe(true);

    await env.models.apply(DEFAULT_SETTINGS, { deepseek: 'sk-deepseek-abcdef' });
    expect(env.models.listModels().some((m) => m.provider === 'deepseek')).toBe(true);
    await env.models.apply(DEFAULT_SETTINGS, {});
  });

  it('自定义模型：input 缺省按只能输入文字，写 image 后列表里能看到', async () => {
    const base = {
      id: 'my-relay2',
      name: '中转站2',
      baseUrl: 'https://example.invalid/v1',
      api: 'openai-completions' as const,
    };
    const model = { id: 'm-txt', name: 'M', reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };

    // 没写 input：只能输入文字
    await env.models.apply({ ...DEFAULT_SETTINGS, customProviders: [{ ...base, models: [model] }] }, { 'my-relay2': 'sk-relay-abcdef' });
    const plain = env.models.listModels('my-relay2')[0];
    expect(plain.input).toEqual(['text']);
    expect(env.models.modelAcceptsImages({ provider: 'my-relay2', modelId: 'm-txt' })).toBe(false);

    // 写了 image：列表里带 image，可以看图
    await env.models.apply(
      { ...DEFAULT_SETTINGS, customProviders: [{ ...base, models: [{ ...model, input: ['text', 'image'] as ('text' | 'image')[] }] }] },
      { 'my-relay2': 'sk-relay-abcdef' },
    );
    expect(env.models.listModels('my-relay2')[0].input).toEqual(['text', 'image']);
    expect(env.models.modelAcceptsImages({ provider: 'my-relay2', modelId: 'm-txt' })).toBe(true);
    // 不存在的模型不能看图，不抛错
    expect(env.models.modelAcceptsImages({ provider: 'my-relay2', modelId: 'nope' })).toBe(false);
  });
});

describe('workspace（2.2）', () => {
  let home: ReturnType<typeof useTempHome>;
  let root: string;
  beforeEach(() => {
    home = useTempHome();
    root = mkdtempSync(path.join(os.tmpdir(), 'cb-proj-'));
  });
  afterEach(() => {
    home.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.local', ...args], { cwd, encoding: 'utf8' });
  function initRepo(dir: string, withCommit = true) {
    mkdirSync(path.join(dir, 'sub'), { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# hi\n');
    writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a\n');
    if (withCommit) {
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'init');
    }
  }

  it('git 仓库得到独立 worktree 和分支，删除时目录消失、分支保留', async () => {
    const repo = path.join(root, 'my repo'); // 路径含空格
    mkdirSync(repo);
    initRepo(repo);
    const ws = await createWorkspace('t_abc12345', repo);
    expect(ws.isolation).toBe('worktree');
    expect(ws.branch).toBe('codingbot/t_abc12345');
    expect(ws.workDir).toBe(paths.worktreeDir('t_abc12345'));
    expect(ws.baseCommit).toBe(git(repo, 'rev-parse', 'HEAD').trim()); // 记下创建时的提交，用来计算任务带来的改动
    expect(readFileSync(path.join(ws.workDir, 'README.md'), 'utf8')).toContain('# hi');
    expect(git(repo, 'branch', '--list', 'codingbot/*')).toContain('codingbot/t_abc12345');

    writeFileSync(path.join(ws.workDir, 'new.txt'), 'x');
    expect(existsSync(path.join(repo, 'new.txt'))).toBe(false); // 不影响原目录

    await removeWorkspace({ id: 't_abc12345', isolation: 'worktree', projectPath: repo });
    expect(existsSync(ws.workDir)).toBe(false);
    expect(git(repo, 'branch', '--list', 'codingbot/*')).toContain('codingbot/t_abc12345');
  });

  it('项目路径是仓库子目录时，工作目录在 worktree 的同名子目录里', async () => {
    const repo = path.join(root, 'r2');
    mkdirSync(repo);
    initRepo(repo);
    const ws = await createWorkspace('t_sub123456', path.join(repo, 'sub'));
    expect(ws.isolation).toBe('worktree');
    expect(ws.workDir).toBe(path.join(paths.worktreeDir('t_sub123456'), 'sub'));
    expect(existsSync(path.join(ws.workDir, 'a.txt'))).toBe(true);
  });

  it('普通目录、没有提交的仓库都不隔离；路径不存在会报错', async () => {
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    expect(await createWorkspace('t_plain1234', plain)).toEqual({ workDir: plain, isolation: 'none', branch: null, baseCommit: null });
    const empty = path.join(root, 'empty-repo');
    mkdirSync(empty);
    initRepo(empty, false);
    expect((await createWorkspace('t_empty1234', empty)).isolation).toBe('none');
    await expect(createWorkspace('t_missing123', path.join(root, 'nope'))).rejects.toThrow(/不存在/);
  });
});

describe('Scheduler（2.4）', () => {
  it('上限为 2 时第 3 个排队，release 后按先进先出放行；release 幂等', async () => {
    const s = new Scheduler(() => 2);
    await s.acquire('a');
    await s.acquire('b');
    const order: string[] = [];
    let queuedCalled = 0;
    const pc = s.acquire('c', () => queuedCalled++).then(() => order.push('c'));
    const pd = s.acquire('d').then(() => order.push('d'));
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual([]);
    expect(queuedCalled).toBe(1);
    expect(s.stats().queued).toEqual(['c', 'd']);
    s.release('a');
    await pc;
    expect(order).toEqual(['c']);
    s.release('a'); // 重复释放不应多放行
    s.release('a');
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['c']);
    s.release('b');
    await pd;
    expect(order).toEqual(['c', 'd']);
  });

  it('取消排队中的任务会以 SchedulerCancelled 拒绝；上限调大后 refresh 放行', async () => {
    let limit = 1;
    const s = new Scheduler(() => limit);
    await s.acquire('a');
    const pb = s.acquire('b');
    const pc = s.acquire('c');
    expect(s.cancel('b')).toBe(true);
    await expect(pb).rejects.toBeInstanceOf(SchedulerCancelled);
    expect(s.cancel('nobody')).toBe(false);
    limit = 2;
    s.refresh();
    await pc;
    expect(s.stats().running.sort()).toEqual(['a', 'c']);
  });
});

describe('run_check（2.5b）', () => {
  let dir: string;
  let events: UiEvent[];
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cb-check-'));
    events = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const make = (checkCommand: string | null, checkTimeoutSec = 30) =>
    makeRunCheck({ workDir: () => dir, settings: () => ({ checkCommand, checkTimeoutSec }), onEvent: (e) => events.push(e) });
  const run = (tool: ReturnType<typeof make>, params: unknown = {}, signal?: AbortSignal) =>
    tool.execute('id', params as never, signal, undefined, undefined as never);
  const textOf = (r: Awaited<ReturnType<typeof run>>) => (r.content[0] as { text: string }).text;

  it('退出码 1 照实返回，且不算工具错误', async () => {
    const r = await run(make('node -e "process.exit(1)"'));
    expect(textOf(r)).toContain('退出码: 1');
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    expect(events.find((e) => e.t === 'check')).toMatchObject({ t: 'check', exitCode: 1, timedOut: false });
  });

  it('未配置检查命令：告诉班头改用哪些事实验收，并发事件让界面提示用户去配置', async () => {
    for (const cmd of [null, '']) {
      events = [];
      const text = textOf(await run(make(cmd)));
      expect(text).toContain('没有配置检查命令');
      expect(text).toContain('程序记录的命令');
      expect(text).toContain('不要把没跑过的检查当成通过');
      expect(events).toEqual([{ t: 'check_missing', projectPath: dir, suggested: null }]);
    }
  });

  it('未配置检查命令时带上按项目文件猜的建议命令（只是建议，不执行）', async () => {
    const tool = makeRunCheck({
      workDir: () => dir,
      projectPath: () => '/proj',
      settings: async () => ({ checkCommand: null, checkTimeoutSec: 30 }),
      suggest: async () => 'npm test',
      onEvent: (e) => events.push(e),
    });
    await run(tool);
    expect(events).toEqual([{ t: 'check_missing', projectPath: '/proj', suggested: 'npm test' }]);
  });

  it('工具参数里的多余字段被忽略，只执行设置里的命令', async () => {
    const r = await run(make(`node -e "console.log('safe-output')"`), { command: 'echo hacked', cmd: 'echo hacked' });
    expect(textOf(r)).toContain('safe-output');
    expect(textOf(r)).not.toContain('hacked');
  });

  it('输出太长只返回末尾并带省略标记', async () => {
    const r = await run(make(`node -e "console.log('x'.repeat(20000) + 'END-MARK')"`));
    const t = textOf(r);
    expect(t).toContain('前面已省略');
    expect(t).toContain('END-MARK');
    expect(t.length).toBeLessThan(6400);
  });

  it('超时后终止整个进程树', async () => {
    const cmd = `node -e "require('fs').writeFileSync('pid.txt', String(process.pid)); setTimeout(()=>{}, 60000)"`;
    const started = Date.now();
    const r = await run(make(cmd, 2));
    expect(textOf(r)).toContain('超时');
    expect(Date.now() - started).toBeLessThan(15000);
    expect(events.find((e) => e.t === 'check')).toMatchObject({ timedOut: true, exitCode: null });
    const pid = Number(readFileSync(path.join(dir, 'pid.txt'), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive(), 8000, '子进程被杀掉');
  });

  it('收到 abort 信号时也会终止', async () => {
    const ac = new AbortController();
    const p = run(make(`node -e "setTimeout(()=>{}, 60000)"`, 60), {}, ac.signal);
    setTimeout(() => ac.abort(), 500);
    const started = Date.now();
    const r = await p;
    expect(textOf(r)).toContain('已中止');
    expect(Date.now() - started).toBeLessThan(15000);
  });
});

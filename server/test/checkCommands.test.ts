import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import type { PiSession } from '../src/engine/pi.js';
import { CREW_RULES, SUPERVISOR_PROMPT, SUPERVISOR_SOLO_PROMPT, WORKER_PROMPT } from '../src/engine/prompts.js';
import {
  checkKind,
  checksPath,
  checksSection,
  formatDuration,
  hasSecret,
  looksSuccessful,
  mergeCheckRun,
  normalizeCheckCommand,
  readCheckStore,
  recordCheckRun,
} from '../src/storage/checkCommands.js';
import type { CheckRun, CheckStore } from '../src/storage/checkCommands.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

/**
 * 用户反馈：工人改一点就编译整个项目，太慢。程序把工人实测成功的构建 / 测试命令和耗时记进项目，
 * 下一张工单、下一次会话写进系统提示，工人直接挑最快、能覆盖改动的那条，不用再摸索环境。
 */

describe('认出检查命令', () => {
  it('测试、构建、类型检查、代码检查分得清', () => {
    expect(checkKind('npm test')).toBe('test');
    expect(checkKind('npm run test -w web')).toBe('test');
    expect(checkKind('npx vitest --run test/a.test.ts')).toBe('test');
    expect(checkKind('mvn -o -q surefire:test -pl svc -Dtest=MealServiceTest')).toBe('test');
    expect(checkKind('cargo test')).toBe('test');
    expect(checkKind('npx tsc --noEmit -p web')).toBe('typecheck');
    expect(checkKind('npm run typecheck -w server')).toBe('typecheck');
    expect(checkKind('go vet ./...')).toBe('typecheck');
    expect(checkKind('npm run lint')).toBe('lint');
    expect(checkKind('npm run build -w web')).toBe('build');
    expect(checkKind('npx tsc -p web')).toBe('build');
    expect(checkKind('./gradlew assembleDebug')).toBe('build');
  });

  it('跳过测试的打包算构建，不算测试', () => {
    expect(checkKind('mvn -o clean install -DskipTests -pl api -am')).toBe('build');
    expect(checkKind('mvn -q package -Dmaven.test.skip=true')).toBe('build');
  });

  it('起服务、装依赖、看状态不是检查', () => {
    for (const c of ['npm run dev', 'npm install', 'npm ci', 'git status', 'mvn spring-boot:run', 'npx vitest --watch', 'node scripts/gen.js', 'mvn -v --version']) {
      expect(checkKind(c), c).toBeNull();
    }
  });
});

describe('整理成能复用的写法', () => {
  const wd = path.join(os.tmpdir(), 'cb-wt', 't_demo1');

  it('去掉进工作目录、看输出的尾巴，工作目录里的路径换成 .', () => {
    const fwd = wd.replace(/\\/g, '/');
    expect(normalizeCheckCommand(`cd ${fwd} && npm test -w web 2>&1 | tail -15`, [wd])).toEqual({ command: 'npm test -w web', kind: 'test' });
    expect(normalizeCheckCommand(`cd "${wd}" && npx tsc --noEmit -p ${fwd}/web`, [wd])).toEqual({ command: 'npx tsc --noEmit -p ./web', kind: 'typecheck' });
    expect(normalizeCheckCommand('npm run typecheck -w server > /tmp/tc.log 2>&1; echo "EXIT=$?"; tail -5 /tmp/tc.log')).toEqual({
      command: 'npm run typecheck -w server',
      kind: 'typecheck',
    });
    expect(normalizeCheckCommand('timeout 600 npm test -w server 2>&1 | grep -E "FAIL|×"')).toEqual({ command: 'npm test -w server', kind: 'test' });
  });

  it.runIf(process.platform === 'win32')('Git Bash 的 /c/… 写法也认得出工作目录', () => {
    const msys = wd.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/');
    expect(normalizeCheckCommand(`cd ${msys} && npm test`, [wd])).toEqual({ command: 'npm test', kind: 'test' });
  });

  it('准备环境的那几步留着：换个会话照样要先设好 PATH、JAVA_HOME', () => {
    expect(normalizeCheckCommand('export PATH=/d/Maven/bin:$PATH && mvn -q -o surefire:test -pl svc -Dtest=A 2>&1 | tail -20')).toEqual({
      command: 'export PATH=/d/Maven/bin:$PATH && mvn -q -o surefire:test -pl svc -Dtest=A',
      kind: 'test',
    });
    expect(normalizeCheckCommand('JAVA_HOME="D:/jdk17" "D:/Maven/bin/mvn.cmd" -q compile')).toEqual({
      command: 'JAVA_HOME="D:/jdk17" "D:/Maven/bin/mvn.cmd" -q compile',
      kind: 'build',
    });
  });

  it('括号、echo 分隔行都去掉；组合命令按最重的算', () => {
    expect(normalizeCheckCommand('(mvn -q -o clean install -DskipTests -pl api -am 2>&1 | tail -60); echo "EXIT=$?"')).toEqual({
      command: 'mvn -q -o clean install -DskipTests -pl api -am',
      kind: 'build',
    });
    expect(normalizeCheckCommand('echo "== STEP2"; npm run typecheck && npm test')).toEqual({ command: 'npm run typecheck && npm test', kind: 'test' });
  });

  it('夹着别的操作、或者根本不是检查：不记', () => {
    expect(normalizeCheckCommand('node scripts/gen.js && npm test')).toBeNull();
    expect(normalizeCheckCommand('npm run dev &')).toBeNull();
    expect(normalizeCheckCommand('echo hi; ls')).toBeNull();
    expect(normalizeCheckCommand(`npm test ${'x'.repeat(500)}`)).toBeNull();
  });
});

describe('只记确实成功的、不带密钥的', () => {
  it('退出码 0 且没有失败字样才算成功', () => {
    expect(looksSuccessful('npm test', 0, 'Tests  5 passed (5)')).toBe(true);
    expect(looksSuccessful('npx tsc --noEmit -p web', 0, '')).toBe(true);
    expect(looksSuccessful('npm test', 1, '')).toBe(false);
    expect(looksSuccessful('npm test', null, '')).toBe(false);
    expect(looksSuccessful('mvn -q package', 0, '[INFO] BUILD FAILURE')).toBe(false);
  });

  it('接了 tail / grep、或者用 ; 串起来时，退出码不可信，要在输出里看到成功的字样', () => {
    expect(looksSuccessful('mvn package 2>&1 | tail -40', 0, '[INFO] BUILD SUCCESS')).toBe(true);
    expect(looksSuccessful('npx tsc --noEmit -p web 2>&1 | tail -5', 0, '')).toBe(false);
    expect(looksSuccessful('npm test > t.log 2>&1; echo "EXIT=$?"; tail -5 t.log', 0, 'EXIT=0\n 3 passed')).toBe(true);
    expect(looksSuccessful('npm test > t.log 2>&1; echo "EXIT=$?"; tail -5 t.log', 0, 'EXIT=1')).toBe(false);
    expect(looksSuccessful('set -o pipefail; npm test | tail -5', 0, '')).toBe(true);
  });

  it('带密钥的命令整条不记', () => {
    expect(hasSecret('GH_TOKEN=ghp_abcdefghijklmnopqrstuvwx npm test')).toBe(true);
    expect(hasSecret('OPENAI_API_KEY=abc npm test')).toBe(true);
    expect(hasSecret('npm test -- --token abc')).toBe(true);
    expect(hasSecret('mysql -uroot -psecret demo < seed.sql && npm test')).toBe(true);
    expect(hasSecret('curl -H "Authorization: Bearer abcdefghijklmnopqrstu" x && npm test')).toBe(true);
    expect(hasSecret('mvn -q test -pl svc -Dtest=TokenServiceTest')).toBe(false);
    expect(hasSecret('export JAVA_HOME=D:/jdk17 && mvn -q compile -pl svc')).toBe(false);
  });
});

describe('存进项目、写进提示', () => {
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-checks-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('成功的记下来，失败的、看不出成功的、带密钥的不记；同一条累计次数和耗时', async () => {
    const project = newProject();
    const fast = 'mvn -o -q surefire:test -pl svc -Dtest=MealServiceTest 2>&1 | tail -20';
    const run = (command: string, exitCode: number | null, durationMs: number, output = ''): CheckRun => ({ command, exitCode, durationMs, output });
    expect(await recordCheckRun(project, run(fast, 0, 12_000, '[INFO] BUILD SUCCESS'), [project], 1000)).toBe(true);
    expect(await recordCheckRun(project, run('mvn -o test -pl svc', 0, 240_000), [project], 2000)).toBe(true);
    expect(await recordCheckRun(project, run('mvn -o test -pl svc', 1, 30_000), [project], 3000)).toBe(false);
    expect(await recordCheckRun(project, run('npx tsc --noEmit 2>&1 | tail -5', 0, 3000), [project], 3000)).toBe(false);
    expect(await recordCheckRun(project, run('API_KEY=abc npm test', 0, 3000, '3 passed'), [project], 3000)).toBe(false);
    expect(await recordCheckRun(project, run('npm run dev', 0, 3000), [project], 3000)).toBe(false);
    expect(await recordCheckRun(project, run(fast, 0, 10_000, '[INFO] BUILD SUCCESS'), [project], 4000)).toBe(true);

    const store = await readCheckStore(project);
    expect(store.commands.map((e) => [e.command, e.kind, e.okRuns, e.ms])).toEqual([
      ['mvn -o -q surefire:test -pl svc -Dtest=MealServiceTest', 'test', 2, [12_000, 10_000]],
      ['mvn -o test -pl svc', 'test', 1, [240_000]],
    ]);
    // 存在项目的 .maban 下，并且不进 git
    expect(existsSync(checksPath(project))).toBe(true);
    expect(readFileSync(path.join(project, '.gitignore'), 'utf8')).toContain('.maban/');

    const text = checksSection(store);
    expect(text).toContain('## 跑得通的检查命令');
    expect(text).toContain('测试，约 12 秒：`mvn -o -q surefire:test -pl svc -Dtest=MealServiceTest`');
    expect(text).toContain('测试，约 4 分钟（慢：改的过程中别用，交付前跑一次）：`mvn -o test -pl svc`');
    // 快的排在前面
    expect(text.indexOf('surefire:test')).toBeLessThan(text.indexOf('mvn -o test -pl svc'));
  });

  it('没有记录、文件坏了、字段不对时当成空的或者丢掉坏的那条；提示里不出这一节', async () => {
    const project = newProject();
    expect(checksSection(await readCheckStore(project))).toBe('');
    mkdirSync(path.join(project, '.maban'), { recursive: true });
    writeFileSync(checksPath(project), '{ 不是 json');
    expect((await readCheckStore(project)).commands).toEqual([]);
    writeFileSync(
      checksPath(project),
      JSON.stringify({ version: 1, commands: [{ command: 'npm test', kind: 'weird' }, { command: 'npm test', kind: 'test', ms: [5, 'x'] }] }),
    );
    expect((await readCheckStore(project)).commands).toEqual([{ command: 'npm test', kind: 'test', okRuns: 1, ms: [5], lastOkAt: 0 }]);
  });

  it('最多留 12 条，丢掉最久没成功过的；提示里只列最近用过的几条', () => {
    let store: CheckStore = { version: 1, commands: [] };
    for (let i = 0; i < 14; i++) store = mergeCheckRun(store, { command: `npm run test:${i}`, kind: 'test', ms: 1000 + i }, i);
    expect(store.commands).toHaveLength(12);
    expect(store.commands.some((e) => e.command === 'npm run test:0' || e.command === 'npm run test:1')).toBe(false);
    const text = checksSection(store, { max: 3 });
    expect(text.match(/^- /gm)).toHaveLength(3);
    expect(text).toContain('npm run test:13');
    expect(text).not.toContain('npm run test:10`');
  });

  it('同一条命令的不同写法算一条（引号、-q、-o、D:\\ 和 /d/），留最新的写法；真不一样的分开记', () => {
    let store: CheckStore = { version: 1, commands: [] };
    store = mergeCheckRun(store, { command: "cd ./admin && 'D:/Maven/bin/mvn.cmd' -s 'D:/Maven/settings.xml' -o -DskipTests package", kind: 'build', ms: 14_000 }, 1);
    store = mergeCheckRun(store, { command: 'cd admin && "D:\\Maven\\bin\\mvn.cmd" -s "D:\\Maven\\settings.xml" -q -DskipTests package', kind: 'build', ms: 12_000 }, 2);
    expect(store.commands).toHaveLength(1);
    expect(store.commands[0]).toMatchObject({ okRuns: 2, ms: [14_000, 12_000], lastOkAt: 2 });
    expect(store.commands[0].command).toContain(' -q ');
    store = mergeCheckRun(store, { command: 'cd admin && "D:\\Maven\\bin\\mvn.cmd" -s "D:\\Maven\\settings.xml" -DskipTests compile', kind: 'build', ms: 7_000 }, 3);
    expect(store.commands).toHaveLength(2);
  });

  it('耗时写成人话', () => {
    expect(formatDuration(500)).toBe('不到 1 秒');
    expect(formatDuration(12_000)).toBe('12 秒');
    expect(formatDuration(89_000)).toBe('89 秒');
    expect(formatDuration(150_000)).toBe('2.5 分钟');
    expect(formatDuration(240_000)).toBe('4 分钟');
    expect(formatDuration(900_000)).toBe('15 分钟');
  });
});

describe('工人跑完命令就交给记录器（带退出码、耗时、输出末尾）', () => {
  it('dispatch：tool_execution_end 时调用 onCommandDone', async () => {
    let listener: ((e: unknown) => void) | null = null;
    const fake = {
      sessionFile: 'x.jsonl',
      isStreaming: false,
      messages: [{ role: 'user' }, { role: 'assistant', stopReason: 'stop' }],
      subscribe: (fn: (e: unknown) => void) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      prompt: async () => {
        listener?.({ type: 'tool_execution_start', toolCallId: 'b1', toolName: 'bash', args: { command: 'npm test 2>&1 | tail -5' } });
        listener?.({
          type: 'tool_execution_end',
          toolCallId: 'b1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'Tests  3 passed (3)' }] },
          isError: false,
          durationMs: 1500,
        });
      },
      getLastAssistantText: () => '## 汇报\n- 状态：完成',
      abort: async () => undefined,
      dispose: () => undefined,
    } as unknown as PiSession;
    const done: CheckRun[] = [];
    const tool = makeDispatchWorker({
      createWorkerSession: async () => fake,
      onRunUpdate: () => undefined,
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
      onCommandDone: (r) => done.push(r),
    });
    const order = {
      title: '写 hello',
      instructions: '在项目根目录创建 hello.txt，写入一行 hello（纯文本，不要多余内容）。',
      files: ['hello.txt'],
      acceptance: 'cat hello.txt 输出 hello，且文件里没有别的行',
      plan: ['在项目根目录创建 hello.txt', '写入一行 hello 并保存'],
      evidence: '已用 ls 确认项目根目录当前没有 hello.txt；用户要求新增一个只含 hello 的文本文件。',
    };
    await tool.execute('id', order as never, undefined, undefined, undefined as never);
    expect(done).toEqual([{ command: 'npm test 2>&1 | tail -5', exitCode: 0, durationMs: 1500, output: 'Tests  3 passed (3)' }]);
  });
});

describe('提示词：改的过程中只跑小检查，整套的每批跑一次', () => {
  it('工人：别每改一处就构建整个项目；先用跑得通的检查命令；整套验收交付前跑一次', () => {
    expect(WORKER_PROMPT).toContain('别每改一处就构建或测试整个项目');
    expect(WORKER_PROMPT).toContain('跑得通的检查命令');
    expect(WORKER_PROMPT).toContain('工单的验收命令在交付前跑一次');
  });

  it('班头：验收命令只覆盖这张工单，整套的收齐后用 run_check 跑一次；单干也一样', () => {
    expect(CREW_RULES).toContain('验收命令只覆盖这张工单改到的范围');
    expect(CREW_RULES).toContain('不要让每张工单都跑一遍整套');
    expect(SUPERVISOR_PROMPT).toContain('跑得通的检查命令');
    expect(SUPERVISOR_SOLO_PROMPT).toContain('不要每改一处就构建或测试整个项目');
  });
});

describe('端到端：工人跑通的测试命令记进项目，同一项目的新任务里就有', () => {
  let env: Env;
  const dirs: string[] = [];
  const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
  beforeEach(async () => {
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('npm test 跑通 → .maban/checks.json 记下 → 新任务里班头和工人的系统提示都带上', async () => {
    const project = mkdtempSync(path.join(os.tmpdir(), 'cb-checks-run-'));
    dirs.push(project);
    writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node -e "console.log(\'Tests  3 passed (3)\')"' } }, null, 2),
    );
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'a.txt', content: 'a' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('bash', { command: 'npm test 2>&1 | tail -5' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成 a.txt'),
    ]);
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '写 a.txt',
            instructions: '在项目根目录创建 a.txt，内容是一个字母 a；只改这一个文件，别动别的。',
            files: ['a.txt'],
            acceptance: 'a.txt 在项目根目录存在，内容是 a（cat a.txt 核对），npm test 通过',
            plan: ['在项目根目录新建 a.txt', '写入 a 并保存，再跑 npm test'],
            evidence: '已用 ls 确认项目根目录当前没有 a.txt；这是本轮唯一要新增的文件。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        [
          fauxToolCall('review_delivery', {
            demand: '在项目里创建 a.txt 并跑通测试',
            items: [{ name: 'a.txt', where: '项目根目录下，内容是一个字母 a', ok: true }],
            placement: '文件落在项目根目录，没有写到子目录或多建文件，内容和工单要求一致',
            rationale: '需求就是新建这个文件，做法符合项目已有布局约定，测试也已经跑通，没有多余改动',
            verdict: 'pass',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完成：a.txt 已创建，npm test 通过。'),
    ]);
    const r = await env.manager.create({ prompt: '建 a.txt', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full' });
    await r.whenIdle();
    await waitFor(() => existsSync(checksPath(project)), 10_000);
    const store = await readCheckStore(project);
    expect(store.commands.map((e) => [e.command, e.kind, e.okRuns])).toEqual([['npm test', 'test', 1]]);
    expect(store.commands[0].ms[0]).toBeGreaterThan(0);

    // 同一个项目开新任务：班头的系统提示、它派出去的工人的系统提示都带上这条命令
    const promptOf = (ctx: { messages: Array<{ role: string }> }) => ctx.messages.filter((m) => m.role === 'system').map((m) => JSON.stringify(m)).join('\n');
    let supPrompt = '';
    let wrkPrompt = '';
    sup.setResponses([
      (ctx) => {
        supPrompt = promptOf(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall('dispatch_worker', {
              title: '写 b.txt',
              instructions: '在项目根目录创建 b.txt，内容是一个字母 b；只改这一个文件，别动别的。',
              files: ['b.txt'],
              acceptance: 'b.txt 在项目根目录存在，内容是 b（cat b.txt 核对）',
              plan: ['在项目根目录新建 b.txt', '把一个字母 b 写进 b.txt 并保存'],
              evidence: '已用 ls 确认项目根目录当前没有 b.txt；这是本轮唯一要新增的文件。',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        [
          fauxToolCall('review_delivery', {
            demand: '在项目里创建 b.txt',
            items: [{ name: 'b.txt', where: '项目根目录下，内容是一个字母 b', ok: true }],
            placement: '文件落在项目根目录，没有写到子目录或多建文件，内容和工单要求一致',
            rationale: '需求就是新建这个文件，做法符合项目已有布局约定，检查也已经跑通，没有多余改动',
            verdict: 'pass',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完成：b.txt 已创建。'),
    ]);
    wrk.setResponses([
      (ctx) => {
        wrkPrompt = promptOf(ctx);
        return fauxAssistantMessage([fauxToolCall('write', { path: 'b.txt', content: 'b' })], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('## 汇报\n- 状态：完成 b.txt'),
    ]);
    const r2 = await env.manager.create({ prompt: '建 b.txt', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full' });
    await r2.whenIdle();
    for (const p of [supPrompt, wrkPrompt]) {
      expect(p).toContain('## 跑得通的检查命令');
      expect(p).toContain('`npm test`');
    }
  }, 60_000);
});

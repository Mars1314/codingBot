import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitError, mergeTask, taskChanges } from '../src/engine/gitOps.js';
import { acquireDataDirLock, DataDirInUseError } from '../src/lock.js';
import { MemoryStore, MAX_MEMORY_CHARS, memorySection } from '../src/storage/memoryStore.js';
import { ProjectStore, projectKey } from '../src/storage/projectStore.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { useTempHome } from './helpers.js';

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
const lf = (s: string) => s.replace(/\r\n/g, '\n'); // Windows 上 git 检出会把换行转成 CRLF
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.local', ...args], { cwd, encoding: 'utf8' });

describe('数据目录锁', () => {
  let home: ReturnType<typeof useTempHome>;
  beforeEach(() => {
    home = useTempHome();
  });
  afterEach(() => home.cleanup());

  it('获取、释放、重复释放、释放后再获取', async () => {
    const release = await acquireDataDirLock(home.dir);
    expect(existsSync(path.join(home.dir, 'server.lock'))).toBe(true);
    release();
    expect(existsSync(path.join(home.dir, 'server.lock'))).toBe(false);
    release(); // 重复释放不报错
    const again = await acquireDataDirLock(home.dir);
    again();
  });

  it('持有者进程已经不在（崩溃）时自动接管', async () => {
    writeFileSync(path.join(home.dir, 'server.lock'), JSON.stringify({ pid: 2147483000, startedAt: 1 }));
    const release = await acquireDataDirLock(home.dir, 300);
    expect(JSON.parse(readFileSync(path.join(home.dir, 'server.lock'), 'utf8')).pid).toBe(process.pid);
    release();
    expect(existsSync(path.join(home.dir, 'server.lock'))).toBe(false);
  });

  it('持有者还活着时报明确的错误，包含进程号', async () => {
    // 用父进程当"另一个活着的持有者"，记录它真实的创建时间，模拟仍在持锁。
    writeFileSync(path.join(home.dir, 'server.lock'), JSON.stringify({ pid: process.ppid, startedAt: Date.now() }));
    await expect(acquireDataDirLock(home.dir, 300)).rejects.toThrow(new RegExp(`进程 ${process.ppid}`));
  });

  it('pid 被更晚启动的进程复用（创建时间晚于记录）时视为失效，自动接管', async () => {
    // 复现线上问题：锁里记的 pid 现在指向一个更晚启动的无关进程（比如系统进程）。
    // startedAt 设成远古，创建时间必然晚于它 → 老持有者已死，应接管而不是报错。
    writeFileSync(path.join(home.dir, 'server.lock'), JSON.stringify({ pid: process.ppid, startedAt: 1 }));
    const release = await acquireDataDirLock(home.dir, 300);
    expect(JSON.parse(readFileSync(path.join(home.dir, 'server.lock'), 'utf8')).pid).toBe(process.pid);
    release();
  });

  it('老锁文件没有 startedAt 时沿用旧逻辑：持有者活着就报错', async () => {
    writeFileSync(path.join(home.dir, 'server.lock'), JSON.stringify({ pid: process.ppid }));
    await expect(acquireDataDirLock(home.dir, 300)).rejects.toThrow(new RegExp(`进程 ${process.ppid}`));
  });
});

describe('项目列表与项目记忆', () => {
  let home: ReturnType<typeof useTempHome>;
  let root: string;
  beforeEach(() => {
    home = useTempHome();
    root = mkdtempSync(path.join(os.tmpdir(), 'cb-feat-'));
  });
  afterEach(() => {
    home.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  it('最近项目：最新的在最前，同一目录（大小写、斜杠不同）不重复，不存在的目录被拒绝', async () => {
    const a = path.join(root, 'A');
    const b = path.join(root, 'B');
    mkdirSync(a);
    mkdirSync(b);
    const s = new ProjectStore();
    await s.touch(a);
    await s.touch(b);
    const alternate = path.join(root, 'a');
    // Linux 和大小写敏感卷上，a 和 A 是两个不同的目录。
    await s.touch((existsSync(alternate) ? alternate : a) + path.sep);
    const list = await s.list();
    expect(list).toHaveLength(2);
    expect(projectKey(list[0])).toBe(projectKey(a));
    await expect(s.touch(path.join(root, 'nope'))).rejects.toThrow(/目录不存在/);
    await s.remove(a);
    expect(await s.list()).toHaveLength(1);
  });

  it('项目记忆：读写、追加、列表、清空、超长被拒绝；存在应用数据目录而不是用户项目里', async () => {
    const proj = path.join(root, 'proj');
    mkdirSync(proj);
    const m = new MemoryStore();
    expect(await m.get(proj)).toBe('');
    await m.append(proj, '测试命令是 pnpm test');
    await m.append(proj, '  注释用\n中文  ');
    const text = await m.get(proj);
    expect(text).toContain('- 测试命令是 pnpm test');
    expect(text).toContain('- 注释用 中文');
    expect((await m.list()).map((x) => path.resolve(x.path))).toEqual([path.resolve(proj)]);
    expect(existsSync(path.join(proj, 'AGENTS.md'))).toBe(false); // 没有写进用户的仓库
    await expect(m.set(proj, 'x'.repeat(MAX_MEMORY_CHARS + 1))).rejects.toThrow(/最多/);
    await expect(m.append(proj, '   ')).rejects.toThrow(/不能为空/);
    await m.set(proj, '');
    expect(await m.get(proj)).toBe('');
    expect(await m.list()).toEqual([]);
    expect(memorySection('')).toBe('');
    expect(memorySection('- a')).toContain('项目记忆');
  });
});

describe('改动列表与合并（真实 git）', () => {
  let env: Env;
  let root: string;
  beforeEach(async () => {
    env = await makeEnv();
    root = mkdtempSync(path.join(os.tmpdir(), 'cb-merge-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  function makeRepo() {
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nline2\n');
    writeFileSync(path.join(repo, 'b.txt'), 'bbb\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    return repo;
  }

  /** 让假模型在 worktree 里改文件，返回跑完的任务 */
  async function runTask(repo: string, writes: Array<[string, string]>) {
    const sup = await registerFaux(env, 'faux-sup', 's');
    const wrk = await registerFaux(env, 'faux-wrk', 'w');
    wrk.setResponses([...writes.map(([p, c]) => fauxAssistantMessage([fauxToolCall('write', { path: p, content: c })], { stopReason: 'toolUse' })), fauxAssistantMessage('## 汇报\n完成')]);
    sup.setResponses([
      // 合格工单：含糊工单会被程序打回（validateWorkOrder），这里要测的是改动列表，不是打回
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '改文件',
            instructions: '在 worktree 里把 a.txt 的内容改成指定那三行，并新增一个 new.txt（内容 hello），其它文件不要动。',
            files: ['a.txt', 'new.txt'],
            acceptance: 'git status 里 a.txt 显示 M、new.txt 显示新增，git diff 能看到 +CHANGED 和 +hello',
            plan: ['打开 a.txt，把内容改成 line1 / CHANGED / line3', '新建 new.txt，写入一行 hello'],
            evidence: '仓库根目录已有 a.txt（内容为 line1、line2），b.txt 不需要改；本轮只动 a.txt 并新增 new.txt。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('收尾'),
    ]);
    const r = await env.manager.create({ prompt: '改点东西', projectPath: repo, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w'), permissionMode: 'full' });
    await r.whenIdle();
    return r;
  }

  it('改动列表：已修改、新增、未跟踪文件都能看到，带增删行数和 diff', async () => {
    const repo = makeRepo();
    const r = await runTask(repo, [['a.txt', 'line1\nCHANGED\nline3\n'], ['new.txt', 'hello\n']]);
    const c = await taskChanges(r.task);
    expect(c.available).toBe(true);
    const byPath = Object.fromEntries(c.files.map((f) => [f.path, f]));
    expect(byPath['a.txt']).toMatchObject({ status: 'M' });
    expect(byPath['a.txt'].additions).toBeGreaterThan(0);
    expect(byPath['new.txt']).toMatchObject({ status: 'A', additions: 1, deletions: 0 });
    expect(byPath['b.txt']).toBeUndefined(); // 没动的文件不出现
    expect(c.diff).toContain('+CHANGED');
    expect(c.diff).toContain('+hello');
  });

  it('非隔离任务没有改动列表，并说明原因', async () => {
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    const r = await runTask(plain, [['x.txt', 'x']]);
    const c = await taskChanges(r.task);
    expect(c.available).toBe(false);
    expect(c.reason).toContain('没有隔离');
  });

  it('合并：改动进入原分支，生成合并提交；原目录里能看到文件', async () => {
    const repo = makeRepo();
    const r = await runTask(repo, [['a.txt', 'line1\nline2\nline3\n'], ['new.txt', 'hello\n']]);
    const res = await r.merge();
    expect(res.into).toBe('main');
    expect(res.files).toBe(2);
    expect(lf(readFileSync(path.join(repo, 'new.txt'), 'utf8'))).toBe('hello\n');
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('line1\nline2\nline3\n');
    expect(git(repo, 'log', '--oneline', '-1')).toContain('合并 codingBot 任务');
    expect(git(repo, 'status', '--porcelain').trim()).toBe('');
    expect(r.task.mergedAt).not.toBeNull();
    expect(r.task.mergeCommit).toBe(git(repo, 'rev-parse', 'HEAD').trim());
    expect((await env.store.readEvents(r.task.id)).some((e) => e.event.t === 'merged')).toBe(true);
    await expect(r.merge()).rejects.toThrow(/没有需要合并/); // 重复合并
  });

  it('原目录有未提交改动时拒绝合并，原目录和任务分支都不变', async () => {
    const repo = makeRepo();
    const r = await runTask(repo, [['new.txt', 'hello\n']]);
    writeFileSync(path.join(repo, 'a.txt'), 'my local edit\n');
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();
    await expect(r.merge()).rejects.toThrow(/未提交的改动/);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(headBefore);
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('my local edit\n'); // 用户的修改还在
    expect(existsSync(path.join(repo, 'new.txt'))).toBe(false);
    expect(r.task.mergedAt).toBeNull();
  });

  it('冲突时完整回滚：原目录回到合并前，没有留下半合并状态，并列出冲突文件', async () => {
    const repo = makeRepo();
    const r = await runTask(repo, [['a.txt', 'line1\nFROM TASK\n']]);
    // 原分支上同一行也被改了，并且已提交
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nFROM MAIN\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'main edit');
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

    const err = await r.merge().catch((e) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).files).toEqual(['a.txt']);
    expect((err as GitError).message).toContain('冲突');
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(headBefore);
    expect(git(repo, 'status', '--porcelain').trim()).toBe('');
    expect(existsSync(path.join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(lf(readFileSync(path.join(repo, 'a.txt'), 'utf8'))).toBe('line1\nFROM MAIN\n');
    expect(r.task.mergedAt).toBeNull();
  });

  it('只有隔离的任务才能合并；原项目不在分支上时拒绝', async () => {
    const plain = path.join(root, 'plain2');
    mkdirSync(plain);
    const r1 = await runTask(plain, [['x.txt', 'x']]);
    await expect(mergeTask(r1.task)).rejects.toThrow(/独立 worktree/);
  });
});

describe('重命名、置顶、归档', () => {
  let env: Env;
  let root: string;
  beforeEach(async () => {
    env = await makeEnv();
    root = mkdtempSync(path.join(os.tmpdir(), 'cb-ren-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  it('重命名：去掉多余空白、持久化、标记为用户改过；空标题和过长标题被拒绝', async () => {
    await registerFaux(env, 'faux-sup', 's');
    await registerFaux(env, 'faux-wrk', 'w');
    const r = await env.manager.create({ prompt: '原来的标题', projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await r.whenIdle();
    await r.update({ title: '  新的   标题 ' });
    expect(r.task.title).toBe('新的 标题');
    const saved = (await env.store.get(r.task.id))!;
    expect(saved).toMatchObject({ title: '新的 标题', titleEdited: true });
    await expect(r.update({ title: '   ' })).rejects.toThrow(/不能为空/);
    await expect(r.update({ title: 'x'.repeat(81) })).rejects.toThrow(/最多 80/);
    expect((await env.store.get(r.task.id))!.title).toBe('新的 标题');
  });

  it('置顶、归档、已读标记都能持久化，重启后还在', async () => {
    await registerFaux(env, 'faux-sup', 's');
    await registerFaux(env, 'faux-wrk', 'w');
    const r = await env.manager.create({ prompt: '任务', projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await r.whenIdle();
    expect(r.task.unread).toBe(true); // 后台跑完后未读
    await r.update({ pinned: true, archived: true, unread: false });
    const m2 = await env.restart();
    expect(m2.get(r.task.id)!.task).toMatchObject({ pinned: true, archived: true, unread: false });
    await m2.shutdown();
  });
});

describe('上下文压缩', () => {
  let env: Env;
  beforeEach(() => {
    process.env.CODINGBOT_TEST_KEEP_RECENT_TOKENS = '1500';
  });
  afterEach(() => {
    delete process.env.CODINGBOT_TEST_KEEP_RECENT_TOKENS;
  });
  let root: string;
  beforeEach(async () => {
    env = await makeEnv();
    root = mkdtempSync(path.join(os.tmpdir(), 'cb-ctx-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  it('用量可读：运行后有 tokens 和上下文窗口，并作为事件落盘', async () => {
    await registerFaux(env, 'faux-sup', 's');
    await registerFaux(env, 'faux-wrk', 'w');
    const r = await env.manager.create({ prompt: '你好', projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await r.whenIdle();
    const u = r.contextUsage();
    expect(u).not.toBeNull();
    expect(u!.contextWindow).toBeGreaterThan(0);
    expect((await env.store.readEvents(r.task.id)).some((e) => e.event.t === 'context')).toBe(true);
  });

  it('上下文快满时自动压缩真的会触发：发出压缩事件，之后用量下降', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's', { contextWindow: 20000 });
    await registerFaux(env, 'faux-wrk', 'w');
    const big = '这是一段用来撑大上下文的很长的文字。'.repeat(220); // 约 4000 字符 × 多轮
    sup.setResponses(Array.from({ length: 30 }, (_, i) => fauxAssistantMessage(`第 ${i + 1} 轮回复：${big}`)));
    const r = await env.manager.create({ prompt: big, projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await r.whenIdle();
    for (let i = 0; i < 14 && !(await env.store.readEvents(r.task.id)).some((e) => e.event.t === 'compaction' && e.event.phase === 'end'); i++) {
      await r.send(`继续第 ${i} 轮：${big}`);
      await r.whenIdle();
    }
    const evs = await env.store.readEvents(r.task.id);
    const comp = evs.filter((e) => e.event.t === 'compaction').map((e) => e.event as { phase: string; reason: string; ok?: boolean; error?: string });
    expect(comp.length, JSON.stringify(comp)).toBeGreaterThanOrEqual(2);
    expect(comp[0]).toMatchObject({ phase: 'start' });
    const end = comp.find((c) => c.phase === 'end')!;
    expect(end.error, end.error).toBeUndefined();
    expect(end.ok).toBe(true);
  }, 120000);

  it('手动压缩：对话很短时给中文提示；对话够长时能压缩并记录 manual 事件', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's', { contextWindow: 20000 });
    await registerFaux(env, 'faux-wrk', 'w');
    const big = '很长的内容用来撑大上下文。'.repeat(260);
    sup.setResponses([fauxAssistantMessage('好'), fauxAssistantMessage(big), fauxAssistantMessage(big), fauxAssistantMessage(big), fauxAssistantMessage('摘要：之前聊了很多内容。')]);
    const r = await env.manager.create({ prompt: '你好', projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await r.whenIdle();
    await expect(r.compact()).rejects.toThrow('对话还很短，没有可压缩的内容');
    expect(r.isBusy()).toBe(false); // 失败后任务仍可继续使用

    for (let i = 0; i < 3; i++) {
      await r.send(big);
      await r.whenIdle();
    }
    const before = r.contextUsage()!.tokens ?? 0;
    expect(before).toBeGreaterThan(1000);
    await r.compact();
    const reasons = (await env.store.readEvents(r.task.id)).filter((e) => e.event.t === 'compaction').map((e) => (e.event as { reason: string; phase: string }).reason);
    expect(reasons).toContain('manual');
  }, 60000);

  it('运行中不能压缩，会提示等任务结束', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's');
    const wrk = await registerFaux(env, 'faux-wrk', 'w', { tokensPerSecond: 3 });
    wrk.setResponses([fauxAssistantMessage('慢慢地输出一段很长的内容。'.repeat(30))]);
    sup.setResponses([
      // 合格工单（含糊的会被程序打回），这里要测的是「运行中不能压缩」
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '长输出',
            instructions: '在项目根目录新建 slow.txt，把工单里那段长文本原样写进去，然后汇报写完了。',
            files: ['slow.txt'],
            acceptance: 'slow.txt 存在，且内容与工单给的长文本一致（wc -c 对得上）',
            plan: ['在项目根目录新建 slow.txt', '把长文本写进去并保存'],
            evidence: '项目根目录当前没有 slow.txt（已用 ls 确认）；本轮只新增这一个文件。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完'),
    ]);
    const r = await env.manager.create({ prompt: '做', projectPath: root, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
    await waitFor(() => r.isBusy() && r.task.workerRuns.length > 0, 20000, '任务运行中');
    await expect(r.compact()).rejects.toThrow('任务正在运行');
    await r.abort();
  }, 60000);
});
describe('等待、完成后的未读标记', () => {
  // S1c 改了行为：重启后任务记为 error（不再是 idle），并留一条 error 说明让用户点「继续」。
  // 已核对 HANDOFF-resilience-attachments.md S1：这条取代 HANDOFF-round2.md 里改记为 idle 的说法。
  it('重启时悬空审批被补记为失效：任务转 error，事件流里多一条 deny 和一条说明（不会出现\\"已完成 + 仍可批准\\"）', async () => {
    const env = await makeEnv();
    try {
      await registerFaux(env, 'faux-sup', 's');
      await registerFaux(env, 'faux-wrk', 'w');
      const r = await env.manager.create({ prompt: 'x', projectPath: os.tmpdir(), supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w') });
      await r.whenIdle();

      // 造一个\\"审批还在等着\\"的现场：事件流最后是 approval_request，任务文件里是 waiting。
      // 等待队列只在内存里，重启后这条审批已经不可能被点到了。
      const approval = { id: 'a_dangling', runId: 'run_x', tool: 'write', kind: 'edit' as const, summary: '写入文件 APPROVAL.md', detail: 'x', createdAt: Date.now() };
      const before = await env.store.readEvents(r.task.id);
      await env.store.appendEvent({ taskId: r.task.id, seq: before[before.length - 1].seq + 1, ts: Date.now(), event: { t: 'approval_request', approval } });
      await env.store.save({ ...r.task, status: 'waiting' });

      const m2 = await env.restart();
      const restored = m2.get(r.task.id)!;
      expect(restored.task.status).toBe('error');
      const events = await env.store.readEvents(r.task.id);
      const resolved = events.filter((e) => e.event.t === 'approval_resolved').map((e) => e.event as { id: string; decision: string; feedback?: string });
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ id: 'a_dangling', decision: 'deny' });
      expect(resolved[0].feedback).toContain('已失效');
      // 重启中断的说明也要落进事件流，界面靠它告诉用户「点继续」
      const interrupted = events.filter((e) => e.event.t === 'error').map((e) => (e.event as { message: string }).message);
      // 用包含而不是全等：之前那次运行自己也可能留下 error 事件（faux 脚本用完等），
      // 这里只关心重启时确实补了这条说明。
      expect(interrupted).toContain('上次运行被中断（应用重启或崩溃），点「继续」接着做');
      // 事件 seq 必须继续递增，不能和已有事件撞号
      const seqs = events.map((e) => e.seq);
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      await m2.shutdown();
    } finally {
      await env.cleanup();
    }
  });
});

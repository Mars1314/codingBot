import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { denyReason, describeToolCall, needsApproval, toolKind } from '../src/engine/permissions.js';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import { paths } from '../src/paths.js';
import type { ModelRef, PermissionMode, StoredEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

describe('权限规则（纯函数）', () => {
  it('三档对三类工具的放行 / 询问矩阵', () => {
    const rows: Array<[PermissionMode, 'read' | 'edit' | 'bash' | 'other', boolean]> = [
      ['ask', 'read', false], ['ask', 'edit', true], ['ask', 'bash', true], ['ask', 'other', true],
      ['auto-edit', 'read', false], ['auto-edit', 'edit', false], ['auto-edit', 'bash', true], ['auto-edit', 'other', true],
      ['full', 'read', false], ['full', 'edit', false], ['full', 'bash', false], ['full', 'other', false],
    ];
    for (const [mode, kind, expected] of rows) expect(needsApproval(mode, kind), `${mode}/${kind}`).toBe(expected);
  });

  it('工具归类：不认识的工具按"需要询问"处理', () => {
    expect(['read', 'grep', 'find', 'ls'].map(toolKind)).toEqual(['read', 'read', 'read', 'read']);
    expect(['edit', 'write'].map(toolKind)).toEqual(['edit', 'edit']);
    expect(['bash', 'powershell'].map(toolKind)).toEqual(['bash', 'bash']);
    expect(toolKind('some_mcp_tool')).toBe('other');
  });

  it('审批卡片的说明：命令给全文，写文件给内容，修改给前后对比，过长会截断', () => {
    expect(describeToolCall('bash', { command: 'npm install\nrm -rf node_modules' })).toMatchObject({ summary: '运行命令：npm install', detail: 'npm install\nrm -rf node_modules' });
    expect(describeToolCall('write', { path: 'a.txt', content: 'hello' })).toMatchObject({ summary: '写入文件 a.txt', detail: 'hello' });
    const e = describeToolCall('edit', { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] });
    expect(e.summary).toBe('修改文件 a.ts（1 处）');
    expect(e.detail).toContain('原文\na');
    expect(e.detail).toContain('改为\nb');
    const long = describeToolCall('write', { path: 'big.txt', content: 'x'.repeat(10000) });
    expect(long.detail.length).toBeLessThan(3100);
    expect(long.detail).toContain('已截断');
    expect(describeToolCall('weird', undefined).summary).toBe('调用工具 weird');
  });

  it('浏览器上传文件：卡片上写清传哪几个文件，完整路径放在详情里', () => {
    const one = describeToolCall('browser', { action: 'upload', ref: 3, paths: ['C:\\work\\shots\\cover.png'] });
    expect(one.summary).toBe('在浏览器里上传 cover.png');
    expect(one.detail).toContain('C:\\work\\shots\\cover.png');
    const many = describeToolCall('browser', { action: 'upload', paths: ['a/1.png', 'a/2.png', 'a/3.png', 'a/4.png'] });
    expect(many.summary).toBe('在浏览器里上传 1.png、2.png、3.png等 4 个');
    // 别的浏览器动作照旧
    expect(describeToolCall('browser', { action: 'click', ref: 3 }).summary).toBe('调用工具 browser');
  });

  it('拒绝理由包含用户的反馈，并告诉模型换做法或说明', () => {
    expect(denyReason()).toContain('用户拒绝了这个操作');
    expect(denyReason('  不要动配置文件 ')).toContain('用户的反馈：不要动配置文件');
    expect(denyReason()).toContain('汇报里说明');
  });
});

describe('权限审批（真实走 pi 的 tool_call 钩子，模型用假的）', () => {
  let env: Env;
  const dirs: string[] = [];
  const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-perm-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  const events = (r: TaskRunner) => env.store.readEvents(r.task.id, 0);
  const ofType = async (r: TaskRunner, t: string) => (await events(r)).filter((e: StoredEvent) => e.event.t === t);
  const pendingCount = (r: TaskRunner) => r.pendingApprovals().length;

  /** 主模型派一个工单，打工模型依次调用 calls 里的工具，最后给汇报 */
  async function start(mode: PermissionMode, calls: Array<[string, Record<string, string>]>) {
    const sup = await registerFaux(env, 'faux-sup', 's');
    const wrk = await registerFaux(env, 'faux-wrk', 'w');
    wrk.setResponses([...calls.map(([tool, args]) => fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: 'toolUse' })), fauxAssistantMessage('## 汇报\n- 状态：完成')]);
    sup.setResponses([
      // 合格工单（现场情报 + 施工方案 + 可执行验收）：含糊工单会被程序打回，测不到权限流程
      fauxAssistantMessage(
        [
          fauxToolCall('dispatch_worker', {
            title: '工单',
            instructions: '在项目根目录创建 out.txt，写入一行 done，然后停手不要动别的文件。',
            files: ['out.txt'],
            acceptance: 'out.txt 存在且内容为 done（cat out.txt 核对）',
            plan: ['在项目根目录新建 out.txt', '写入一行 done 并保存'],
            evidence: '已用 ls 确认项目根目录没有 out.txt；本轮只需新增这一个文件。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('收尾'),
    ]);
    const project = newProject();
    const r = await env.manager.create({ prompt: '做', projectPath: project, supervisor: ref('faux-sup', 's'), worker: ref('faux-wrk', 'w'), permissionMode: mode });
    return { r, project, sup, wrk };
  }

  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('每次询问：写文件前停下等批准，状态为 waiting；允许后继续并完成', async () => {
    const { r, project } = await start('ask', [['write', { path: 'a.txt', content: 'A' }]]);
    await waitFor(() => pendingCount(r) === 1, 20000, '出现一条待审批');
    expect(r.task.status).toBe('waiting');
    expect(existsSync(path.join(project, 'a.txt'))).toBe(false); // 批准之前文件没有被写
    const [a] = r.pendingApprovals();
    expect(a).toMatchObject({ tool: 'write', kind: 'edit', summary: '写入文件 a.txt', detail: 'A' });

    expect(r.resolveApproval(a.id, 'allow')).toBe(true);
    expect(r.resolveApproval(a.id, 'allow')).toBe(false); // 重复处理返回 false
    await r.whenIdle();
    expect(readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('A');
    expect(r.task.status).toBe('idle');
    const st = (await ofType(r, 'status')).map((e) => (e.event as { status: string }).status);
    expect(st).toEqual(['running', 'waiting', 'running', 'idle']);
    expect((await ofType(r, 'approval_resolved')).map((e) => e.event)).toEqual([{ t: 'approval_resolved', id: a.id, decision: 'allow' }]);
    expect(r.task.unread).toBe(true);
  });

  it('拒绝并写反馈：操作没有执行，模型收到拒绝理由和反馈，任务不会卡死', async () => {
    const { r, project } = await start('ask', [['write', { path: 'secret.txt', content: 'X' }]]);
    await waitFor(() => pendingCount(r) === 1, 20000, '出现一条待审批');
    r.resolveApproval(r.pendingApprovals()[0].id, 'deny', '不要创建这个文件');
    await r.whenIdle();
    expect(existsSync(path.join(project, 'secret.txt'))).toBe(false);
    expect(r.task.status).toBe('idle');
    expect(r.task.workerRuns[0].status).toBe('done'); // 打工在被拒绝后继续跑完并汇报
    const dir = paths.workerSessionsDir(r.task.id);
    const session = readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n');
    expect(session).toContain('用户拒绝了这个操作');
    expect(session).toContain('不要创建这个文件');
  });

  it('自动编辑：改文件不问，运行命令要问；拒绝后命令没有执行', async () => {
    const { r, project } = await start('auto-edit', [
      ['write', { path: 'a.txt', content: 'A' }],
      ['bash', { command: 'echo hacked > bash-made.txt' }],
    ]);
    await waitFor(() => pendingCount(r) === 1, 20000, '命令出现待审批');
    expect(readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('A'); // 文件已写入，没有问
    const [a] = r.pendingApprovals();
    expect(a).toMatchObject({ tool: 'bash', kind: 'bash' });
    expect(a.detail).toContain('echo hacked');
    r.resolveApproval(a.id, 'deny');
    await r.whenIdle();
    expect(existsSync(path.join(project, 'bash-made.txt'))).toBe(false);
    expect(await ofType(r, 'approval_request')).toHaveLength(1); // 写文件没有产生审批
  });

  it('完全访问：什么都不问', async () => {
    const { r, project } = await start('full', [
      ['write', { path: 'a.txt', content: 'A' }],
      ['bash', { command: 'echo ok > b.txt' }],
    ]);
    await r.whenIdle();
    expect(await ofType(r, 'approval_request')).toHaveLength(0);
    expect(existsSync(path.join(project, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(project, 'b.txt'))).toBe(true);
    expect(r.task.status).toBe('idle');
  });

  it('只读工具在任何模式下都不问', async () => {
    const { r } = await start('ask', [
      ['read', { path: 'README.md' }],
      ['ls', {}],
    ]);
    await r.whenIdle();
    expect(await ofType(r, 'approval_request')).toHaveLength(0);
    expect(r.task.status).toBe('idle');
  });

  it('"本任务内都允许"：之后同类操作不再询问', async () => {
    const { r, project } = await start('ask', [
      ['write', { path: 'a.txt', content: 'A' }],
      ['write', { path: 'b.txt', content: 'B' }],
    ]);
    await waitFor(() => pendingCount(r) === 1, 20000, '第一条待审批');
    r.resolveApproval(r.pendingApprovals()[0].id, 'allow_task');
    await r.whenIdle();
    expect(await ofType(r, 'approval_request')).toHaveLength(1); // 第二次写文件没有再问
    expect(existsSync(path.join(project, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(project, 'b.txt'))).toBe(true);
  });

  it('运行中切换到完全访问：之后的操作立即不再询问', async () => {
    const { r, project } = await start('ask', [
      ['write', { path: 'a.txt', content: 'A' }],
      ['write', { path: 'b.txt', content: 'B' }],
    ]);
    await waitFor(() => pendingCount(r) === 1, 20000, '第一条待审批');
    await r.update({ permissionMode: 'full' });
    r.resolveApproval(r.pendingApprovals()[0].id, 'allow');
    await r.whenIdle();
    expect(await ofType(r, 'approval_request')).toHaveLength(1);
    expect(existsSync(path.join(project, 'b.txt'))).toBe(true);
    expect((await env.store.get(r.task.id))!.permissionMode).toBe('full');
  });

  it('等待审批时中止：不会挂住，待审批被自动拒绝，操作没有执行', async () => {
    const { r, project } = await start('ask', [['write', { path: 'a.txt', content: 'A' }]]);
    await waitFor(() => pendingCount(r) === 1, 20000, '待审批');
    const t0 = Date.now();
    await r.abort();
    expect(Date.now() - t0).toBeLessThan(14000);
    expect(r.task.status).toBe('aborted');
    expect(pendingCount(r)).toBe(0);
    expect(existsSync(path.join(project, 'a.txt'))).toBe(false);
    const resolved = (await ofType(r, 'approval_resolved')).map((e) => e.event as { decision: string });
    expect(resolved.map((x) => x.decision)).toEqual(['deny']);
    expect(r.isBusy()).toBe(false);
  });

  it('旧任务（没有 permissionMode 字段）按"完全访问"读取，和第一轮的实际行为一致', async () => {
    const { r } = await start('full', []);
    await r.whenIdle();
    const old = { ...r.task } as Record<string, unknown>;
    for (const k of ['permissionMode', 'pinned', 'archived', 'titleEdited', 'unread', 'baseCommit', 'mergedAt', 'mergeCommit']) delete old[k];
    writeFileSync(paths.taskFile(r.task.id), JSON.stringify(old));
    const loaded = (await env.store.get(r.task.id))!;
    expect(loaded).toMatchObject({ permissionMode: 'full', pinned: false, archived: false, titleEdited: false, unread: false, baseCommit: null, mergedAt: null });
  });
});

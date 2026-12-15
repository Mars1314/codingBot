import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { invokeMabanTool } from '../src/mcp.js';
import { paths } from '../src/paths.js';
import { Services } from '../src/services.js';
import { useTempHome } from './helpers.js';

describe('外部班头（Antigravity MCP）直连流程', () => {
  let home: ReturnType<typeof useTempHome>;
  let proj: string;
  let svc: Services;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl: string;
  const oldMabanUrl = process.env.MABAN_URL;

  beforeEach(async () => {
    home = useTempHome();
    proj = mkdtempSync(path.join(os.tmpdir(), 'cb-mcp-proj-'));
    writeFileSync(path.join(proj, 'hello.txt'), 'init\n', 'utf8');

    svc = await Services.create();
    await svc.saveSettings({
      worker: { provider: 'faux-wrk', modelId: 'wrk-1', thinkingLevel: 'off' },
      checkCommand: 'node -e "console.log(123)"',
    });
    app = await buildApp(svc);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    process.env.MABAN_URL = baseUrl;
  });

  afterEach(async () => {
    await app?.close().catch(() => undefined);
    await svc?.shutdown().catch(() => undefined);
    home.cleanup();
    if (oldMabanUrl === undefined) delete process.env.MABAN_URL;
    else process.env.MABAN_URL = oldMabanUrl;
    rmSync(proj, { recursive: true, force: true });
  });

  it('创建外部任务 → 更新清单 → 派单给码班工人 → 跑检查 → 收尾写笔记', async () => {
    const h = fauxProvider({
      provider: 'faux-wrk',
      models: [{ id: 'wrk-1', name: 'wrk-1', reasoning: false }],
    });
    svc.models.runtime.registerNativeProvider(h.provider);
    await svc.models.runtime.setRuntimeApiKey('faux-wrk', 'faux-key-123456');
    h.setResponses([
      fauxAssistantMessage([
        fauxToolCall('write', { path: path.join(proj, 'hello.txt'), content: 'updated by worker\n' }),
      ]),
      fauxAssistantMessage([
        {
          type: 'text',
          text: '## 汇报\n- 状态：完成\n- 改动文件：hello.txt\n- 质量自检：无\n- 可审查地址：无\n- 做过的验证：已写入\n- 做出的假设：无\n- 未解决的问题：无',
        },
      ]),
    ]);

    const createdJson = await invokeMabanTool('maban_create_task', {
      projectPath: proj,
      prompt: '把 hello.txt 改成 updated by worker',
    });
    const created = JSON.parse(createdJson) as { id: string; status: string };
    expect(created.id).toMatch(/^t_/);
    expect(created.status).toBe('idle');

    // 更新清单
    const planJson = await invokeMabanTool('maban_update_plan', {
      taskId: created.id,
      items: [
        { text: '修改 hello.txt', status: 'in_progress' },
        { text: '跑检查验收', status: 'pending' },
      ],
    });
    expect(JSON.parse(planJson).plan).toHaveLength(2);

    // 派发工单给码班工人
    const dispatchOut = await invokeMabanTool('maban_dispatch_worker', {
      taskId: created.id,
      order: {
        title: '修改问候语',
        instructions: '打开 hello.txt，把内容改为 updated by worker。',
        files: ['hello.txt'],
        acceptance: 'hello.txt 内容等于 updated by worker',
        plan: ['读取当前 hello.txt 的内容', '写入新内容 updated by worker'],
        evidence: '项目根目录下 hello.txt 第 1 行当前内容为 init，用户要求将其完整替换为 updated by worker。',
        step: 1,
      },
    });
    expect(dispatchOut).toContain('状态：完成');
    expect(readFileSync(path.join(proj, 'hello.txt'), 'utf8').trim()).toBe('updated by worker');

    // 跑检查
    const checkOut = await invokeMabanTool('maban_run_check', { taskId: created.id });
    expect(checkOut).toContain('123');

    // 收尾
    const finJson = await invokeMabanTool('maban_finish_task', {
      taskId: created.id,
      summary: '外部班头已验收通过。',
    });
    expect(JSON.parse(finJson).task.status).toBe('idle');

    // 事件流里应包含清单、工单运行记录、检查与收尾总结
    const events = await svc.store.readEvents(created.id, 0);
    const types = new Set(events.map((e) => e.event.t));
    expect(types.has('user')).toBe(true);
    expect(types.has('plan')).toBe(true);
    expect(types.has('worker_run')).toBe(true);
    expect(types.has('check')).toBe(true);
    expect(types.has('assistant_end')).toBe(true);
  });

  it('通过 server.json 自动发现运行中的码班服务', async () => {
    delete process.env.MABAN_URL;
    mkdirSync(path.dirname(paths.serverFile()), { recursive: true });
    writeFileSync(paths.serverFile(), JSON.stringify({ pid: process.pid, baseUrl }), 'utf8');
    const tasksJson = await invokeMabanTool('maban_list_tasks', {});
    expect(Array.isArray(JSON.parse(tasksJson))).toBe(true);
  });

  it('外部检查、收尾与派工互斥，未完成和校验失败能传回 MCP 客户端', async () => {
    const h = fauxProvider({ provider: 'faux-wrk', models: [{ id: 'wrk-1', name: 'wrk-1', reasoning: false }] });
    svc.models.runtime.registerNativeProvider(h.provider);
    await svc.models.runtime.setRuntimeApiKey('faux-wrk', 'faux-key-123456');
    const { id } = JSON.parse(await invokeMabanTool('maban_create_task', { projectPath: proj, prompt: '并发验收' }));
    const runner = svc.manager.get(id)!;
    const order = {
      title: '修改问候语', files: ['hello.txt'], acceptance: 'cat hello.txt 显示 updated',
      instructions: '打开项目根目录的 hello.txt，把其中的问候语改为 updated 并读回验证。',
      plan: ['读取当前 hello.txt 的内容', '写入新内容 updated 并读回核对'],
      evidence: '项目根目录下 hello.txt 第 1 行当前内容为 init，用户要求替换为 updated。',
    };
    await expect(invokeMabanTool('maban_dispatch_batch', { taskId: id, orders: [order, order] })).rejects.toThrow('重叠');
    await expect(invokeMabanTool('maban_dispatch_batch', { taskId: id, orders: [null, order] })).rejects.toThrow('不合格');
    h.setResponses([fauxAssistantMessage('- 状态：未完成')]);
    await expect(invokeMabanTool('maban_dispatch_worker', { taskId: id, order })).rejects.toThrow('未完成');

    await svc.saveSettings({ checkCommand: 'node -e "setTimeout(() => {}, 12000)"' });
    const check = runner.externalRunCheck();
    expect(runner.isBusy()).toBe(true);
    await expect(runner.externalDispatch([order])).rejects.toThrow('正在运行');
    await expect(runner.externalFinish('不能提前结束')).rejects.toThrow('还在跑');
    await expect(invokeMabanTool('maban_run_check', { taskId: id })).rejects.toThrow('当前任务仍在执行');
    await runner.abort();
    expect((await check).isError).toBe(true);
    expect(runner.isBusy()).toBe(false);
    const finish = runner.externalFinish('记录结果');
    await expect(runner.externalDispatch([order])).rejects.toThrow('正在运行');
    await finish;
    expect(runner.isBusy()).toBe(false);
  });
});

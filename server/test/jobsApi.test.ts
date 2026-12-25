import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { formatLocal } from '../src/engine/schedule.js';
import { supervisorToolsFor } from '../src/engine/taskRunner.js';
import { Services } from '../src/services.js';
import type { JobRecord } from '../src/types.js';
import { waitFor } from './engineEnv.js';
import { useTempHome } from './helpers.js';

/** 定时任务和主动帮忙的接口：建、改、停用、删；班头提议的定时任务确认后才建；主动帮忙的开关和建议列表 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' });

describe('定时任务和主动帮忙的接口', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-jobs-api-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  const json = (res: { payload: string }) => JSON.parse(res.payload);

  beforeEach(async () => {
    home = useTempHome();
    svc = await Services.create({ timers: false });
    app = await buildApp(svc);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await svc.shutdown();
    home.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('建、改、停用、删；写错了 400，说清楚哪里不对', async () => {
    const dir = newProject();
    const bad = await app.inject({ method: 'POST', url: '/api/jobs', payload: { title: '小结', instructions: '写昨天的提交小结', repeat: 'daily', time: '9点', projectPath: dir } });
    expect(bad.statusCode).toBe(400);
    expect(json(bad).error).toContain('HH:MM');
    const noDir = await app.inject({ method: 'POST', url: '/api/jobs', payload: { title: '小结', instructions: '写昨天的提交小结', repeat: 'daily', time: '09:00', projectPath: path.join(dir, 'nope') } });
    expect(noDir.statusCode).toBe(400);

    const created = await app.inject({ method: 'POST', url: '/api/jobs', payload: { title: '小结', instructions: '写昨天的提交小结', repeat: 'daily', time: '09:00', watch: ['git'], projectPath: dir } });
    expect(created.statusCode).toBe(200);
    const job = json(created) as JobRecord;
    expect(job).toMatchObject({ title: '小结', schedule: { kind: 'daily', time: '09:00' }, events: ['git'], enabled: true, state: 'waiting', taskId: null });
    expect(job.dueAt).toBeGreaterThan(Date.now());

    const off = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}`, payload: { enabled: false } });
    expect(json(off).enabled).toBe(false);
    const moved = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}`, payload: { schedule: { kind: 'weekly', days: [1], time: '18:00' } } });
    expect(json(moved).schedule).toEqual({ kind: 'weekly', days: [1], time: '18:00' });
    expect(new Date(json(moved).dueAt).getDay()).toBe(1);

    expect(json(await app.inject({ method: 'GET', url: '/api/jobs' }))).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/jobs/${job.id}` })).statusCode).toBe(204);
    expect(json(await app.inject({ method: 'GET', url: '/api/jobs' }))).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/jobs/${job.id}` })).statusCode).toBe(404);
  });

  it('班头提议的定时任务：确认后建在这个任务的项目里（可以顺手改名字），只能处理一次；忽略的不建', async () => {
    for (const [name, model] of [
      ['faux-sup', 's1'],
      ['faux-wrk', 'w1'],
    ]) {
      const h = fauxProvider({ provider: name, models: [{ id: model, name: model, reasoning: false }] });
      svc.models.runtime.registerNativeProvider(h.provider);
      await svc.models.runtime.setRuntimeApiKey(name, 'faux-key-123456');
      h.setResponses([fauxAssistantMessage('好的')]);
    }
    const dir = newProject();
    const res = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '以后每天早上给我提交小结', projectPath: dir, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } });
    expect(res.statusCode).toBe(201);
    const taskId = json(res).id as string;
    await waitFor(() => svc.manager.get(taskId)?.task.status === 'idle', 15000, '任务空闲');
    const seq = await svc.store.lastSeq(taskId);
    const draft = { title: '每天的提交小结', instructions: '把昨天的提交整理成小结', schedule: { kind: 'daily', time: '09:00' }, leadMinutes: 120, events: [] };
    await svc.store.appendEvent({ taskId, seq: seq + 1, ts: Date.now(), event: { t: 'job_proposal', id: 'jp_one', job: draft as never } });
    await svc.store.appendEvent({ taskId, seq: seq + 2, ts: Date.now(), event: { t: 'job_proposal', id: 'jp_two', job: draft as never } });

    const ok = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/jobs/jp_one`, payload: { accept: true, edits: { title: '早上的提交小结' } } });
    expect(ok.statusCode).toBe(200);
    const jobId = json(ok).jobId as string;
    const jobs = json(await app.inject({ method: 'GET', url: '/api/jobs' })) as JobRecord[];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: jobId, title: '早上的提交小结', projectPath: path.resolve(dir), leadMinutes: 120 });
    const again = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/jobs/jp_one`, payload: { accept: true } });
    expect(again.statusCode).toBe(400);
    expect(json(again).error).toContain('已经处理过');

    expect((await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/jobs/jp_two`, payload: { accept: false } })).statusCode).toBe(200);
    expect(json(await app.inject({ method: 'GET', url: '/api/jobs' }))).toHaveLength(1);
    const events = await svc.store.readEvents(taskId, seq);
    expect(events.filter((e) => e.event.t === 'job_resolved').map((e) => e.event)).toEqual([
      { t: 'job_resolved', id: 'jp_one', accepted: true, jobId },
      { t: 'job_resolved', id: 'jp_two', accepted: false },
    ]);

    // 连点两下「建好」：只建一个
    await svc.store.appendEvent({ taskId, seq: (await svc.store.lastSeq(taskId)) + 1, ts: Date.now(), event: { t: 'job_proposal', id: 'jp_three', job: draft as never } });
    const both = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: `/api/tasks/${taskId}/jobs/jp_three`, payload: { accept: true } })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(json(await app.inject({ method: 'GET', url: '/api/jobs' }))).toHaveLength(2);
  }, 30000);

  it('班头真的能调 propose_schedule：两种模式的白名单里都有；提议出现在对话里等用户点，写错了告诉班头', async () => {
    expect(supervisorToolsFor('crew')).toContain('propose_schedule');
    expect(supervisorToolsFor('solo')).toContain('propose_schedule');
    const hs: Record<string, ReturnType<typeof fauxProvider>> = {};
    for (const [name, model] of [
      ['faux-sup', 's1'],
      ['faux-wrk', 'w1'],
    ]) {
      const h = fauxProvider({ provider: name, models: [{ id: model, name: model, reasoning: false }] });
      svc.models.runtime.registerNativeProvider(h.provider);
      await svc.models.runtime.setRuntimeApiKey(name, 'faux-key-123456');
      hs[name] = h;
    }
    hs['faux-sup'].setResponses([
      fauxAssistantMessage([fauxToolCall('propose_schedule', { title: '周报', instructions: '汇总这周合并的改动', repeat: 'weekly', time: '6点' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('propose_schedule', { title: '周报', instructions: '汇总这周合并的改动', repeat: 'weekly', days: [5], time: '18:00', watch: ['git'] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('提议好了，你点一下确认'),
    ]);
    const dir = newProject();
    const res = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '以后每周五给我写周报', projectPath: dir, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } });
    const taskId = json(res).id as string;
    await waitFor(() => svc.manager.get(taskId)?.task.status === 'idle', 15000, '任务空闲');
    const events = (await svc.store.readEvents(taskId, 0)).map((e) => e.event);
    const ends = events.filter((e) => e.t === 'tool_end' && e.name === 'propose_schedule') as Array<{ isError: boolean }>;
    expect(ends.map((e) => e.isError)).toEqual([true, false]);
    const proposals = events.filter((e) => e.t === 'job_proposal');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ job: { title: '周报', schedule: { kind: 'weekly', days: [5], time: '18:00' }, events: ['git'], leadMinutes: 1440 } });
    expect(json(await app.inject({ method: 'GET', url: '/api/jobs' }))).toEqual([]);
  }, 30000);

  it('主动帮忙：缺省关；kind 不对 400；关着时回来不提建议；设置能开关', async () => {
    expect(json(await app.inject({ method: 'GET', url: '/api/settings' })).proactive).toEqual({ watch: false, screenshot: true, awayMinutes: 15, quietMinutes: 120 });
    expect((await app.inject({ method: 'POST', url: '/api/proactive/presence', payload: { kind: 'hello' } })).statusCode).toBe(400);
    const back = await app.inject({ method: 'POST', url: '/api/proactive/presence', payload: { kind: 'back', awaySec: 7200, screenshot: 'QUJD', windowTitle: 'VS Code' } });
    expect(json(back)).toEqual({ suggested: 0 });
    expect(json(await app.inject({ method: 'GET', url: '/api/suggestions' }))).toEqual([]);
    const on = await app.inject({ method: 'PUT', url: '/api/settings', payload: { proactive: { watch: true, awayMinutes: 30 } } });
    expect(json(on).proactive).toEqual({ watch: true, screenshot: true, awayMinutes: 30, quietMinutes: 120 });
    const badSetting = await app.inject({ method: 'PUT', url: '/api/settings', payload: { proactive: { awayMinutes: 0 } } });
    expect(badSetting.statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/suggestions/sg_nope', payload: { act: 'accept' } })).statusCode).toBe(404);
  });

  /** 不替换「问模型」那一步：真的经过 completeSimple，用假的模型服务商回话 */
  const seen: Array<{ who: string; body: string }> = [];
  const useFauxModels = async (pick: (who: string, body: string) => string, supInput: Array<'text' | 'image'> = ['text']) => {
    seen.length = 0;
    for (const [name, model, input] of [
      ['faux-sup', 's1', supInput],
      ['faux-wrk', 'w1', ['text']],
    ] as const) {
      const h = fauxProvider({ provider: name, models: [{ id: model, name: model, reasoning: false, input: [...input] }] });
      svc.models.runtime.registerNativeProvider(h.provider);
      await svc.models.runtime.setRuntimeApiKey(name, 'faux-key-123456');
      const answer = (ctx: { messages: unknown[] }) => {
        const body = JSON.stringify(ctx.messages);
        seen.push({ who: name, body });
        return fauxAssistantMessage(pick(name, body));
      };
      h.setResponses(Array.from({ length: 12 }, () => answer));
    }
    const s = await app.inject({ method: 'PUT', url: '/api/settings', payload: { supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } });
    expect(s.statusCode).toBe(200);
  };

  it('真的问模型：打工模型看了说现在做，就开新会话用完全访问做；做完收尾；再做一次接着用同一个会话', async () => {
    await useFauxModels((_who, body) => (body.includes('值班助手') ? '{"decision":"run","reason":"已经可以做了，早做早好"}' : '小结写好了，在 SUMMARY.md'));
    const dir = newProject();
    const created = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: { title: '小结', instructions: '把今天的提交整理成小结', repeat: 'once', at: formatLocal(Date.now() + 30 * 60_000), leadMinutes: 120, projectPath: dir },
    });
    expect(created.statusCode).toBe(200);
    const id = json(created).id as string;
    await svc.jobs.idle();
    const triage = seen.find((x) => x.body.includes('值班助手'));
    expect(triage?.who).toBe('faux-wrk');
    expect(triage?.body).toContain('把今天的提交整理成小结');
    const j = svc.jobs.get(id)!;
    expect(j.checks.at(-1)).toMatchObject({ decision: 'run', reason: '已经可以做了，早做早好' });
    expect(j.state).toBe('running');
    const taskId = j.taskId!;
    expect(svc.manager.get(taskId)?.task.permissionMode).toBe('full');
    await waitFor(() => svc.manager.get(taskId)?.task.status === 'idle', 15000, '定时任务的会话做完');
    svc.jobs.pollTasks();
    await waitFor(() => svc.jobs.get(id)?.lastRun?.status === 'done', 5000, '定时任务收尾');
    expect(svc.jobs.get(id)).toMatchObject({ state: 'waiting', dueAt: null, taskId });

    const again = await app.inject({ method: 'POST', url: `/api/jobs/${id}/run` });
    expect(again.statusCode).toBe(200);
    expect(json(again)).toMatchObject({ taskId, state: 'running' });
    await waitFor(() => svc.manager.get(taskId)?.task.status === 'idle', 15000, '第二次做完');
    expect(svc.manager.list().filter((t) => t.projectPath === path.resolve(dir))).toHaveLength(1);
    const events = await svc.store.readEvents(taskId, 0);
    expect(events.filter((e) => e.event.t === 'user').map((e) => (e.event as { text: string }).text.split('\n')[0])).toEqual(['【定时任务】小结', '【定时任务】小结']);
  }, 30000);

  it('真的问模型：开着主动帮忙时回来，班头拿到窗口标题和截图提建议；点了在那个项目里开新任务', async () => {
    const dir = newProject();
    const suggestion = { suggestions: [{ key: 'login-tests', title: '给登录页补测试', detail: '你在改登录页，码班可以把测试补上', action: { kind: 'new_task', projectPath: dir, prompt: '给登录页补测试' } }] };
    await useFauxModels((_who, body) => (body.includes('用户刚回到电脑前') ? JSON.stringify(suggestion) : '好的'), ['text', 'image']);
    const first = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: '看看登录页', projectPath: dir, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') } });
    expect(first.statusCode).toBe(201);
    await waitFor(() => svc.manager.get(json(first).id)?.task.status === 'idle', 15000, '第一个任务空闲');
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { proactive: { watch: true } } })).statusCode).toBe(200);

    const back = await app.inject({ method: 'POST', url: '/api/proactive/presence', payload: { kind: 'back', awaySec: 3600, windowTitle: 'login.tsx - VS Code', screenshot: 'QUJD' } });
    expect(json(back)).toEqual({ suggested: 1 });
    const asked = seen.find((x) => x.body.includes('用户刚回到电脑前'));
    expect(asked?.who).toBe('faux-sup');
    expect(asked?.body).toContain('login.tsx - VS Code');
    expect(asked?.body).toContain('"type":"image"');
    expect(asked?.body).toContain('QUJD');

    const list = json(await app.inject({ method: 'GET', url: '/api/suggestions' })) as Array<{ id: string; title: string }>;
    expect(list.map((s) => s.title)).toEqual(['给登录页补测试']);
    const accepted = await app.inject({ method: 'POST', url: `/api/suggestions/${list[0].id}`, payload: { act: 'accept' } });
    expect(accepted.statusCode).toBe(200);
    const taskId = json(accepted).taskId as string;
    expect(svc.manager.get(taskId)?.task).toMatchObject({ projectPath: path.resolve(dir), permissionMode: 'auto-edit' });
    expect(json(await app.inject({ method: 'GET', url: '/api/suggestions' }))).toEqual([]);
    await waitFor(() => svc.manager.get(taskId)?.task.status === 'idle', 15000, '建议开的任务空闲');
  }, 30000);
});

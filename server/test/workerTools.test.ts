import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';
import type { Env } from './engineEnv.js';

/**
 * 内置浏览器是 customTools 挂的自定义工具，pi 只把白名单里的工具交给模型。
 * 这里验证工人和单干班头的白名单里确实有 browser / inspect_page，而且真的能调起来：
 * 没有桌面版桥接时应该返回「没有可用的内置浏览器」，而不是「工具不存在」。
 */

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

// 合格工单：现场情报 + 施工方案 + 可执行验收。含糊的工单会被程序打回（validateWorkOrder）
const dispatchCall = () =>
  fauxToolCall('dispatch_worker', {
    title: '确认工人的浏览器工具',
    instructions: '不要改文件；依次调用 browser 和 inspect_page 打开 http://127.0.0.1:1/，把两次的返回原样写进汇报。',
    files: ['README.md'],
    acceptance: '汇报里写明 browser 和 inspect_page 各自的返回内容',
    plan: ['调用 browser 打开 http://127.0.0.1:1/', '调用 inspect_page 打开同一个地址', '把两个工具的返回写进汇报'],
    evidence: '本机只跑服务端，没有桌面版提供的浏览器桥接；用户要求确认工人能拿到浏览器工具。',
  });

/**
 * 从请求上下文里读出模型真正拿到的工具名单。
 * pi 把工具定义放在系统消息的 toolsAdded 里（toolsRemoved 表示被拿掉），模型看到的就是这一份。
 */
function advertisedTools(context: TranscriptContext): string[] {
  const names = new Set<string>();
  for (const message of context.messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
  }
  return [...names];
}

/** 取出某个工具的返回文本（工具结果在下一轮请求的上下文里） */
function resultsOf(context: TranscriptContext, toolName: string): string[] {
  const out: string[] = [];
  for (const message of context.messages) {
    if (message.role !== 'toolResult' || message.toolName !== toolName) continue;
    out.push(
      message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    );
  }
  return out;
}

const BROWSER_CALLS = [fauxToolCall('browser', { url: 'http://127.0.0.1:1/' }), fauxToolCall('inspect_page', { url: 'http://127.0.0.1:1/' })];

describe('工人 / 单干班头能用内置浏览器', () => {
  let env: Env;
  let dirs: string[] = [];
  let savedBridge: string | undefined;
  let savedToken: string | undefined;
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-tools-'));
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    // 本机可能正开着桌面版（环境变量指向真实桥接）：测试要的是「没有桥接」那条路径
    savedBridge = process.env.CODINGBOT_BROWSER_BRIDGE;
    savedToken = process.env.CODINGBOT_BROWSER_TOKEN;
    delete process.env.CODINGBOT_BROWSER_BRIDGE;
    delete process.env.CODINGBOT_BROWSER_TOKEN;
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    if (savedBridge === undefined) delete process.env.CODINGBOT_BROWSER_BRIDGE;
    else process.env.CODINGBOT_BROWSER_BRIDGE = savedBridge;
    if (savedToken === undefined) delete process.env.CODINGBOT_BROWSER_TOKEN;
    else process.env.CODINGBOT_BROWSER_TOKEN = savedToken;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  it('工人的工具清单含 browser / inspect_page，调用时是「没有浏览器」而不是「工具不存在」', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    const seen: string[] = [];
    let browserResults: string[] = [];
    let inspectResults: string[] = [];
    wrk.setResponses([
      (context) => {
        seen.push(...advertisedTools(context));
        return fauxAssistantMessage(BROWSER_CALLS, { stopReason: 'toolUse' });
      },
      (context) => {
        browserResults = resultsOf(context, 'browser');
        inspectResults = resultsOf(context, 'inspect_page');
        return fauxAssistantMessage('## 汇报\n- 状态：完成\n- 两个工具都调用了');
      },
    ]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall()], { stopReason: 'toolUse' }),
      fauxAssistantMessage('收到汇报，结束'),
    ]);

    const runner = await env.manager.create({
      prompt: '确认工人能用内置浏览器',
      projectPath: newProject(),
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
      permissionMode: 'full',
    });
    await runner.whenIdle();

    expect(seen).toEqual(expect.arrayContaining(['browser', 'inspect_page']));
    // 没有桥接时工具自己返回诚实报错，说明工具真的执行了
    expect(browserResults).toHaveLength(1);
    expect(browserResults[0]).toContain('没有可用的内置浏览器');
    expect(browserResults[0]).not.toContain('Tool browser not found');
    expect(inspectResults).toHaveLength(1);
    expect(inspectResults[0]).toContain('没有可用的内置浏览器');
    expect(inspectResults[0]).not.toContain('Tool inspect_page not found');
  }, 60_000);

  it('单干班头的工具清单也含 browser / inspect_page，并且能实际调用', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    const seen: string[] = [];
    let browserResults: string[] = [];
    let inspectResults: string[] = [];
    sup.setResponses([
      (context) => {
        seen.push(...advertisedTools(context));
        return fauxAssistantMessage(BROWSER_CALLS, { stopReason: 'toolUse' });
      },
      (context) => {
        browserResults = resultsOf(context, 'browser');
        inspectResults = resultsOf(context, 'inspect_page');
        return fauxAssistantMessage('两个工具都调用过了');
      },
    ]);

    const runner = await env.manager.create({
      prompt: '单干模式确认能用内置浏览器',
      projectPath: newProject(),
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
      permissionMode: 'full',
      mode: 'solo',
    });
    await runner.whenIdle();

    expect(seen).toEqual(expect.arrayContaining(['browser', 'inspect_page']));
    expect(browserResults).toHaveLength(1);
    expect(browserResults[0]).toContain('没有可用的内置浏览器');
    expect(browserResults[0]).not.toContain('Tool browser not found');
    expect(inspectResults).toHaveLength(1);
    expect(inspectResults[0]).toContain('没有可用的内置浏览器');
    expect(inspectResults[0]).not.toContain('Tool inspect_page not found');
    void wrk;
  }, 60_000);
});

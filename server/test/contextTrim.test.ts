import { describe, expect, it } from 'vitest';
import {
  ContextTrimmer,
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
  refetchNote,
  stripDispatchNoise,
} from '../src/engine/contextTrim.js';
import { CHANGES_HEAD, describeCommands } from '../src/engine/dispatchWorker.js';

/**
 * 班头上下文瘦身：超过窗口 30% 时，只清能重新取到的旧内容（旧的 read/grep/find/ls 结果、
 * 派工结果里程序附上的 diff 和命令明细），对话、思考、计划、汇报、审查结论一律不动。
 */

type M = Record<string, unknown>;
let ts = 1_000;
const user = (text: string): M => ({ role: 'user', content: text, timestamp: ts++ });
const call = (id: string, name: string, args: Record<string, unknown>, text = '', usage?: number): M => ({
  role: 'assistant',
  content: [...(text ? [{ type: 'text', text }] : []), { type: 'toolCall', id, name, arguments: args }],
  stopReason: 'toolUse',
  timestamp: ts++,
  ...(usage ? { usage: { input: usage, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: usage } } : {}),
});
const result = (id: string, toolName: string, text: string, isError = false): M => ({
  role: 'toolResult',
  toolCallId: id,
  toolName,
  content: [{ type: 'text', text }],
  isError,
  timestamp: ts++,
});
/** n 个 token 左右的代码文本（ASCII 4 个字符一个 token） */
const code = (tokens: number, tag = 'x') => `// ${tag}\n${'const a = 1;\n'.repeat(Math.ceil((tokens * 4) / 13))}`;

/** 一段对话：一条用户消息，后面 n 轮「读一个文件」 */
function readSession(n: number, tokensPerRead = 5000): M[] {
  const out: M[] = [user('把登录页改好看一点')];
  for (let i = 1; i <= n; i++) {
    out.push(call(`r${i}`, 'read', { path: `src/f${i}.ts`, offset: 1, limit: 400 }, `看第 ${i} 个文件`));
    out.push(result(`r${i}`, 'read', code(tokensPerRead, `f${i}`)));
  }
  return out;
}

const textOf = (m: M) => ((m.content as Array<{ type: string; text?: string }>) ?? []).map((b) => b.text ?? '').join('');
const isTrimmed = (m: M) => textOf(m).startsWith('（这条结果已从上下文清掉');

describe('token 估算', () => {
  it('汉字大约一个字一个 token，代码按 4 个字符一个 token，图片按固定值', () => {
    expect(estimateTextTokens('一二三四五')).toBe(5);
    expect(estimateTextTokens('abcdefgh')).toBe(2);
    expect(estimateTextTokens('')).toBe(0);
    const img = { role: 'toolResult', content: [{ type: 'image', data: 'A'.repeat(400_000), mimeType: 'image/png' }] };
    expect(estimateMessageTokens(img)).toBe(1500);
  });

  it('优先用上一条回复里接口报的真实用量，再加上之后新增的消息', () => {
    const msgs = [user('hi'), call('a', 'read', { path: 'a.ts' }, '', 50_000), result('a', 'read', code(1000))];
    const n = estimateContextTokens(msgs);
    expect(n).toBeGreaterThan(50_900);
    expect(n).toBeLessThan(51_200);
  });

  it('中转站只报输出、输入记 0 时不信这份用量，按整段估算（实测有中转站流式返回时这样报）', () => {
    const onlyOutput = {
      ...call('a', 'read', { path: 'a.ts' }),
      usage: { input: 0, output: 72, cacheRead: 0, cacheWrite: 0, totalTokens: 72 },
    };
    const msgs = [user('hi'), onlyOutput, result('a', 'read', code(20_000))];
    expect(estimateContextTokens(msgs)).toBeGreaterThan(20_000);
  });

  it('报的用量比整段估算还小（少报）时取整段估算', () => {
    const msgs = [user('hi'), call('a', 'read', { path: 'a.ts' }, '', 100), result('a', 'read', code(1000)), call('b', 'read', { path: 'b.ts' }, '', 200), result('b', 'read', code(9000))];
    expect(estimateContextTokens(msgs)).toBeGreaterThan(10_000);
  });

  it('压缩之后，压缩之前的回复报的用量不再算数', () => {
    const before = call('a', 'read', { path: 'a.ts' }, '', 500_000);
    const summary = { role: 'compactionSummary', summary: '之前做了 A、B', tokensBefore: 500_000, timestamp: ts++ };
    const n = estimateContextTokens([summary, before, result('a', 'read', 'ok')]);
    expect(n).toBeLessThan(100);
  });
});

describe('超过窗口 30% 才清，清的只有能重新取到的内容', () => {
  it('没超过时原样返回同一个数组', () => {
    const msgs = readSession(12);
    const r = new ContextTrimmer().apply(msgs, { contextWindow: 1_000_000 });
    expect(r.messages).toBe(msgs);
    expect(r.added).toBe(0);
  });

  it('不知道窗口大小时不清', () => {
    const msgs = readSession(12);
    expect(new ContextTrimmer().apply(msgs, { contextWindow: 0 }).messages).toBe(msgs);
  });

  it('超过时从最早的 read 结果开始清，换成写明文件和行号的说明；最近 8 轮、用户消息和班头回复都不动', () => {
    const msgs = readSession(12);
    const snapshot = JSON.stringify(msgs);
    const r = new ContextTrimmer().apply(msgs, { contextWindow: 100_000 });
    expect(r.before).toBeGreaterThan(30_000);
    expect(r.added).toBe(4);
    expect(r.after).toBeLessThan(r.before - 19_000);
    // 原数组不被改（会话记录不动）
    expect(JSON.stringify(msgs)).toBe(snapshot);

    const results = r.messages.filter((m) => m.role === 'toolResult');
    expect(results.slice(0, 4).every(isTrimmed)).toBe(true);
    expect(results.slice(4).some(isTrimmed)).toBe(false);
    expect(textOf(results[0])).toContain('src/f1.ts');
    expect(textOf(results[0])).toContain('第 1 行起共 400 行');
    expect(textOf(results[0])).toContain('重新 read');
    // 工具调用的配对信息保留，协议上还是同一条结果
    expect(results[0].toolCallId).toBe('r1');
    expect(results[0].toolName).toBe('read');
    // 用户消息、班头回复原样（同一个对象）
    r.messages.forEach((m, i) => {
      if (m.role !== 'toolResult') expect(m).toBe(msgs[i]);
    });
  });

  it('一次清到窗口的 20% 以下就停，不会把能清的全清掉', () => {
    const msgs = readSession(20);
    const r = new ContextTrimmer().apply(msgs, { contextWindow: 250_000 });
    const results = r.messages.filter((m) => m.role === 'toolResult');
    const trimmed = results.filter(isTrimmed).length;
    expect(r.before).toBeGreaterThan(75_000);
    expect(r.after).toBeLessThanOrEqual(50_000);
    expect(trimmed).toBeGreaterThan(0);
    expect(trimmed).toBeLessThan(12); // 能清的有 12 条（20 轮减去最近 8 轮）
    // 清的是最早的一段
    expect(results.slice(0, trimmed).every(isTrimmed)).toBe(true);
  });

  it('清过的以后每次都照样清，发出去的前缀保持不变（提示缓存不失效）', () => {
    const trimmer = new ContextTrimmer();
    const first = readSession(12);
    // 窗口 15 万：超过 4.5 万开始清；能清的 4 条清完是 4 万左右，回到线下
    const r1 = trimmer.apply(first, { contextWindow: 150_000 });
    expect(r1.added).toBe(4);
    expect(r1.after).toBeLessThan(45_000);

    // 又干了一轮，新增的内容很少，还在线下：不再新清，但清过的照样清
    const second = [...first, call('r13', 'read', { path: 'src/f13.ts' }, '', 40_000), result('r13', 'read', 'short'), user('继续')];
    const r2 = trimmer.apply(second, { contextWindow: 150_000 });
    expect(r2.added).toBe(0);
    expect(JSON.stringify(r2.messages.slice(0, r1.messages.length))).toBe(JSON.stringify(r1.messages));
    expect(trimmer.trimmedCount).toBe(4);
  });

  it('最近几轮本身就超线时，每新增一轮只多清一条刚移出保护区的，前面的前缀不变', () => {
    const trimmer = new ContextTrimmer();
    const first = readSession(12);
    const r1 = trimmer.apply(first, { contextWindow: 100_000 });
    expect(r1.added).toBe(4);
    const second = [...first, call('r13', 'read', { path: 'src/f13.ts' }), result('r13', 'read', 'short')];
    const r2 = trimmer.apply(second, { contextWindow: 100_000 });
    expect(r2.added).toBe(1);
    const results = r2.messages.filter((m) => m.role === 'toolResult');
    expect(results.slice(0, 5).every(isTrimmed)).toBe(true);
    // 第 5 条之前的部分和上一次发出去的完全一样
    const firstChanged = r2.messages.findIndex((m, i) => i < r1.messages.length && JSON.stringify(m) !== JSON.stringify(r1.messages[i]));
    expect(r2.messages[firstChanged]?.toolCallId).toBe('r5');
  });

  it('太短的结果、出错的结果和别的工具结果都不清', () => {
    const msgs: M[] = [user('验收一下')];
    msgs.push(call('g1', 'grep', { pattern: 'TODO' }), result('g1', 'grep', 'a.ts:1: TODO'));
    msgs.push(call('e1', 'read', { path: 'missing.ts' }), result('e1', 'read', code(3000), true));
    for (const name of ['inspect_page', 'review_delivery', 'run_check', 'browser', 'update_plan', 'bash']) {
      msgs.push(call(`${name}1`, name, {}), result(`${name}1`, name, code(3000, name)));
    }
    for (let i = 0; i < 8; i++) msgs.push(call(`t${i}`, 'ls', {}), result(`t${i}`, 'ls', 'a.ts'));
    const r = new ContextTrimmer().apply(msgs, { contextWindow: 10_000 });
    expect(r.before).toBeGreaterThan(3_000);
    expect(r.added).toBe(0);
    expect(r.messages).toBe(msgs);
  });

  it('grep / find / ls 的说明写清当时查的是什么', () => {
    expect(refetchNote('grep', { pattern: 'useState', path: 'web/src' })).toContain('grep 过「useState」（web/src）');
    expect(refetchNote('find', { pattern: '**/*.test.ts' })).toContain('find 过「**/*.test.ts」');
    expect(refetchNote('ls', { path: 'server' })).toContain('ls 过 server');
    expect(refetchNote('read', { path: 'a.ts' })).toContain('之前读过 a.ts。');
  });
});

describe('派工结果：去掉程序附上的 diff 和命令明细，汇报留下', () => {
  const report = '## 汇报\n- 状态：完成\n- 改动文件：src/login.tsx\n- 做过的验证：npm test 通过\n- 未解决的问题：无';
  const commands = describeCommands([
    { id: '1', command: 'npm test', done: true, exitCode: 0, isError: false, tail: '24 passed' },
    { id: '2', command: 'npm run build', done: true, exitCode: 1, isError: true, tail: 'error TS2304' },
    { id: '3', command: 'npm run build', done: true, exitCode: 0, isError: false, tail: 'built' },
  ]);
  const diff = `改动文件清单（git status）：\n M src/login.tsx\n\n改动量（git diff --stat）：\n src/login.tsx | 40 +++\n\n实际 diff：\ndiff --git a/src/login.tsx b/src/login.tsx\n${'+  <div className="card" />\n'.repeat(300)}`;
  const single = `${report}\n\n${CHANGES_HEAD}，以此为准，别只看汇报）\n${diff}\n\n${commands}\n\n【清单】第 2 步的工单：1 完成 / 0 未成功 / 0 进行中。`;

  it('单张派工：汇报和清单提醒原样，diff 换成一句说明，命令只留条数和失败数', () => {
    const out = stripDispatchNoise(single)!;
    expect(out.startsWith(report)).toBe(true);
    expect(out).toContain('【清单】第 2 步的工单');
    expect(out).not.toContain('diff --git');
    expect(out).toContain('diff 已从上下文清掉');
    expect(out).not.toContain('npm run build');
    expect(out).toContain('共 3 条，1 条失败或没跑完');
    expect(estimateTextTokens(out)).toBeLessThan(estimateTextTokens(single) / 5);
  });

  it('一条命令都没跑过这种要紧事实原样保留', () => {
    const none = describeCommands([]);
    const out = stripDispatchNoise(`${report}\n\n${CHANGES_HEAD}，以此为准，别只看汇报）\n${diff}\n\n${none}`)!;
    expect(out).toContain('工人这次没有执行任何命令');
  });

  it('并行派工：每张的汇报留下，末尾合并的 diff 清掉', () => {
    const batch = [
      '## 并行派工结果：登录页（2 张：2 完成 / 0 失败）',
      `### 工单 1：改表单（完成）\n${report}`,
      `### 工单 2：改样式（完成）\n${report.replace('login', 'style')}`,
      commands,
      `${CHANGES_HEAD}，工作区合并，以此为准）\n${diff}`,
    ].join('\n\n');
    const out = stripDispatchNoise(batch)!;
    expect(out).toContain('### 工单 1：改表单（完成）');
    expect(out).toContain('### 工单 2：改样式（完成）');
    expect(out.match(/## 汇报/g)).toHaveLength(2);
    expect(out).not.toContain('diff --git');
  });

  it('没有可清的段落时返回 null；工人汇报里自己写的「## 实际改动」不算程序段落', () => {
    expect(stripDispatchNoise(report)).toBeNull();
    expect(stripDispatchNoise(`${report}\n\n## 实际改动\n我改了登录页`)).toBeNull();
  });

  it('在会话里按工具结果清：dispatch_worker / wait_workers 的旧结果瘦身，最近的不动', () => {
    const msgs: M[] = [user('做登录页')];
    for (let i = 1; i <= 10; i++) {
      msgs.push(call(`d${i}`, i % 2 ? 'dispatch_worker' : 'wait_workers', { title: `工单 ${i}` }), result(`d${i}`, i % 2 ? 'dispatch_worker' : 'wait_workers', single));
    }
    const r = new ContextTrimmer().apply(msgs, { contextWindow: 50_000 });
    const results = r.messages.filter((m) => m.role === 'toolResult');
    expect(r.added).toBe(2);
    for (const m of results.slice(0, 2)) {
      expect(textOf(m)).toContain('## 汇报');
      expect(textOf(m)).not.toContain('diff --git');
    }
    expect(results.slice(2).every((m) => textOf(m).includes('diff --git'))).toBe(true);
  });
});

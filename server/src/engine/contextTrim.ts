// 班头上下文瘦身：发给模型的上下文超过窗口的 30% 时，把「随时能重新取到」的旧内容换成一句说明。
//
// 背景（本机真实任务记录）：班头单次请求的上下文 p90 有 56 万 token、最大 98 万，大头是早先 read/grep
// 读进来的文件内容，以及派工结果里程序附上的 git diff 和命令记录。这些内容能重新取到，
// 却每发一次请求都要再付一次钱，还会把真正要紧的对话和汇报挤到很远的地方。
//
// 规则：
//   - 只清能重新取到的：旧的 read / grep / find / ls 结果；旧派工结果里程序附上的「## 实际改动」「## 程序记录的命令」两段。
//   - 绝不动：用户消息、班头自己的文字和思考、计划、工人的「## 汇报」、审查结论，以及别的工具结果。
//   - 最近几轮原样保留；清过的每次都照样清（只往前推不回退），请求前缀稳定，提示缓存才不会每轮失效。
//   - 一次清到窗口的 20% 以下，留出余量，不会每发一次请求就动一次前缀；最近几轮本身就超线时，
//     每多一轮只清刚移出保护区的那一条，变动只在前缀末尾，前面的缓存照样命中。
//   - 只改这次发给模型的副本，会话文件不动；pi 原本的压缩照常工作，只是来得更晚。

import { CHANGES_HEAD, COMMANDS_HEAD } from './dispatchWorker.js';

/** 能原样重新取到、清掉也不丢信息的只读工具 */
const REFETCHABLE = new Set(['read', 'grep', 'find', 'ls']);
/** 结果里带程序附加段落（git diff、命令记录）的派工工具 */
const DISPATCH = new Set(['dispatch_worker', 'dispatch_batch', 'wait_workers']);

/** 程序在派工结果里附上的两段（dispatchWorker.ts 生成），只认程序自己写的标题，不会误伤工人汇报里的同名小标题 */
const DIFF_HEAD = CHANGES_HEAD;
const CMD_HEAD = COMMANDS_HEAD;
const DIFF_NOTE = '## 实际改动（当时程序从 git 取的 diff 已从上下文清掉，给上下文腾地方；现在的改动以文件为准，需要时用 read 查看）';

/** 一张图大约占这么多 token（各家不一样，取个中间值；base64 长度和 token 数无关） */
const IMAGE_TOKENS = 1500;
/** 清一条至少要省下这么多 token，不然换成说明也省不了什么，反而丢了原文 */
const MIN_GAIN = 200;

export const TRIM_DEFAULTS = { trigger: 0.3, target: 0.2, keepTurns: 8 } as const;

type Block = { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown; id?: string };
type Msg = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
  stopReason?: string;
  summary?: string;
  command?: string;
  output?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
};

/** 估算一段文字的 token：汉字等全角字符大约一个字一个 token，其余按 4 个字符一个 token */
export function estimateTextTokens(s: string | undefined | null): number {
  if (!s) return 0;
  let wide = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) wide++;
  }
  return Math.ceil(wide + (s.length - wide) / 4);
}

function contentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTextTokens(content);
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content as Block[]) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'image') n += IMAGE_TOKENS;
    else if (b.type === 'text') n += estimateTextTokens(b.text);
    else if (b.type === 'thinking') n += estimateTextTokens(b.thinking);
    else if (b.type === 'toolCall') n += estimateTextTokens(b.name) + estimateTextTokens(JSON.stringify(b.arguments ?? {}));
  }
  return n;
}

/** 估算一条消息的 token（只用于决定清不清、清多少，不要求精确） */
export function estimateMessageTokens(message: unknown): number {
  const m = message as Msg;
  if (!m || typeof m !== 'object') return 0;
  if (m.role === 'compactionSummary' || m.role === 'branchSummary') return estimateTextTokens(m.summary);
  if (m.role === 'bashExecution') return estimateTextTokens(m.command) + estimateTextTokens(m.output);
  return contentTokens(m.content);
}

/** 一次调用发出去的上下文（输入 + 缓存读写）和这次的输出；接口没报输入时 prompt 是 0 */
function usageParts(u: Msg['usage']): { prompt: number; output: number } {
  if (!u) return { prompt: 0, output: 0 };
  return { prompt: Number(u.input ?? 0) + Number(u.cacheRead ?? 0) + Number(u.cacheWrite ?? 0), output: Number(u.output ?? 0) };
}

/**
 * 这次请求的上下文有多大：整段按字数估算，和「上一条回复里接口报的真实用量 + 它之后新增消息的估算」取较大的。
 * - 接口报的用量含系统提示和工具定义，通常更准；
 * - 但有的中转站流式返回时只报输出、输入记 0（实测），只认报了输入的用量，取较大值也防它少报；
 * - 压缩之前的回复报的用量已经不算数（上下文被压缩过了）。
 */
export function estimateContextTokens(messages: readonly unknown[]): number {
  const list = messages as Msg[];
  let whole = 0;
  let since = 0;
  for (const m of list) {
    whole += estimateMessageTokens(m);
    if ((m?.role === 'compactionSummary' || m?.role === 'branchSummary') && typeof m.timestamp === 'number') since = Math.max(since, m.timestamp);
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.role !== 'assistant') continue;
    const used = usageParts(m.usage);
    if (used.prompt <= 0 || m.stopReason === 'error' || m.stopReason === 'aborted') continue;
    if (since && (m.timestamp ?? 0) < since) break;
    let n = used.prompt + used.output;
    for (let j = i + 1; j < list.length; j++) n += estimateMessageTokens(list[j]);
    return Math.max(n, whole);
  }
  return whole;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const short = (s: string, max = 120): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/** 被清掉的只读结果换成的说明：写清当时读的是什么，要用就重新取 */
export function refetchNote(tool: string, args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const head = '（这条结果已从上下文清掉，给上下文腾地方；内容能重新取到）';
  const where = str(a.path) ? `（${short(str(a.path))}）` : '';
  switch (tool) {
    case 'read': {
      const offset = typeof a.offset === 'number' ? a.offset : null;
      const limit = typeof a.limit === 'number' ? a.limit : null;
      const range = offset !== null || limit !== null ? ` 第 ${offset ?? 1} 行起${limit !== null ? `共 ${limit} 行` : ''}` : '';
      return `${head}之前读过 ${short(str(a.path)) || '一个文件'}${range}。文件可能已经被改过，需要时重新 read。`;
    }
    case 'grep':
      return `${head}之前 grep 过「${short(str(a.pattern))}」${where}。需要时重新 grep。`;
    case 'find':
      return `${head}之前 find 过「${short(str(a.pattern))}」${where}。需要时重新 find。`;
    default:
      return `${head}之前 ls 过 ${short(str(a.path)) || '工作目录'}。需要时重新 ls。`;
  }
}

/**
 * 派工结果瘦身：去掉程序附上的 git diff 和命令明细，工人汇报、清单提醒、待收取提示原样保留。
 * 没有可去的段落时返回 null。
 */
export function stripDispatchNoise(text: string): string | null {
  const lines = text.split('\n');
  const out: string[] = [];
  let changed = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith(DIFF_HEAD)) {
      // diff 段一直到下一个二级标题（单张派工后面跟着命令记录）或结尾；diff 行都带前缀字符，不会以「## 」开头
      let j = i + 1;
      while (j < lines.length && !lines[j].startsWith('## ')) j++;
      out.push(DIFF_NOTE);
      if (j < lines.length) out.push('');
      changed = true;
      i = j;
      continue;
    }
    if (line.startsWith(CMD_HEAD)) {
      // 命令记录一条一行、中间没有空行：到空行或下一个标题为止
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== '' && !lines[j].startsWith('## ')) j++;
      const body = lines.slice(i + 1, j);
      const items = body.filter((l) => l.startsWith('- `'));
      out.push(line);
      if (items.length >= 3) {
        const bad = items.filter((l) => /→ (失败|没有执行完)/.test(l)).length;
        const hidden = Number(body.join('\n').match(/前面还有 (\d+) 条/)?.[1] ?? 0);
        const badText = bad ? `${bad} 条失败或没跑完` : '没有失败';
        out.push(
          hidden > 0
            ? `（明细已从上下文清掉：共 ${items.length + hidden} 条，最后 ${items.length} 条里${badText}）`
            : `（明细已从上下文清掉：共 ${items.length} 条，${badText}）`,
        );
        changed = true;
      } else {
        // 只有一两条，或者是「一条命令都没跑过」：省不了什么，又是要紧的事实，原样保留
        out.push(...body);
      }
      i = j;
      continue;
    }
    out.push(line);
    i++;
  }
  return changed ? out.join('\n') : null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[])
    .filter((b) => b?.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

/** 一条工具结果瘦身后的样子；不该清或没东西可清时返回 null */
function trimmedResult(m: Msg, call: { name: string; args: unknown } | undefined): Msg | null {
  const tool = m.toolName || call?.name || '';
  if (REFETCHABLE.has(tool)) return { ...m, content: [{ type: 'text', text: refetchNote(tool, call?.args) }] };
  if (DISPATCH.has(tool)) {
    if (!Array.isArray(m.content) || (m.content as Block[]).some((b) => b?.type === 'image')) return null;
    const text = stripDispatchNoise(textOf(m.content));
    return text === null ? null : { ...m, content: [{ type: 'text', text }] };
  }
  return null;
}

export interface TrimSettings {
  /** 当前班头模型的上下文窗口（token）；不知道时传 0，不清 */
  contextWindow: number;
  /** 超过窗口的这个比例开始清 */
  trigger?: number;
  /** 一次清到窗口的这个比例以下 */
  target?: number;
  /** 最近这么多条班头回复（连同它们之后的工具结果）原样保留 */
  keepTurns?: number;
}

export interface TrimResult<T> {
  messages: T[];
  /** 这次新清掉的工具结果条数 */
  added: number;
  /** 这次新省下的 token（估算） */
  savedTokens: number;
  /** 这次清理前的上下文估算（已清过的照旧清掉之后） */
  before: number;
  /** 这次清理后的上下文估算 */
  after: number;
}

/**
 * 一个班头会话一个：记住清过哪些工具结果（按 toolCallId），之后每次请求都照样清，只往前推不回退。
 * 只在内存里：服务重启后第一次请求会按当时的大小重新决定。
 */
export class ContextTrimmer {
  private readonly done = new Set<string>();

  get trimmedCount(): number {
    return this.done.size;
  }

  apply<T>(messages: T[], settings: TrimSettings): TrimResult<T> {
    const list = messages as unknown as Msg[];
    const window = settings.contextWindow;
    const trigger = settings.trigger ?? TRIM_DEFAULTS.trigger;
    const target = Math.min(settings.target ?? TRIM_DEFAULTS.target, trigger);
    const keepTurns = Math.max(1, settings.keepTurns ?? TRIM_DEFAULTS.keepTurns);

    // toolCallId → 当时的工具名和参数（说明里要写清读的是哪个文件）
    const calls = new Map<string, { name: string; args: unknown }>();
    for (const m of list) {
      if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const b of m.content as Block[]) {
        if (b?.type === 'toolCall' && typeof b.id === 'string') calls.set(b.id, { name: String(b.name ?? ''), args: b.arguments });
      }
    }

    // 1) 清过的照旧清：发出去的前缀和上一次一样
    let out: Msg[] | null = null;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m?.role !== 'toolResult' || !m.toolCallId || !this.done.has(m.toolCallId)) continue;
      const r = trimmedResult(m, calls.get(m.toolCallId));
      if (!r) continue;
      out ??= list.slice();
      out[i] = r;
    }
    const current = out ?? list;
    const before = estimateContextTokens(current);
    const unchanged = (): TrimResult<T> => ({ messages: (out ?? list) as unknown as T[], added: 0, savedTokens: 0, before, after: before });
    if (!(window > 0) || before <= window * trigger) return unchanged();

    // 2) 超了：从最早的开始清，最近 keepTurns 条班头回复之后的不动
    let tail = list.length;
    let seen = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role !== 'assistant') continue;
      seen++;
      tail = i;
      if (seen >= keepTurns) break;
    }
    if (seen < keepTurns) return unchanged();

    const goal = window * target;
    let est = before;
    let added = 0;
    let saved = 0;
    for (let i = 0; i < tail && est > goal; i++) {
      const m = current[i];
      if (m?.role !== 'toolResult' || !m.toolCallId || m.isError || this.done.has(m.toolCallId)) continue;
      const r = trimmedResult(m, calls.get(m.toolCallId));
      if (!r) continue;
      const gain = estimateMessageTokens(m) - estimateMessageTokens(r);
      if (gain < MIN_GAIN) continue;
      out ??= list.slice();
      out[i] = r;
      this.done.add(m.toolCallId);
      est -= gain;
      saved += gain;
      added++;
    }
    return { messages: (out ?? list) as unknown as T[], added, savedTokens: saved, before, after: est };
  }
}

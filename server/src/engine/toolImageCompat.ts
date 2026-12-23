// 工具结果里的图片兼容层。
//
// 背景（本机真实任务记录）：几个中转站转发的模型在设置里勾了「支持看图」，但网关不接受工具结果里的图片，
// 报 `400 Images in tool results are not supported by this gateway`，整张工单直接失败。
// 触发它的是 read 读到图片文件、browser 截图——这两种工具结果都会带图片。
//
// 做法和 thinkingCompat 一样「现场学习」，不按型号猜：
//   1. 上游一旦这样拒绝，记下这个模型（落盘到数据目录，重启后仍生效）；
//   2. 之后发给这个模型的请求，把工具结果里的图片换成一句文字说明；
//   3. 这条错误按「有限重试」处理，学会之后同一个会话里接着做，不用整张工单重来。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';

/** 网关因为「工具结果里有图片」拒绝了吗？只认协议关键字 */
export function isToolImageUnsupportedError(message: string | undefined | null): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  if (!m.includes('image')) return false;
  return /images?\s+(in|within|inside)\s+tool[\s_-]*results?\s+(are|is)\s+not\s+supported/.test(m) || /tool[\s_-]*results?\s+.*\bimages?\b.*not\s+(supported|allowed)/.test(m);
}

export const TOOL_IMAGE_PLACEHOLDER = '[截图已省略：这个模型的接口不接受工具结果里的图片，请以上面的文字内容为准]';

/** 「这个模型不接受工具结果里的图片」的长期记忆 */
export class ToolImageStore {
  private keys: Set<string> | null = null;
  private loadedFrom: string | null = null;

  constructor(private readonly file: () => string = () => path.join(dataDir(), 'tool-images-unsupported.json')) {}

  private load(): Set<string> {
    const file = this.file();
    if (this.keys && this.loadedFrom === file) return this.keys;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      this.keys = new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      this.keys = new Set();
    }
    this.loadedFrom = file;
    return this.keys;
  }

  has(key: string): boolean {
    return this.load().has(key);
  }

  add(key: string): void {
    const set = this.load();
    if (set.has(key)) return;
    set.add(key);
    try {
      const f = this.file();
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify([...set], null, 2), 'utf8');
    } catch {
      // 落盘失败不影响本次会话：内存里已经记住了
    }
  }
}

let store: ToolImageStore | null = null;

export function toolImages(): ToolImageStore {
  store ??= new ToolImageStore();
  return store;
}

type Block = { type?: string; text?: string };
type Msg = { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };

/** 会话里有没有「被网关以工具结果带图拒绝」的失败回复 */
export function sawToolImageRejection(messages: readonly unknown[]): boolean {
  for (const m of messages as Msg[]) {
    if (m?.role === 'assistant' && m.stopReason === 'error' && isToolImageUnsupportedError(m.errorMessage)) return true;
  }
  return false;
}

/** 把工具结果里的图片换成一句文字；没有图片时原样返回同一个数组 */
export function stripToolResultImages<T>(messages: T[]): T[] {
  let changed = false;
  const out = messages.map((raw) => {
    const m = raw as Msg;
    if (m?.role !== 'toolResult' || !Array.isArray(m.content)) return raw;
    const blocks = m.content as Block[];
    if (!blocks.some((b) => b?.type === 'image')) return raw;
    changed = true;
    const kept = blocks.filter((b) => b?.type !== 'image');
    return { ...m, content: [...kept, { type: 'text', text: TOOL_IMAGE_PLACEHOLDER }] } as T;
  });
  return changed ? out : messages;
}

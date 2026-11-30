// Claude 新模型的 thinking 兼容层。
//
// 背景（用户实测报错）：
//   400 {"error":{"message":"claude-opus-5-5 requires adaptive thinking: omit thinking or
//        use thinking.type=adaptive and output_config.effort","type":"invalid_request_error"}}
// 原因：pi 在「思考关闭」时发 thinking:{type:"disabled"}，在「思考打开」时发
// thinking:{type:"enabled",budget_tokens:N}；新 Claude 只认 adaptive / between_tools。
//
// 用户的明确要求（两次强调）：
//   1. **不能让模型不思考**，要思考，但格式必须是上游认的；
//   2. **别按型号名写死**——型号是别人家的名字，随时会冒出 `claude-opus-5-5`
//      这种我们没见过的写法，写死正则必然漏。
//
// 所以这里彻底不猜型号名，改成两条路：
//   A. 显式声明：模型配置里写了 compat.forceAdaptiveThinking 就按自适应发（pi 原生支持）。
//   B. 现场学习：上游一旦因为思考格式拒绝（isAdaptiveThinkingError），就把这个模型记下来
//      （AdaptiveThinkingStore，落盘到数据目录），下一次请求自动换成自适应格式。
//      → 任何新型号第一次撞上会被学会，之后一直生效，不需要我们提前认识它。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';

/**
 * 上游因为「思考格式不对」拒绝了吗？
 * 只认错误文本里的协议关键字，不看模型名——这样任何新模型都能被识别。
 */
export function isAdaptiveThinkingError(message: string | undefined | null): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  if (!m.includes('thinking')) return false;
  return (
    m.includes('requires adaptive thinking') ||
    m.includes('adaptive thinking') ||
    m.includes('between_tools') ||
    m.includes('between-tools') ||
    m.includes('thinking.type')
  );
}

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'max';

/**
 * 思考档位 → Anthropic effort。
 * off 也给最低档 low：模型必须思考，那就在必须思考的前提下尽量省。
 */
export function effortForLevel(level: string | undefined): AnthropicEffort {
  switch (level) {
    case 'off':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
      return 'high';
    case 'max':
      return 'max';
    default:
      return 'medium';
  }
}

/** 模型的身份标识：provider + 型号，跨会话稳定 */
export function modelKeyOf(ref: { provider: string; modelId: string }): string {
  return `${ref.provider}:${ref.modelId}`;
}

/**
 * 「这个模型只认自适应思考」的长期记忆。
 * 落在数据目录里，重启后仍然生效；用户换新模型时不需要我们重新认识型号。
 */
export class AdaptiveThinkingStore {
  private keys: Set<string> | null = null;
  /** 上次是从哪个文件读的：数据目录变了（测试换目录、用户换 profile）就重新读，不吃旧缓存 */
  private loadedFrom: string | null = null;

  constructor(private readonly file: () => string = () => path.join(dataDir(), 'thinking-adaptive.json')) {}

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
      // 落盘失败不影响本次会话：内存里已经记住了，这一轮照样能用
    }
  }

  keys_(): string[] {
    return [...this.load()];
  }

  /** 只给测试用：清掉内存缓存，重新读盘 */
  reload(): void {
    this.keys = null;
    this.loadedFrom = null;
  }
}

let store: AdaptiveThinkingStore | null = null;

/** 全局单例（按数据目录落盘） */
export function adaptiveThinking(): AdaptiveThinkingStore {
  store ??= new AdaptiveThinkingStore();
  return store;
}

/**
 * 把一次请求的 payload 里不合法的 thinking 形态换成上游认的 adaptive 形态。
 *
 * force=false 时原样返回：**只有明确知道这个模型认自适应**（声明了 compat，或上次被
 * 上游拒绝过）才动别人的请求体，不熟就不乱改。
 */
export function normalizeThinkingPayload(
  payload: unknown,
  _modelId: string,
  level?: string,
  force = false,
): unknown {
  if (!force) return payload;
  if (!payload || typeof payload !== 'object') return payload;
  const p = payload as Record<string, unknown>;
  const thinking = p.thinking as Record<string, unknown> | undefined;
  // 本次调用本来就没带 thinking：不硬加，免得改坏别的协议
  if (!thinking || typeof thinking !== 'object') return payload;

  const type = thinking.type;
  const needRewrite = type === 'enabled' || type === 'disabled' || (type !== 'adaptive' && type !== 'between_tools');
  if (type === 'between_tools') return payload;
  if (needRewrite) {
    p.thinking = { type: 'adaptive', display: 'summarized' };
  }
  const prev = (p.output_config as Record<string, unknown> | undefined) ?? {};
  p.output_config = { ...prev, effort: effortForLevel(level) };
  return p;
}

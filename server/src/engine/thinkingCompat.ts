// Claude 新模型的 thinking 兼容层。
//
// 背景（用户实测报错）：
//   400 {"error":{"message":"claude-sonnet-5-5 requires adaptive thinking or thinking.type=between_tools;
//        omit thinking or use one of those modes","type":"invalid_request_error"}}
// 原因：pi 在「思考关闭」时发 thinking:{type:"disabled"}，在「思考打开」时发
// thinking:{type:"enabled",budget_tokens:N}；新 Claude（sonnet-5 起、opus-4.7 起、fable）
// 只认 adaptive / between_tools。
//
// 用户的明确要求：**不能让模型不思考**，要思考，但格式必须是 Claude 认的。
// 所以这里不改「是否思考」，只把格式换成 pi 自己在 forceAdaptiveThinking 时用的那套
// （见 pi-ai/dist/api/anthropic-messages.js:1094-1099）：
//   thinking: { type: "adaptive", display: "summarized" }
//   output_config: { effort: <按档位> }
// 这样思考内容还能当摘要显示出来（display: summarized）。
//
// 档位 → effort 的对应沿用 pi 的 mapThinkingLevelToEffort 口径，但把 off 明确降到最低（low）：
//   走 pi 的默认分支会把 off 变成 high，等于用户选了「关闭」却思考最重，不合理。

/**
 * 只认 adaptive 思考格式的 Claude 型号：sonnet 5 起、opus 4.7 起、fable、显式 between_tools。
 *
 * 注意：这里必须按**版本号**判断，不能写死型号名。原来写死成
 * `sonnet[-._]?[5-9] | opus[-._]?4[.-][7-9]`，结果 `claude-opus-5-5` 这种新版本号
 * 没被认出来，老的 thinking:{type:enabled,budget_tokens} 照发，上游直接
 * 400 requires adaptive thinking，程序只好切去别的模型顶上。
 */
export function needsAdaptiveThinking(modelId: string): boolean {
  const id = String(modelId ?? '').toLowerCase();
  if (id.includes('between_tools') || id.includes('between-tools')) return true;
  if (id.includes('fable')) return true;
  if (!id.includes('claude')) return false;

  // 取型号里的版本数字：claude-opus-5-5 → [5,5]；claude-sonnet-4-5 → [4,5]；claude-3-7-sonnet → [3,7]
  const nums = (id.match(/\d+/g) ?? []).map(Number).filter((n) => Number.isFinite(n));
  if (nums.length === 0) return false;
  const [major, minor = 0] = nums;

  if (id.includes('opus')) return major > 4 || (major === 4 && minor >= 7);
  if (id.includes('sonnet')) return major >= 5;
  // haiku：历史上一直吃 enabled，没实测过新格式，保持原样，不顺手改坏
  if (id.includes('haiku')) return false;
  // 家族名没认出来但版本已经是 5 代以上（例如只叫 claude-5）：按新格式发更安全，
  // 否则又会出现「新模型照发老参数 → 400 → 换模型顶上」。
  return major >= 5;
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
      // xhigh 只有 Opus 4.7/4.8、Sonnet 5、Fable 支持，为兼容性统一降到 high
      return 'high';
    case 'max':
      return 'max';
    default:
      return 'medium';
  }
}

interface ThinkingShape {
  type?: unknown;
}

/**
 * 把一次请求的 payload 里不合法的 thinking 形态换成 Claude 认的 adaptive 形态。
 * 原地修改并返回同一个对象（调用方按返回值使用也安全）。
 *
 * 只处理「需要 adaptive 的型号」；其它模型（老 Claude、DeepSeek、GPT 等）一律不动，
 * 避免顺手改坏别人。
 */
export function normalizeThinkingPayload(payload: unknown, modelId: string, level?: string): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  if (!needsAdaptiveThinking(modelId)) return payload;

  const p = payload as Record<string, unknown>;
  const thinking = p.thinking as ThinkingShape | undefined;
  const hasThinking = !!thinking && typeof thinking === 'object';
  const type = hasThinking && typeof thinking.type === 'string' ? thinking.type : '';

  // 没带 thinking 说明这次调用本来就不打算思考（例如模型没开 reasoning），不要硬加。
  if (!hasThinking) return payload;
  // 已经是 adaptive：只补一下 effort。
  if (type !== 'adaptive' && type !== 'enabled' && type !== 'disabled') return payload;

  p.thinking = { type: 'adaptive', display: 'summarized' };
  const prev = (p.output_config as Record<string, unknown> | undefined) ?? {};
  p.output_config = { ...prev, effort: effortForLevel(level) };
  return p;
}

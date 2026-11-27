// Claude 新模型的 thinking 兼容层。
//
// 背景（用户实测报错）：
//   400 {"error":{"message":"claude-sonnet-5-5 requires adaptive thinking or thinking.type=between_tools;
//        omit thinking or use one of those modes","type":"invalid_request_error"}}
// 原因是 pi 在「思考关闭」时发的是 thinking:{type:"disabled"}，新 Claude 不认这个值；
// 打开思考时又会发 thinking:{type:"enabled", budget_tokens:N}，新模型也只认 adaptive + output_config.effort。
// 上游给的合法出路只有两条：省略 thinking，或用 adaptive / between_tools。
//
// 所以这里做两件事：
//   关闭思考 → 直接删掉 thinking 字段（等于不回思考，语义不变，且永远合法）
//   打开思考 + 新 Claude → 改写成 {type:"adaptive"} + output_config.effort

/** 只认 adaptive 思考格式的 Claude 型号（sonnet-5 起、opus-4.7 起、fable） */
export function needsAdaptiveThinking(modelId: string): boolean {
  return /claude[-._]?(sonnet[-._]?[5-9]|opus[-._]?4[.-][7-9]|fable|.*between[-_]tools)/i.test(modelId);
}

/** budget_tokens → effort 的近似映射（新模型只吃 effort 档位） */
export function effortForBudget(budget: number | undefined): 'low' | 'medium' | 'high' {
  const b = typeof budget === 'number' && budget > 0 ? budget : 0;
  if (b === 0) return 'medium';
  if (b <= 4000) return 'low';
  if (b <= 16000) return 'medium';
  return 'high';
}

interface ThinkingShape {
  type?: unknown;
  budget_tokens?: unknown;
}

/**
 * 把一次请求的 payload 里不合法的 thinking 形态改写成上游认的样子。
 * 原地修改并返回同一个对象（调用方按返回值使用也安全）。
 */
export function normalizeThinkingPayload(payload: unknown, modelId: string): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const p = payload as Record<string, unknown>;
  const thinking = p.thinking as ThinkingShape | undefined;
  if (!thinking || typeof thinking !== 'object') return payload;

  const type = typeof thinking.type === 'string' ? thinking.type : '';
  if (type === 'disabled') {
    // 关掉思考：不发这个字段，而不是发 disabled
    delete p.thinking;
    return p;
  }

  if (type === 'enabled' && needsAdaptiveThinking(modelId)) {
    const budget = typeof thinking.budget_tokens === 'number' ? thinking.budget_tokens : undefined;
    p.thinking = { type: 'adaptive' };
    const prev = (p.output_config as Record<string, unknown> | undefined) ?? {};
    p.output_config = { ...prev, effort: effortForBudget(budget) };
  }
  return p;
}

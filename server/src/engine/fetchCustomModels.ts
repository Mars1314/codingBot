// 拉取自定义 OpenAI / Anthropic 兼容站点的模型列表（/models），
// 并按返回字段和模型命名规律补全默认思考/看图/上下文/单价。
import type { CustomApiType } from '../types.js';
import { tr } from '../i18n.js';

export interface FetchedModel {
  id: string;
  name: string;
  reasoning: boolean;
  image: boolean;
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export class FetchModelsError extends Error {
  constructor(
    message: string,
    readonly status: number = 502,
  ) {
    super(message);
    this.name = 'FetchModelsError';
  }
}

const REASONING_RE = /(?:^|[\s/_\-.])(?:r1|o1|o3|o4|qwq)(?:$|[\s/_\-.])|reasoner|thinking|claude-3[-.]7|claude-4|sonnet-4|opus-4|gemini-2\.5|gemini-3|glm-4\.5/i;
const IMAGE_RE = /gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|sonnet|opus|gemini|qwen[\w.-]*vl|vision|glm-4v/i;

function numInRange(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null;
}

function perMillionUsd(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  // OpenRouter 等接口的 pricing.prompt/completion 是「美元 / token」
  return Number((n * 1_000_000).toFixed(4));
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseModelItem(raw: unknown): FetchedModel | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!id || id.length > 200) return null;
  const name = (typeof obj.display_name === 'string' && obj.display_name.trim())
    ? obj.display_name.trim()
    : (typeof obj.name === 'string' && obj.name.trim())
      ? obj.name.trim()
      : id;

  const arch = asRecord(obj.architecture);
  const modalities = Array.isArray(arch?.input_modalities)
    ? arch!.input_modalities.map(String)
    : Array.isArray(obj.input_modalities)
      ? obj.input_modalities.map(String)
      : [];
  const modalityStr = typeof arch?.modality === 'string' ? arch.modality : '';

  const reasoning = obj.reasoning === true
    || obj.supports_reasoning === true
    || (Array.isArray(obj.supported_parameters) && obj.supported_parameters.includes('reasoning'))
    || REASONING_RE.test(id);

  const image = obj.vision === true
    || obj.supports_vision === true
    || modalities.some((m) => m.toLowerCase() === 'image')
    || /image/i.test(modalityStr.split('->')[0] ?? '')
    || IMAGE_RE.test(id);

  const topProvider = asRecord(obj.top_provider);
  const contextWindow =
    numInRange(obj.context_length, 1024, 4_000_000)
    ?? numInRange(obj.context_window, 1024, 4_000_000)
    ?? numInRange(obj.max_context_length, 1024, 4_000_000)
    ?? numInRange(obj.max_input_tokens, 1024, 4_000_000)
    ?? numInRange(topProvider?.context_length, 1024, 4_000_000)
    ?? 128000;

  const maxTokens =
    numInRange(obj.max_output_tokens, 256, 1_000_000)
    ?? numInRange(obj.max_completion_tokens, 256, 1_000_000)
    ?? numInRange(obj.max_tokens, 256, 1_000_000)
    ?? numInRange(topProvider?.max_completion_tokens, 256, 1_000_000)
    ?? (reasoning ? 32768 : 8192);

  const pricing = asRecord(obj.pricing);
  const cost = {
    input: pricing ? perMillionUsd(pricing.prompt) : 0,
    output: pricing ? perMillionUsd(pricing.completion) : 0,
    cacheRead: pricing ? perMillionUsd(pricing.input_cache_read) : 0,
    cacheWrite: pricing ? perMillionUsd(pricing.input_cache_write) : 0,
  };

  return { id, name: name.slice(0, 120), reasoning, image, contextWindow, maxTokens, cost };
}

function extractArray(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const obj = asRecord(body);
  if (!obj) return [];
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return [];
}

function normalizeBase(baseUrl: string): string {
  const raw = baseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new FetchModelsError(tr('baseUrl 不是合法网址'), 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FetchModelsError(tr('baseUrl 必须以 http 或 https 开头'), 400);
  }
  return raw;
}

function extractErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  try {
    const obj = asRecord(JSON.parse(trimmed));
    const err = asRecord(obj?.error);
    if (typeof err?.message === 'string' && err.message.trim()) return err.message.trim().slice(0, 200);
    if (typeof obj?.message === 'string' && obj.message.trim()) return obj.message.trim().slice(0, 200);
  } catch {
    /* 纯文本 */
  }
  return trimmed.slice(0, 200);
}

export async function fetchRemoteModels(opts: {
  baseUrl: string;
  api: CustomApiType;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<FetchedModel[]> {
  const base = normalizeBase(opts.baseUrl);
  const apiKey = (opts.apiKey ?? '').trim();
  const f = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;

  const call = async (url: string, headers: Record<string, string>) => {
    try {
      return await f(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new FetchModelsError(tr('连不上站点接口：{msg}', { msg: e instanceof Error ? e.message : String(e) }), 502);
    }
  };

  let res: Response;
  if (opts.api === 'anthropic-messages') {
    const target = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
    const authHeaders: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    };
    res = await call(target, authHeaders);
    // 国内部分 Anthropic 兼容中转站要求 Bearer Token
    if ((res.status === 401 || res.status === 403) && apiKey) {
      res = await call(target, { 'anthropic-version': '2023-06-01', Authorization: `Bearer ${apiKey}` });
    }
  } else {
    const authHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    res = await call(`${base}/models`, authHeaders);
    if (res.status === 404 && !/\/v1$/i.test(base)) {
      res = await call(`${base}/v1/models`, authHeaders);
    }
  }

  if (!res.ok) {
    const detail = extractErrorDetail(await res.text().catch(() => ''));
    const suffix = detail ? `: ${detail}` : '';
    throw new FetchModelsError(tr('拉取模型列表失败（HTTP {status}）{suffix}', { status: res.status, suffix }), 502);
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new FetchModelsError(tr('站点返回的不是合法 JSON'), 502);
  }

  const items = extractArray(body);
  const byId = new Map<string, FetchedModel>();
  for (const raw of items) {
    const parsed = parseModelItem(raw);
    if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
  }
  const models = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (models.length === 0) {
    throw new FetchModelsError(tr('站点返回了空模型列表，请检查地址或密钥'), 502);
  }
  return models;
}

import { CUSTOM_API_TYPES, PERMISSION_MODES, PROXY_MODES, TASK_MODES, THINKING_LEVELS } from '../types.js';
import type { CustomModel, CustomProvider, ModelRef, PermissionMode, ProxyMode, ProxySettings, Settings, TaskMode, ThinkingLevel } from '../types.js';
import { paths } from '../paths.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

export const DEFAULT_WORKER_LIMITS = { maxParallelWorkers: 6, maxTotalWorkers: 12 };

export const DEFAULT_SETTINGS: Settings = {
  supervisor: null,
  worker: null,
  maxConcurrentTasks: 3,
  ...DEFAULT_WORKER_LIMITS,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
  // 默认带队：班头出方案、写工单、派工，按 diff 验收。小活可在新建任务时切成单干。
  mode: 'crew',
  failover: true,
  proxy: { mode: 'system', url: null },
};

/** 代理地址：只认 http / https（底层 undici 只支持这两种），可以带用户名密码 */
export function validateProxy(v: unknown): ProxySettings {
  if (v === undefined || v === null) return { mode: 'system', url: null };
  if (!isObject(v)) throw new SettingsError('网络代理设置格式不对');
  const mode = v.mode ?? 'system';
  if (typeof mode !== 'string' || !(PROXY_MODES as readonly string[]).includes(mode)) {
    throw new SettingsError(`代理模式必须是 ${PROXY_MODES.join('、')} 之一（system=跟随系统，none=直连，custom=自定义）`);
  }
  if (mode !== 'custom') return { mode: mode as ProxyMode, url: null };
  const raw = typeof v.url === 'string' ? v.url.trim() : '';
  if (!raw) throw new SettingsError('选了自定义代理，就要填代理地址，例如 http://127.0.0.1:7890');
  if (raw.length > 500) throw new SettingsError('代理地址太长');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SettingsError('代理地址格式不对，例如 http://127.0.0.1:7890');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new SettingsError('代理地址只支持 http:// 或 https://（不支持 socks）');
  }
  if (!u.hostname) throw new SettingsError('代理地址缺少主机名');
  return { mode: 'custom', url: raw };
}

export function validatePermissionMode(v: unknown): PermissionMode {
  if (typeof v !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(v)) {
    throw new SettingsError(`权限模式必须是 ${PERMISSION_MODES.join('、')} 之一`);
  }
  return v as PermissionMode;
}

export function validateTaskMode(v: unknown): TaskMode {
  if (typeof v !== 'string' || !(TASK_MODES as readonly string[]).includes(v)) {
    throw new SettingsError(`干活模式必须是 ${TASK_MODES.join('、')} 之一（crew=带队，solo=单干）`);
  }
  return v as TaskMode;
}

export interface ValidateOptions {
  /** 内置 provider 的 id，自定义 provider 不能与之重名 */
  reservedProviderIds?: ReadonlySet<string>;
  /** 当前生效的设置。保存时省略的字段沿用这里，不会被当成清空。 */
  current?: Settings;
}

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function intInRange(v: unknown, min: number, max: number, label: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new SettingsError(`${label} 必须是 ${min} 到 ${max} 的整数`);
  }
  return v;
}

function nonNegative(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new SettingsError(`${label} 必须是不小于 0 的数字`);
  return v;
}

function str(v: unknown, label: string, max = 200): string {
  if (typeof v !== 'string' || v.trim() === '') throw new SettingsError(`${label} 不能为空`);
  if (v.length > max) throw new SettingsError(`${label} 太长（最多 ${max} 个字符）`);
  return v.trim();
}

function validateModelRef(v: unknown, label: string): ModelRef | null {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) throw new SettingsError(`${label} 格式不对`);
  const level = v.thinkingLevel === undefined ? 'off' : v.thinkingLevel;
  if (typeof level !== 'string' || !(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new SettingsError(`${label} 的思考强度不合法`);
  }
  return {
    provider: str(v.provider, `${label} 的 provider`),
    modelId: str(v.modelId, `${label} 的模型`),
    thinkingLevel: level as ThinkingLevel,
  };
}

export function validateModelRefStrict(v: unknown, label: string): ModelRef {
  const r = validateModelRef(v, label);
  if (!r) throw new SettingsError(`${label} 不能为空`);
  return r;
}

/** 模型能接收的输入类型。允许自定义模型只写 image 以外的组合，但必须含 text。 */
function validateModelInput(v: unknown, label: string): ('text' | 'image')[] | undefined {
  // 缺省、undefined、null 都按只能输入文字
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new SettingsError(`${label} 的 input 必须是数组`);
  for (const item of v) {
    if (item !== 'text' && item !== 'image') {
      throw new SettingsError(`${label} 的 input 只能包含 text 和 image`);
    }
  }
  const uniq = [...new Set(v as ('text' | 'image')[])];
  if (!uniq.includes('text')) throw new SettingsError(`${label} 的 input 只能包含 text 和 image，并且必须包含 text`);
  return uniq;
}

function validateCustomModel(v: unknown, label: string): CustomModel {
  if (!isObject(v)) throw new SettingsError(`${label} 格式不对`);
  const id = str(v.id, `${label} 的 id`);
  const cost = isObject(v.cost) ? v.cost : null;
  if (!cost) throw new SettingsError(`${label} 缺少单价 cost`);
  const model: CustomModel = {
    id,
    name: v.name === undefined ? id : str(v.name, `${label} 的名称`),
    reasoning: v.reasoning === true,
    contextWindow: intInRange(v.contextWindow, 1, 100_000_000, `${label} 的 contextWindow`),
    maxTokens: intInRange(v.maxTokens, 1, 10_000_000, `${label} 的 maxTokens`),
    cost: {
      input: nonNegative(cost.input, `${label} 的输入单价`),
      output: nonNegative(cost.output, `${label} 的输出单价`),
      cacheRead: nonNegative(cost.cacheRead ?? 0, `${label} 的缓存读单价`),
      cacheWrite: nonNegative(cost.cacheWrite ?? 0, `${label} 的缓存写单价`),
    },
  };
  if (v.compat !== undefined && v.compat !== null) {
    if (!isObject(v.compat)) throw new SettingsError(`${label} 的 compat 必须是对象`);
    model.compat = v.compat;
  }
  const input = validateModelInput(v.input, label);
  // 只存非默认值，旧的设置文件读进来再存出去时不会多出一个恒等字段
  if (input && !(input.length === 1 && input[0] === 'text')) model.input = input;
  return model;
}

export function validateCustomProvider(v: unknown, reserved?: ReadonlySet<string>): CustomProvider {
  if (!isObject(v)) throw new SettingsError('自定义 provider 格式不对');
  const id = typeof v.id === 'string' ? v.id : '';
  if (!PROVIDER_ID_RE.test(id)) {
    throw new SettingsError('自定义 provider 的 id 只能包含小写字母、数字和连字符，且以字母或数字开头（最长 40 位）');
  }
  if (reserved?.has(id)) throw new SettingsError(`自定义 provider 的 id「${id}」与内置 provider 重名`);
  const label = `provider「${id}」`;
  const baseUrl = str(v.baseUrl, `${label} 的 baseUrl`, 500);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SettingsError(`${label} 的 baseUrl 不是合法网址`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SettingsError(`${label} 的 baseUrl 必须以 http 或 https 开头`);
  if (typeof v.api !== 'string' || !(CUSTOM_API_TYPES as readonly string[]).includes(v.api)) {
    throw new SettingsError(`${label} 的协议必须是 ${CUSTOM_API_TYPES.join('、')} 之一`);
  }
  if (!Array.isArray(v.models) || v.models.length === 0) throw new SettingsError(`${label} 至少要有一个模型`);
  const seen = new Set<string>();
  const models = v.models.map((m, i) => {
    const model = validateCustomModel(m, `${label} 的第 ${i + 1} 个模型`);
    if (seen.has(model.id)) throw new SettingsError(`${label} 里模型 id「${model.id}」重复`);
    seen.add(model.id);
    return model;
  });
  return { id, name: v.name === undefined ? id : str(v.name, `${label} 的名称`, 80), baseUrl, api: v.api as CustomProvider['api'], models };
}

/** 校验并补全默认值。未知字段会被丢弃。 */
export function validateSettings(input: unknown, opts: ValidateOptions = {}): Settings {
  if (!isObject(input)) throw new SettingsError('设置格式不对');
  // 省略的字段沿用当前设置；只有显式传 null / 空数组才表示清空。
  // 以前 { ...DEFAULT_SETTINGS, ...input } 会把没传的 customProviders 当成 [],
  // 任何只改一两个字段的调用都会把用户配好的供应商整体清掉。
  const merged = { ...DEFAULT_SETTINGS, ...(opts.current ?? {}), ...input } as Record<string, unknown>;

  let checkCommand: string | null = null;
  if (merged.checkCommand !== null && merged.checkCommand !== undefined) {
    if (typeof merged.checkCommand !== 'string') throw new SettingsError('检查命令必须是字符串或空');
    const c = merged.checkCommand.trim();
    if (c.length > 2000) throw new SettingsError('检查命令太长（最多 2000 个字符）');
    checkCommand = c === '' ? null : c;
  }

  const providersRaw = merged.customProviders ?? [];
  if (!Array.isArray(providersRaw)) throw new SettingsError('customProviders 必须是数组');
  const ids = new Set<string>();
  const customProviders = providersRaw.map((p) => {
    const cp = validateCustomProvider(p, opts.reservedProviderIds);
    if (ids.has(cp.id)) throw new SettingsError(`自定义 provider 的 id「${cp.id}」重复`);
    ids.add(cp.id);
    return cp;
  });

  return {
    supervisor: validateModelRef(merged.supervisor, '班头'),
    worker: validateModelRef(merged.worker, '工人'),
    maxConcurrentTasks: intInRange(merged.maxConcurrentTasks, 1, 16, 'maxConcurrentTasks'),
    maxParallelWorkers: intInRange(merged.maxParallelWorkers, 1, 16, 'maxParallelWorkers'),
    maxTotalWorkers: intInRange(merged.maxTotalWorkers, 1, 64, 'maxTotalWorkers'),
    checkCommand,
    checkTimeoutSec: intInRange(merged.checkTimeoutSec, 5, 1800, 'checkTimeoutSec'),
    customProviders,
    permissionMode: validatePermissionMode(merged.permissionMode),
    // 默认带队；小活可在新建任务时切成单干
    mode: validateTaskMode(merged.mode ?? DEFAULT_SETTINGS.mode),
    failover: bool(merged.failover, true, 'failover'),
    proxy: validateProxy(merged.proxy),
  };
}

function bool(v: unknown, def: boolean, label: string): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw new SettingsError(`${label} 必须是 true 或 false`);
  return v;
}

export class SettingsStore {
  /** 读取并校验；文件不存在返回默认值。文件内容坏了会抛 SettingsError，不会静默吞掉。 */
  async load(opts: ValidateOptions = {}): Promise<Settings> {
    const raw = await readJson<unknown>(paths.settingsFile(), {});
    try {
      return validateSettings(raw, { ...opts, current: undefined });
    } catch (e) {
      if (e instanceof SettingsError) throw new SettingsError(`设置文件 ${paths.settingsFile()} 内容不合法：${e.message}`);
      throw e;
    }
  }

  async save(input: unknown, opts: ValidateOptions = {}): Promise<Settings> {
    const settings = validateSettings(input, opts);
    await withLock(paths.settingsFile(), () => writeJsonAtomic(paths.settingsFile(), settings));
    return settings;
  }
}

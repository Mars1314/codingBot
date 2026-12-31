import { CUSTOM_API_TYPES, PERMISSION_MODES, PROXY_MODES, TASK_MODES, THEME_MODES, THINKING_LEVELS, UI_LANGUAGES } from '../types.js';
import type { AppearanceSettings, ComputerUseSettings, CustomModel, CustomProvider, ModelRef, PermissionMode, ProactiveSettings, ProxyMode, ProxySettings, Settings, TaskMode, ThemeMode, ThinkingLevel, UiLanguage } from '../types.js';
import { paths } from '../paths.js';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';

import { tr } from '../i18n.js';
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

export const DEFAULT_WORKER_LIMITS = { maxParallelWorkers: 6, maxTotalWorkers: 12 };

/** 主动帮忙：总开关缺省关（不截屏、不读窗口标题、不提建议） */
export const DEFAULT_PROACTIVE: ProactiveSettings = { watch: false, screenshot: true, awayMinutes: 15, quietMinutes: 120 };

/** 外观缺省：跟随系统、默认字体、默认字号。老设置没有 appearance 字段时用它 */
export const DEFAULT_APPEARANCE: AppearanceSettings = { theme: 'system', fontUi: '', fontMono: '', fontUiSize: 14, fontMonoSize: 12.5 };
/** 界面字号范围（px）：界面缩放 80%–140%，基准 14px */
export const UI_FONT_SIZE_RANGE = { min: 10, max: 20 } as const;
/** 代码字号范围（px） */
export const MONO_FONT_SIZE_RANGE = { min: 10, max: 18 } as const;
/** 字体族字符串里不允许出现的字符：分号、花括号、尖括号、反斜杠、引号和换行（防止拼进 CSS 时注入） */
const FONT_FAMILY_BAD = /[;{}<>\\'"\r\n\0]/;
const FONT_FAMILY_MAX = 200;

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
  language: 'en',
  proactive: { ...DEFAULT_PROACTIVE },
  computerUse: { enabled: false },
  appearance: { ...DEFAULT_APPEARANCE },
};

/** 代理地址：只认 http / https（底层 undici 只支持这两种），可以带用户名密码 */
export function validateProxy(v: unknown): ProxySettings {
  if (v === undefined || v === null) return { mode: 'system', url: null };
  if (!isObject(v)) throw new SettingsError(tr('网络代理设置格式不对'));
  const mode = v.mode ?? 'system';
  if (typeof mode !== 'string' || !(PROXY_MODES as readonly string[]).includes(mode)) {
    throw new SettingsError(tr('代理模式必须是 {PROXY_MODES} 之一（system=跟随系统，none=直连，custom=自定义）', { PROXY_MODES: PROXY_MODES.join(tr('、')) }));
  }
  if (mode !== 'custom') return { mode: mode as ProxyMode, url: null };
  const raw = typeof v.url === 'string' ? v.url.trim() : '';
  if (!raw) throw new SettingsError(tr('选了自定义代理，就要填代理地址，例如 http://127.0.0.1:7890'));
  if (raw.length > 500) throw new SettingsError(tr('代理地址太长'));
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SettingsError(tr('代理地址格式不对，例如 http://127.0.0.1:7890'));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new SettingsError(tr('代理地址只支持 http:// 或 https://（不支持 socks）'));
  }
  if (!u.hostname) throw new SettingsError(tr('代理地址缺少主机名'));
  return { mode: 'custom', url: raw };
}

export function validatePermissionMode(v: unknown): PermissionMode {
  if (typeof v !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(v)) {
    throw new SettingsError(tr('权限模式必须是 {PERMISSION_MODES} 之一', { PERMISSION_MODES: PERMISSION_MODES.join(tr('、')) }));
  }
  return v as PermissionMode;
}

/** 界面语言；老设置没有这个字段时用英文 */
export function validateLanguage(v: unknown): UiLanguage {
  if (v === undefined || v === null) return 'en';
  if (typeof v !== 'string' || !(UI_LANGUAGES as readonly string[]).includes(v)) {
    throw new SettingsError(tr('界面语言必须是 {UI_LANGUAGES} 之一（en=English，zh=中文）', { UI_LANGUAGES: UI_LANGUAGES.join(tr('、')) }));
  }
  return v as UiLanguage;
}

export function validateTaskMode(v: unknown): TaskMode {
  if (typeof v !== 'string' || !(TASK_MODES as readonly string[]).includes(v)) {
    throw new SettingsError(tr('干活模式必须是 {TASK_MODES} 之一（crew=带队，solo=单干）', { TASK_MODES: TASK_MODES.join(tr('、')) }));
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
    throw new SettingsError(tr('{label} 必须是 {min} 到 {max} 的整数', { label, min, max }));
  }
  return v;
}

function nonNegative(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new SettingsError(tr('{label} 必须是不小于 0 的数字', { label }));
  return v;
}

function str(v: unknown, label: string, max = 200): string {
  if (typeof v !== 'string' || v.trim() === '') throw new SettingsError(tr('{label} 不能为空', { label }));
  if (v.length > max) throw new SettingsError(tr('{label} 太长（最多 {max} 个字符）', { label, max }));
  return v.trim();
}

function validateModelRef(v: unknown, label: string): ModelRef | null {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) throw new SettingsError(tr('{label} 格式不对', { label }));
  const level = v.thinkingLevel === undefined ? 'off' : v.thinkingLevel;
  if (typeof level !== 'string' || !(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new SettingsError(tr('{label} 的思考强度不合法', { label }));
  }
  return {
    provider: str(v.provider, tr('{label} 的 provider', { label })),
    modelId: str(v.modelId, tr('{label} 的模型', { label })),
    thinkingLevel: level as ThinkingLevel,
  };
}

export function validateModelRefStrict(v: unknown, label: string): ModelRef {
  const r = validateModelRef(v, label);
  if (!r) throw new SettingsError(tr('{label} 不能为空', { label }));
  return r;
}

/** 模型能接收的输入类型。允许自定义模型只写 image 以外的组合，但必须含 text。 */
function validateModelInput(v: unknown, label: string): ('text' | 'image')[] | undefined {
  // 缺省、undefined、null 都按只能输入文字
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new SettingsError(tr('{label} 的 input 必须是数组', { label }));
  for (const item of v) {
    if (item !== 'text' && item !== 'image') {
      throw new SettingsError(tr('{label} 的 input 只能包含 text 和 image', { label }));
    }
  }
  const uniq = [...new Set(v as ('text' | 'image')[])];
  if (!uniq.includes('text')) throw new SettingsError(tr('{label} 的 input 只能包含 text 和 image，并且必须包含 text', { label }));
  return uniq;
}

function validateCustomModel(v: unknown, label: string): CustomModel {
  if (!isObject(v)) throw new SettingsError(tr('{label} 格式不对', { label }));
  const id = str(v.id, tr('{label} 的 id', { label }));
  const cost = isObject(v.cost) ? v.cost : null;
  if (!cost) throw new SettingsError(tr('{label} 缺少单价 cost', { label }));
  const model: CustomModel = {
    id,
    name: v.name === undefined ? id : str(v.name, tr('{label} 的名称', { label })),
    reasoning: v.reasoning === true,
    contextWindow: intInRange(v.contextWindow, 1, 100_000_000, tr('{label} 的 contextWindow', { label })),
    maxTokens: intInRange(v.maxTokens, 1, 10_000_000, tr('{label} 的 maxTokens', { label })),
    cost: {
      input: nonNegative(cost.input, tr('{label} 的输入单价', { label })),
      output: nonNegative(cost.output, tr('{label} 的输出单价', { label })),
      cacheRead: nonNegative(cost.cacheRead ?? 0, tr('{label} 的缓存读单价', { label })),
      cacheWrite: nonNegative(cost.cacheWrite ?? 0, tr('{label} 的缓存写单价', { label })),
    },
  };
  if (v.compat !== undefined && v.compat !== null) {
    if (!isObject(v.compat)) throw new SettingsError(tr('{label} 的 compat 必须是对象', { label }));
    model.compat = v.compat;
  }
  const input = validateModelInput(v.input, label);
  // 只存非默认值，旧的设置文件读进来再存出去时不会多出一个恒等字段
  if (input && !(input.length === 1 && input[0] === 'text')) model.input = input;
  return model;
}

export function validateCustomProvider(v: unknown, reserved?: ReadonlySet<string>): CustomProvider {
  if (!isObject(v)) throw new SettingsError(tr('自定义 provider 格式不对'));
  const id = typeof v.id === 'string' ? v.id : '';
  if (!PROVIDER_ID_RE.test(id)) {
    throw new SettingsError(tr('自定义 provider 的 id 只能包含小写字母、数字和连字符，且以字母或数字开头（最长 40 位）'));
  }
  if (reserved?.has(id)) throw new SettingsError(tr('自定义 provider 的 id「{id}」与内置 provider 重名', { id }));
  const label = tr('provider「{id}」', { id });
  const baseUrl = str(v.baseUrl, tr('{label} 的 baseUrl', { label }), 500);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SettingsError(tr('{label} 的 baseUrl 不是合法网址', { label }));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SettingsError(tr('{label} 的 baseUrl 必须以 http 或 https 开头', { label }));
  if (typeof v.api !== 'string' || !(CUSTOM_API_TYPES as readonly string[]).includes(v.api)) {
    throw new SettingsError(tr('{label} 的协议必须是 {CUSTOM_API_TYPES} 之一', { label, CUSTOM_API_TYPES: CUSTOM_API_TYPES.join(tr('、')) }));
  }
  if (!Array.isArray(v.models) || v.models.length === 0) throw new SettingsError(tr('{label} 至少要有一个模型', { label }));
  const seen = new Set<string>();
  const models = v.models.map((m, i) => {
    const model = validateCustomModel(m, tr('{label} 的第 {p} 个模型', { label, p: i + 1 }));
    if (seen.has(model.id)) throw new SettingsError(tr('{label} 里模型 id「{id}」重复', { label, id: model.id }));
    seen.add(model.id);
    return model;
  });
  return { id, name: v.name === undefined ? id : str(v.name, tr('{label} 的名称', { label }), 80), baseUrl, api: v.api as CustomProvider['api'], models };
}

/** 校验并补全默认值。未知字段会被丢弃。 */
export function validateSettings(input: unknown, opts: ValidateOptions = {}): Settings {
  if (!isObject(input)) throw new SettingsError(tr('设置格式不对'));
  // 省略的字段沿用当前设置；只有显式传 null / 空数组才表示清空。
  // 以前 { ...DEFAULT_SETTINGS, ...input } 会把没传的 customProviders 当成 [],
  // 任何只改一两个字段的调用都会把用户配好的供应商整体清掉。
  const merged = { ...DEFAULT_SETTINGS, ...(opts.current ?? {}), ...input } as Record<string, unknown>;

  let checkCommand: string | null = null;
  if (merged.checkCommand !== null && merged.checkCommand !== undefined) {
    if (typeof merged.checkCommand !== 'string') throw new SettingsError(tr('检查命令必须是字符串或空'));
    const c = merged.checkCommand.trim();
    if (c.length > 2000) throw new SettingsError(tr('检查命令太长（最多 2000 个字符）'));
    checkCommand = c === '' ? null : c;
  }

  const providersRaw = merged.customProviders ?? [];
  if (!Array.isArray(providersRaw)) throw new SettingsError(tr('customProviders 必须是数组'));
  const ids = new Set<string>();
  const customProviders = providersRaw.map((p) => {
    const cp = validateCustomProvider(p, opts.reservedProviderIds);
    if (ids.has(cp.id)) throw new SettingsError(tr('自定义 provider 的 id「{id}」重复', { id: cp.id }));
    ids.add(cp.id);
    return cp;
  });

  return {
    supervisor: validateModelRef(merged.supervisor, tr('班头')),
    worker: validateModelRef(merged.worker, tr('工人')),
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
    language: validateLanguage(merged.language),
    proactive: validateProactive(merged.proactive),
    computerUse: validateComputerUse(merged.computerUse),
    appearance: validateAppearance(merged.appearance),
  };
}

/** 主题：跟随系统 / light / dark，缺省跟随系统 */
export function validateThemeMode(v: unknown): ThemeMode {
  if (v === undefined || v === null) return DEFAULT_APPEARANCE.theme;
  if (typeof v !== 'string' || !(THEME_MODES as readonly string[]).includes(v)) {
    throw new SettingsError(tr('主题必须是 {THEME_MODES} 之一（system=跟随系统，light=亮色，dark=深色）', { THEME_MODES: THEME_MODES.join(tr('、')) }));
  }
  return v as ThemeMode;
}

function fontFamily(v: unknown, label: string): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new SettingsError(tr('{label}必须是字符串', { label }));
  const s = v.trim();
  if (s === '') return '';
  if (s.length > FONT_FAMILY_MAX) throw new SettingsError(tr('{label}太长（最多 {max} 个字符）', { label, max: FONT_FAMILY_MAX }));
  if (FONT_FAMILY_BAD.test(s)) throw new SettingsError(tr('{label}里不能有分号、括号、引号或换行', { label }));
  return s;
}

/** 外观：缺省跟随系统、默认字体、默认字号；只改其中几项时其余沿用缺省 */
export function validateAppearance(v: unknown): AppearanceSettings {
  const def = DEFAULT_APPEARANCE;
  if (v === undefined || v === null) return { ...def };
  if (!isObject(v)) throw new SettingsError(tr('外观设置格式不对'));
  return {
    theme: validateThemeMode(v.theme),
    fontUi: fontFamily(v.fontUi, tr('界面字体')),
    fontMono: fontFamily(v.fontMono, tr('代码字体')),
    fontUiSize: v.fontUiSize === undefined || v.fontUiSize === null ? def.fontUiSize : numberInRange(v.fontUiSize, UI_FONT_SIZE_RANGE.min, UI_FONT_SIZE_RANGE.max, 'appearance.fontUiSize'),
    fontMonoSize: v.fontMonoSize === undefined || v.fontMonoSize === null ? def.fontMonoSize : numberInRange(v.fontMonoSize, MONO_FONT_SIZE_RANGE.min, MONO_FONT_SIZE_RANGE.max, 'appearance.fontMonoSize'),
  };
}

/** 数字范围校验，允许小数（字号用 0.5 的步长） */
function numberInRange(v: unknown, min: number, max: number, label: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new SettingsError(tr('{label} 必须是 {min} 到 {max} 之间的数字', { label, min, max }));
  }
  return v;
}

/** 操控电脑：缺省关 */
export function validateComputerUse(v: unknown): ComputerUseSettings {
  if (v === undefined || v === null) return { enabled: false };
  if (!isObject(v)) throw new SettingsError(tr('操控电脑的设置格式不对'));
  return { enabled: bool(v.enabled, false, 'computerUse.enabled') };
}

/** 主动帮忙：总开关缺省关；只改其中几项时其余沿用缺省 */
export function validateProactive(v: unknown): ProactiveSettings {
  const def = DEFAULT_PROACTIVE;
  if (v === undefined || v === null) return { ...def };
  if (!isObject(v)) throw new SettingsError(tr('主动帮忙的设置格式不对'));
  return {
    watch: bool(v.watch, def.watch, 'proactive.watch'),
    screenshot: bool(v.screenshot, def.screenshot, 'proactive.screenshot'),
    awayMinutes: v.awayMinutes === undefined ? def.awayMinutes : intInRange(v.awayMinutes, 1, 240, 'proactive.awayMinutes'),
    quietMinutes: v.quietMinutes === undefined ? def.quietMinutes : intInRange(v.quietMinutes, 10, 1440, 'proactive.quietMinutes'),
  };
}

function bool(v: unknown, def: boolean, label: string): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw new SettingsError(tr('{label} 必须是 true 或 false', { label }));
  return v;
}

export class SettingsStore {
  /** 读取并校验；文件不存在返回默认值。文件内容坏了会抛 SettingsError，不会静默吞掉。 */
  async load(opts: ValidateOptions = {}): Promise<Settings> {
    const raw = await readJson<unknown>(paths.settingsFile(), {});
    try {
      return validateSettings(raw, { ...opts, current: undefined });
    } catch (e) {
      if (e instanceof SettingsError) throw new SettingsError(tr('设置文件 {paths} 内容不合法：{message}', { paths: paths.settingsFile(), message: e.message }));
      throw e;
    }
  }

  async save(input: unknown, opts: ValidateOptions = {}): Promise<Settings> {
    const settings = validateSettings(input, opts);
    await withLock(paths.settingsFile(), () => writeJsonAtomic(paths.settingsFile(), settings));
    return settings;
  }
}

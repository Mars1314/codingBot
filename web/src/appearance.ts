import type { AppearanceSettings, ThemeMode } from './types';
export type { AppearanceSettings, ThemeMode };

export const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];
export const isThemeMode = (v: unknown): v is ThemeMode => typeof v === 'string' && (THEME_MODES as readonly string[]).includes(v);

/** 和 settingsStore 的缺省一致：跟随系统、默认字体、默认字号 */
export const DEFAULT_APPEARANCE: AppearanceSettings = { theme: 'system', fontUi: '', fontMono: '', fontUiSize: 14, fontMonoSize: 12.5 };
/** 界面缩放：以 14px 为 100%，范围 80%–140%，每次 ±10% */
export const UI_SCALE = { base: 14, minPct: 80, maxPct: 140, stepPct: 10 } as const;
export const UI_FONT_SIZE_RANGE = { min: 10, max: 20 } as const;
export const MONO_FONT_SIZE_RANGE = { min: 10, max: 18 } as const;

/** 界面字号（px）换算成缩放百分比（四舍五入） */
export const uiScalePercent = (px: number): number => Math.round((px / UI_SCALE.base) * 100);
/** 缩放百分比换算成界面字号（px），保留两位小数 */
export const uiScalePx = (pct: number): number => Math.round(((UI_SCALE.base * pct) / 100) * 100) / 100;
/** 按 10% 一档放大/缩小（当前值先对齐到最近的 10%），夹在 80%–140% 之间 */
export function stepUiScalePx(px: number, dir: 1 | -1): number {
  const cur = uiScalePercent(px);
  const aligned = Math.round(cur / UI_SCALE.stepPct) * UI_SCALE.stepPct;
  const pct = Math.max(UI_SCALE.minPct, Math.min(UI_SCALE.maxPct, aligned + dir * UI_SCALE.stepPct));
  return uiScalePx(pct);
}

/** 界面字体默认回退栈（和 styles.css 的 --font-sans 一致） */
const DEFAULT_UI_FONTS = "system-ui, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif";
/** 代码字体默认回退栈（和 styles.css 的 --font-mono 一致），保留中文回退 */
const DEFAULT_MONO_FONTS = "ui-monospace, Consolas, 'Cascadia Mono', 'Microsoft YaHei UI', monospace";
const BASE_UI_SIZE = 14;
const BASE_MONO_SIZE = 12.5;

/** localStorage 里缓存外观偏好，供页面加载前的 theme-init.js 使用 */
export const APPEARANCE_CACHE_KEY = 'maban.appearance';
const THEME_COLOR = { dark: '#0c1118', light: '#f6f7f9' } as const;

/** 把用户填的字体族名拼成 CSS font-family：用户字体在前，默认栈（含中文回退）留在后面 */
function fontStack(name: string, fallback: string): string {
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  // 引号已在服务端校验里禁止出现，这里直接加双引号让带空格的字体名也有效
  return `"${trimmed}", ${fallback}`;
}

/** 根据偏好和系统当前深浅，得出实际要用的主题 */
export function resolveTheme(theme: ThemeMode, systemPrefersDark: boolean): 'light' | 'dark' {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export interface AppliedAppearance {
  appearance: AppearanceSettings;
  resolved: 'light' | 'dark';
}

/** 最近一次应用到页面上的外观（含设置面板里的本地预览），快捷键和面板都以它为准，避免拿旧设置覆盖新改动 */
let lastApplied: AppearanceSettings = { ...DEFAULT_APPEARANCE };
export function getAppliedAppearance(): AppearanceSettings {
  return { ...lastApplied };
}

/**
 * 把外观应用到页面根元素：主题类名、字体、字号缩放、theme-color，并写缓存。
 * 返回解析后的实际主题。桌面版主进程的 nativeTheme 由 App 另外通知（只传偏好值）。
 */
export function applyAppearance(input: Partial<AppearanceSettings> | null | undefined): AppliedAppearance {
  const a: AppearanceSettings = {
    theme: isThemeMode(input?.theme) ? input.theme : DEFAULT_APPEARANCE.theme,
    fontUi: typeof input?.fontUi === 'string' ? input.fontUi.trim() : '',
    fontMono: typeof input?.fontMono === 'string' ? input.fontMono.trim() : '',
    fontUiSize: typeof input?.fontUiSize === 'number' && Number.isFinite(input.fontUiSize) ? input.fontUiSize : DEFAULT_APPEARANCE.fontUiSize,
    fontMonoSize: typeof input?.fontMonoSize === 'number' && Number.isFinite(input.fontMonoSize) ? input.fontMonoSize : DEFAULT_APPEARANCE.fontMonoSize,
  };
  const resolved = resolveTheme(a.theme, systemPrefersDark());
  lastApplied = { ...a };
  if (typeof document === 'undefined') return { appearance: a, resolved };
  const html = document.documentElement;
  html.classList.toggle('light', resolved === 'light');
  html.classList.toggle('dark', resolved === 'dark');
  html.style.setProperty('--font-sans', fontStack(a.fontUi, DEFAULT_UI_FONTS));
  html.style.setProperty('--font-mono', fontStack(a.fontMono, DEFAULT_MONO_FONTS));
  html.style.setProperty('--ui-scale', String(round(a.fontUiSize / BASE_UI_SIZE)));
  html.style.setProperty('--code-scale', String(round(a.fontMonoSize / BASE_MONO_SIZE)));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLOR[resolved]);
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...a, resolved }));
  } catch {
    /* 隐私模式等写不进去时忽略 */
  }
  return { appearance: a, resolved };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

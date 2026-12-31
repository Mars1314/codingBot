/**
 * 桌面端外观配色：按 nativeTheme.shouldUseDarkColors 给窗口、标题栏 overlay、内嵌浏览器底色取色。
 * 纯函数，方便单测；nativeTheme 的读写留在 main.ts。
 */

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];
export const isThemePreference = (v: unknown): v is ThemePreference => typeof v === 'string' && (THEME_PREFERENCES as readonly string[]).includes(v);

export interface DesktopThemeColors {
  /** 窗口底色（首帧前显示的色） */
  window: string;
  /** Windows 标题栏 overlay 的底色 */
  titleBar: string;
  /** 标题栏 overlay 的最小化/最大化/关闭按钮符号色 */
  symbol: string;
  /** 内嵌浏览器视图的底色（网页首帧前显示） */
  browser: string;
}

/** 深色沿用原来的值；亮色与 styles.css 的 html.light 一致 */
export const DARK_COLORS: DesktopThemeColors = {
  window: '#0c1118',
  titleBar: '#0c1118',
  symbol: '#d4d4d4',
  browser: '#10161e',
};
export const LIGHT_COLORS: DesktopThemeColors = {
  window: '#f6f7f9',
  titleBar: '#f6f7f9',
  symbol: '#334155',
  browser: '#ffffff',
};

export function desktopThemeColors(isDark: boolean): DesktopThemeColors {
  return isDark ? DARK_COLORS : LIGHT_COLORS;
}

/** 按偏好和系统当前深浅，得出实际是否深色 */
export function resolveDark(pref: ThemePreference, systemDark: boolean): boolean {
  if (pref === 'light') return false;
  if (pref === 'dark') return true;
  return systemDark;
}

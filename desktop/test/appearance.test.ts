import { describe, expect, it } from 'vitest';
import { DARK_COLORS, LIGHT_COLORS, desktopThemeColors, isThemePreference, resolveDark } from '../src/appearance';

// 桌面外观：主进程按 nativeTheme.shouldUseDarkColors 取窗口、标题栏、内嵌浏览器底色
describe('desktop appearance', () => {
  it('三档偏好校验', () => {
    expect(isThemePreference('system')).toBe(true);
    expect(isThemePreference('light')).toBe(true);
    expect(isThemePreference('dark')).toBe(true);
    expect(isThemePreference('auto')).toBe(false);
    expect(isThemePreference(1)).toBe(false);
    expect(isThemePreference(undefined)).toBe(false);
  });

  it('偏好 + 系统深浅 得出实际是否深色', () => {
    expect(resolveDark('system', true)).toBe(true);
    expect(resolveDark('system', false)).toBe(false);
    expect(resolveDark('light', true)).toBe(false);
    expect(resolveDark('dark', false)).toBe(true);
  });

  it('深色沿用原来的颜色，亮色有独立配色且两者底色不同', () => {
    expect(desktopThemeColors(true)).toEqual(DARK_COLORS);
    expect(desktopThemeColors(false)).toEqual(LIGHT_COLORS);
    expect(DARK_COLORS.window).toBe('#0c1118');
    expect(DARK_COLORS.symbol).toBe('#d4d4d4');
    expect(LIGHT_COLORS.window).not.toBe(DARK_COLORS.window);
    expect(LIGHT_COLORS.symbol).not.toBe(DARK_COLORS.symbol);
    expect(LIGHT_COLORS.browser).not.toBe(DARK_COLORS.browser);
  });
});

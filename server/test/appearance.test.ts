import { describe, expect, it } from 'vitest';
import { DEFAULT_APPEARANCE, validateAppearance, validateSettings } from '../src/storage/settingsStore.js';

// 外观设置（主题 + 字体）：缺省跟随系统、默认字体和字号；非法值要拦住，不能把任意字符串拼进 CSS
describe('validateAppearance', () => {
  it('缺省值：跟随系统、默认字体、14 / 12.5', () => {
    expect(validateAppearance(undefined)).toEqual(DEFAULT_APPEARANCE);
    expect(DEFAULT_APPEARANCE).toEqual({ theme: 'system', fontUi: '', fontMono: '', fontUiSize: 14, fontMonoSize: 12.5 });
  });

  it('三档主题：system / light / dark', () => {
    expect(validateAppearance({ theme: 'light' }).theme).toBe('light');
    expect(validateAppearance({ theme: 'dark' }).theme).toBe('dark');
    expect(validateAppearance({ theme: 'system' }).theme).toBe('system');
    expect(() => validateAppearance({ theme: 'auto' })).toThrow();
    expect(() => validateAppearance({ theme: 1 })).toThrow();
  });

  it('字号允许 0.5 的小数，越界被拒', () => {
    expect(validateAppearance({ fontUiSize: 12.5, fontMonoSize: 10.5 })).toMatchObject({ fontUiSize: 12.5, fontMonoSize: 10.5 });
    expect(validateAppearance({ fontUiSize: 20, fontMonoSize: 18 })).toMatchObject({ fontUiSize: 20, fontMonoSize: 18 });
    expect(() => validateAppearance({ fontUiSize: 9.5 })).toThrow();
    expect(() => validateAppearance({ fontUiSize: 20.5 })).toThrow();
    expect(() => validateAppearance({ fontMonoSize: 9.5 })).toThrow();
    expect(() => validateAppearance({ fontMonoSize: 18.5 })).toThrow();
    expect(() => validateAppearance({ fontUiSize: Number.NaN })).toThrow();
  });

  it('字体族：去空白、空串当默认、拒绝 CSS 注入字符、限长', () => {
    expect(validateAppearance({ fontUi: '  Microsoft YaHei  ' }).fontUi).toBe('Microsoft YaHei');
    expect(validateAppearance({ fontMono: '' }).fontMono).toBe('');
    expect(validateAppearance({ fontUi: null, fontMono: undefined })).toMatchObject({ fontUi: '', fontMono: '' });
    for (const bad of ['a;b', 'a{b}', 'a<b>', '"x"', "x'y", 'x\ny', 'x\\y']) {
      expect(() => validateAppearance({ fontUi: bad }), bad).toThrow();
      expect(() => validateAppearance({ fontMono: bad }), bad).toThrow();
    }
    expect(() => validateAppearance({ fontUi: 'x'.repeat(201) })).toThrow();
    expect(validateAppearance({ fontUi: 'x'.repeat(200) }).fontUi).toHaveLength(200);
    expect(() => validateAppearance({ fontUi: 5 })).toThrow();
  });

  it('设置里的 appearance 没给时按缺省，给了就保留', () => {
    expect(validateSettings({}).appearance).toEqual(DEFAULT_APPEARANCE);
    expect(validateSettings({ appearance: { theme: 'light', fontUiSize: 16 } }).appearance).toEqual({
      theme: 'light',
      fontUi: '',
      fontMono: '',
      fontUiSize: 16,
      fontMonoSize: 12.5,
    });
  });
});

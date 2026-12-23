// 服务端生成、显示在界面上的文字（接口报错、设置校验、诊断卡片、重试原因、工单状态等）按界面语言输出。
// 做法和网页端一样：中文原文当消息 id，英文译文在 i18nEn.ts；缺译文时退回中文（test/i18n.test.ts 保证都有）。
//
// 只翻译给人看的文字。发给模型的提示词、工具说明、工具结果里给模型的指引都保持中文，
// 程序靠固定写法解析的文字（工人汇报的「## 汇报 / 状态：」、派工结果里的段落标题）也不翻译。
//
// 语言来自设置（settings.language），Services 加载、保存设置时调用 setLang。整个服务进程共用一个语言：
// 单用户本机服务，界面只有一种语言。已经存进事件记录的文字不会因为换语言而改变。
import { EN } from './i18nEn.js';

export type Lang = 'en' | 'zh';
export type Params = Record<string, unknown>;
export type Entry = string | ((p: Params) => string);

export const isLang = (v: unknown): v is Lang => v === 'en' || v === 'zh';

let current: Lang = 'en';

export const getLang = (): Lang => current;

export function setLang(lang: unknown): void {
  if (isLang(lang)) current = lang;
}

/**
 * 按设置切换语言。仅用于测试：CODINGBOT_TEST_LANG 固定语言（现有测试按中文文案写，起一个完整服务时
 * 设置里没有 language 就会切回默认的英文）。
 */
export function applySettingsLang(settingsLang: unknown): void {
  setLang(isLang(process.env.CODINGBOT_TEST_LANG) ? process.env.CODINGBOT_TEST_LANG : settingsLang);
}

function fill(s: string, params?: Params): string {
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k] ?? '') : all));
}

/** 翻译一条给人看的文字。msg 是中文原文，{name} 是参数 */
export function tr(msg: string, params?: Params): string {
  const entry: Entry | undefined = current === 'en' ? EN[msg] : undefined;
  if (typeof entry === 'function') return entry(params ?? {});
  return fill(entry ?? msg, params);
}

/** 只标记、不翻译：给模块顶层的表用，取值时再 tr(值) */
export const N = <T extends string>(msg: T): T => msg;

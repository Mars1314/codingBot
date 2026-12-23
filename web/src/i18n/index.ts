// 界面语言。中文原文直接当消息 id（gettext 的做法）：tr('保存') 在中文界面原样返回，英文界面查 en.ts 的译文。
// 好处是调用处一眼看得懂、不用另起 key；缺译文时退回中文，test/i18nCatalog.test.ts 保证每条都有英文。
//
//   tr('共 {n} 条', { n })         → 纯文字（按钮、title、aria-label、提示）
//   trx('用 {cmd} 检查', { cmd: <code>…</code> }) → 参数里有 React 元素时用，返回 ReactNode
//   N('元素重叠')                   → 只做标记、不翻译：模块顶层的表在加载时求值，用的时候再 tr(值)
//
// 语言存在设置里（settings.language），这里另存一份到 localStorage，下次启动第一屏就是对的语言。
import { Fragment, createElement, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { EN } from './en';

export type Lang = 'en' | 'zh';
export const DEFAULT_LANG: Lang = 'en';
/** 设置里的选项：各自用自己的语言写，不随界面语言翻译（找不到语言的人也认得出来） */
export const LANGUAGES: ReadonlyArray<{ value: Lang; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'zh', label: '中文' },
];

export type Params = Record<string, unknown>;
export type Entry = string | ((p: Params) => string);

const STORAGE_KEY = 'maban.lang';
export const isLang = (v: unknown): v is Lang => v === 'en' || v === 'zh';

function initialLang(): Lang {
  try {
    const v = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (isLang(v)) return v;
  } catch {
    // 读不到 localStorage（隐私模式等）就用默认语言
  }
  return DEFAULT_LANG;
}

let current: Lang = initialLang();
const listeners = new Set<() => void>();

function applyDocument(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
  document.title = current === 'zh' ? '码班' : 'Maban';
}
applyDocument();

export const getLang = (): Lang => current;

/** 换语言：立即生效（订阅了 useLang 的组件重新渲染），并记到 localStorage */
export function setLang(lang: Lang): void {
  if (!isLang(lang) || lang === current) return;
  current = lang;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, lang);
  } catch {
    // 记不住也不影响这次
  }
  applyDocument();
  for (const l of [...listeners]) l();
}

export function subscribeLang(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 当前语言；语言一变，调用它的组件就重新渲染。App 顶层调一次，整棵树都会跟着刷新 */
export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, getLang, getLang);
}

/** 日期、时间、数字格式用的 locale */
export const locale = (): string => (current === 'zh' ? 'zh-CN' : 'en-US');

function fill(s: string, params?: Params): string {
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k] ?? '') : all));
}

/** 翻译一条界面文字。msg 是中文原文，{name} 是参数 */
export function tr(msg: string, params?: Params): string {
  const entry: Entry | undefined = current === 'en' ? EN[msg] : undefined;
  if (typeof entry === 'function') return entry(params ?? {});
  return fill(entry ?? msg, params);
}

/** 和 tr 一样，但参数可以是 React 元素（加粗的数字、代码片段、链接） */
export function trx(msg: string, params: Record<string, ReactNode>): ReactNode {
  const plain: Params = {};
  const nodes: Record<string, ReactNode> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || typeof v === 'boolean') plain[k] = '';
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') plain[k] = v;
    else {
      nodes[k] = v;
      plain[k] = `\u0000${k}\u0000`;
    }
  }
  const text = tr(msg, plain);
  if (Object.keys(nodes).length === 0) return text;
  return text
    .split(/\u0000(\w+)\u0000/)
    .map((part, i) => (i % 2 === 1 ? createElement(Fragment, { key: i }, nodes[part]) : part))
    .filter((part) => part !== '');
}

/** 只标记、不翻译：给模块顶层的表用，取值时再 tr(值) */
export const N = <T extends string>(msg: T): T => msg;

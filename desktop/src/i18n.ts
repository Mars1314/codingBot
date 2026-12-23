// 桌面版主进程的界面语言：托盘菜单、对话框、通知、浏览器面板的提示和操作记录。
// 做法和网页端一样：中文原文当消息 id，英文译文在 i18nEn.ts；缺译文时退回中文（test/i18n.test.ts 保证都有）。
// 语言来源：启动时读数据目录的 settings.json（还没有界面时托盘就要用），之后界面通过 IPC（app:language）同步。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EN } from './i18nEn.js';

export type Lang = 'en' | 'zh';
export type Params = Record<string, unknown>;
export type Entry = string | ((p: Params) => string);

export const isLang = (v: unknown): v is Lang => v === 'en' || v === 'zh';

let current: Lang = 'en';
const listeners = new Set<(lang: Lang) => void>();

export const getLang = (): Lang => current;

export function setLang(lang: Lang): void {
  if (!isLang(lang) || lang === current) return;
  current = lang;
  for (const l of [...listeners]) l(lang);
}

export function onLangChange(cb: (lang: Lang) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 设置文件里存的界面语言；文件不存在、坏了或没有这个字段都按英文（和服务端的默认值一致） */
export function readSavedLang(dataDir: string): Lang {
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as { language?: unknown };
    return isLang(raw?.language) ? raw.language : 'en';
  } catch {
    return 'en';
  }
}

function fill(s: string, params?: Params): string {
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k] ?? '') : all));
}

/** 翻译一条文字。msg 是中文原文，{name} 是参数 */
export function tr(msg: string, params?: Params): string {
  const entry: Entry | undefined = current === 'en' ? EN[msg] : undefined;
  if (typeof entry === 'function') return entry(params ?? {});
  return fill(entry ?? msg, params);
}

/** 只标记、不翻译：给模块顶层的表用，取值时再 tr(值) */
export const N = <T extends string>(msg: T): T => msg;

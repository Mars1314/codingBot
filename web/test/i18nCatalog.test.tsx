// @vitest-environment jsdom
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { EN, EN_PARTS } from '../src/i18n/en';
import { N, getLang, setLang, tr, trx } from '../src/i18n';
import type { Lang } from '../src/i18n';

/**
 * 界面语言（默认英文，可切中文）的两道保险：
 * 1) 代码里每条 tr()/trx()/N() 的中文原文在 en.ts 里都有英文，参数对得上；
 * 2) 源码里没有漏包的中文：新加的按钮、提示忘了包 tr()，英文界面就会冒出中文，这里直接报出文件和行号。
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const I18N_DIR = path.join(SRC, 'i18n');
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (p !== I18N_DIR) sourceFiles(p, out);
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

type Node = { type: string; start: number; end: number; [k: string]: unknown };
const { parseAst } = (await import('rolldown/parseAst')) as unknown as { parseAst: (code: string, opts: { lang: 'ts' | 'tsx' }) => Node };

function walk(node: unknown, cb: (n: Node, anc: Node[]) => void, anc: Node[] = []): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const x of node) walk(x, cb, anc);
    return;
  }
  const n = node as Node;
  if (typeof n.type !== 'string') return;
  cb(n, anc);
  anc.push(n);
  for (const [k, v] of Object.entries(n)) if (k !== 'type' && k !== 'start' && k !== 'end') walk(v, cb, anc);
  anc.pop();
}

const I18N_FNS = new Set(['tr', 'trx', 'N']);
const calleeName = (n: Node): string | null => {
  const c = n.callee as Node | undefined;
  return c?.type === 'Identifier' ? (c.name as string) : null;
};
const LOGIC_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'match', 'matchAll', 'test', 'search', 'split', 'replace', 'replaceAll', 'has', 'get', 'delete']);

/** 这些位置的中文是逻辑（比较、对象键、类型），不是显示的文字 */
function isLogic(node: Node, anc: Node[]): boolean {
  const parent = anc[anc.length - 1];
  if (!parent) return false;
  if (anc.some((a) => a.type.startsWith('TS') && !['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(a.type))) return true;
  if (parent.type === 'Property' && parent.key === node && !parent.computed) return true;
  if (parent.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(parent.operator as string)) return true;
  if (parent.type === 'SwitchCase' && parent.test === node) return true;
  if (parent.type === 'CallExpression' && (parent.arguments as Node[]).includes(node)) {
    const c = parent.callee as Node;
    if (c.type === 'MemberExpression' && (c.object as Node)?.type === 'Identifier' && (c.object as Node).name === 'console') return true;
    if (c.type === 'MemberExpression' && !c.computed && LOGIC_METHODS.has((c.property as Node)?.name as string)) return true;
  }
  return false;
}

interface Found {
  messages: Map<string, string>;
  untranslated: string[];
}

function scan(): Found {
  const messages = new Map<string, string>();
  const untranslated: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const code = readFileSync(file, 'utf8');
    const rel = path.relative(SRC, file).replace(/\\/g, '/');
    const ast = parseAst(code, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts' });
    const lineOf = (pos: number) => code.slice(0, pos).split('\n').length;
    walk(ast, (n, anc) => {
      if (n.type === 'CallExpression' && I18N_FNS.has(calleeName(n) ?? '')) {
        const first = (n.arguments as Node[])[0];
        if (first?.type === 'Literal' && typeof first.value === 'string') messages.set(first.value, `${rel}:${lineOf(n.start)}`);
        return;
      }
      const inI18n = anc.some((a) => a.type === 'CallExpression' && I18N_FNS.has(calleeName(a) ?? ''));
      if (inI18n) return;
      const text =
        n.type === 'Literal' && typeof n.value === 'string'
          ? n.value
          : n.type === 'JSXText'
            ? (n.value as string)
            : n.type === 'TemplateElement'
              ? ((n.value as { raw: string }).raw ?? '')
              : null;
      if (text === null || !CJK.test(text)) return;
      const target = n.type === 'TemplateElement' ? anc[anc.length - 1] : n;
      if (isLogic(target, anc.slice(0, n.type === 'TemplateElement' ? -1 : undefined))) return;
      untranslated.push(`${rel}:${lineOf(n.start)}  ${text.trim().slice(0, 60)}`);
    });
  }
  return { messages, untranslated };
}

const found = scan();
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

const saved: Lang = getLang();
afterEach(() => setLang(saved));

describe('英文译文齐全', () => {
  it('代码里有消息（扫描本身没坏）', () => {
    expect(found.messages.size).toBeGreaterThan(500);
  });

  it('每条中文原文都有英文', () => {
    const missing = [...found.messages].filter(([m]) => !(m in EN)).map(([m, at]) => `${at}  ${JSON.stringify(m)}`);
    expect(missing).toEqual([]);
  });

  it('en.ts 里没有代码已经不用的旧译文', () => {
    const unused = Object.keys(EN).filter((k) => !found.messages.has(k));
    expect(unused).toEqual([]);
  });

  it('同一个键不在两个分区里各写一遍', () => {
    const seen = new Map<string, string>();
    const dup: string[] = [];
    for (const [part, table] of Object.entries(EN_PARTS)) {
      for (const k of Object.keys(table)) {
        if (seen.has(k)) dup.push(`${JSON.stringify(k)}: ${seen.get(k)} / ${part}`);
        seen.set(k, part);
      }
    }
    expect(dup).toEqual([]);
  });

  it('英文里的参数和中文原文一致；按数量变化的译文不漏参数', () => {
    const bad: string[] = [];
    for (const [k, v] of Object.entries(EN)) {
      const want = placeholders(k);
      if (typeof v === 'string') {
        if (JSON.stringify(placeholders(v)) !== JSON.stringify(want)) bad.push(`${JSON.stringify(k)} → ${JSON.stringify(v)}`);
        if (CJK.test(v)) bad.push(`英文里还有中文：${JSON.stringify(k)} → ${JSON.stringify(v)}`);
      } else {
        for (const count of [1, 3]) {
          const params = Object.fromEntries(want.map((p) => [p, count]));
          const out = v(params);
          if (/\{\w+\}|undefined|NaN/.test(out) || CJK.test(out)) bad.push(`${JSON.stringify(k)} (${count}) → ${JSON.stringify(out)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('源码里没有漏包的中文', () => {
  it('显示给用户的中文都包了 tr()/trx()/N()', () => {
    expect(found.untranslated).toEqual([]);
  });
});

describe('tr / trx', () => {
  it('中文界面原样返回并填参数；英文界面查译文', () => {
    setLang('zh');
    expect(tr('保存')).toBe('保存');
    expect(tr('{n} 个文件', { n: 3 })).toBe('3 个文件');
    setLang('en');
    expect(tr('保存')).toBe('Save');
    expect(tr('{n} 个文件', { n: 1 })).toBe('1 file');
    expect(tr('{n} 个文件', { n: 3 })).toBe('3 files');
    // 没有译文的退回中文（测试里专门用一条不存在的）
    expect(tr('这一条没有译文 {x}', { x: 1 })).toBe('这一条没有译文 1');
  });

  it('trx 的参数可以是 React 元素，元素原样插进译文里', () => {
    setLang('en');
    const out = trx('上下文长度直接点 {el}，会自动把上下文和最大输出填好；也可以手填。', { el: <b>128K</b> });
    expect(Array.isArray(out)).toBe(true);
    const parts = out as unknown[];
    expect(parts[0]).toBe('Click ');
    expect(isValidElement(parts[1])).toBe(true);
    // 参数都是纯文字时直接返回字符串
    expect(trx('上下文已压缩（{why}）', { why: tr('手动') })).toBe('Context compacted (manually)');
  });

  it('N 只做标记，不翻译', () => {
    setLang('en');
    expect(N('元素重叠')).toBe('元素重叠');
    expect(tr(N('元素重叠'))).toBe('Overlapping');
  });

  it('切换语言会更新页面的 lang 和标题', () => {
    setLang('zh');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.title).toBe('码班');
    setLang('en');
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('Maban');
  });
});


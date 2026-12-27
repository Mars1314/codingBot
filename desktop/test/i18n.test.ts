import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { getLang, onLangChange, readSavedLang, setLang, tr } from '../src/i18n.js';
import { EN } from '../src/i18nEn.js';

/**
 * 桌面版主进程的界面语言：托盘菜单、对话框、浏览器面板的提示和操作记录。
 * 和网页端一样检查：每条 tr()/N() 都有英文、参数对得上；给用户看的中文都包了 tr()。
 * 日志、演示数据、注入页面的脚本、只给模型看的页面摘要（formatSnapshot）不翻译。
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const SKIP_FILES = new Set(['i18n.ts', 'i18nEn.ts']);
/** 这些函数里的中文本来就不翻译 */
const SKIP_FNS = new Set([
  'seedEmbedTask',
  'runEmbedShot',
  'formatSnapshot',
  'itemLine',
  'diffSnapshots',
  'formatChanges',
  'snapshotScript',
  'locateScript',
  // 操控电脑给模型看的窗口列表、控件列表、变化（帮手程序写的那部分本来就是中文）
  'windowLine',
  'formatWindows',
  'snapshotText',
  'methodNote',
  'formatOutcome',
  // 看文档：给模型看的一句话
  'pagesNote',
]);
const LOG_CALLS = new Set(['log', 'logLine', 'writeLog']);
const LOG_METHODS = new Set(['write', 'warn', 'error', 'info', 'debug', 'log']);

type Node = { type: string; start: number; end: number; [k: string]: unknown };
const { parseAst } = (await import('rolldown/parseAst')) as unknown as { parseAst: (code: string, opts: { lang: 'ts' }) => Node };

function walk(node: unknown, cb: (n: Node, anc: Node[]) => boolean | void, anc: Node[] = []): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const x of node) walk(x, cb, anc);
    return;
  }
  const n = node as Node;
  if (typeof n.type !== 'string') return;
  if (cb(n, anc) === false) return;
  anc.push(n);
  for (const [k, v] of Object.entries(n)) if (k !== 'type' && k !== 'start' && k !== 'end') walk(v, cb, anc);
  anc.pop();
}
const nameOf = (n: Node): string | undefined => ((n.id as Node | undefined)?.name ?? (n.key as Node | undefined)?.name) as string | undefined;
const calleeName = (n: Node): string | null => ((n.callee as Node)?.type === 'Identifier' ? ((n.callee as Node).name as string) : null);

function scan() {
  const messages = new Map<string, string>();
  const untranslated: string[] = [];
  const handled = new Set<Node>();
  for (const name of readdirSync(SRC).filter((f) => f.endsWith('.ts') && !SKIP_FILES.has(f))) {
    const code = readFileSync(path.join(SRC, name), 'utf8');
    const lineOf = (pos: number) => code.slice(0, pos).split('\n').length;
    walk(parseAst(code, { lang: 'ts' }), (n, anc) => {
      if (['FunctionDeclaration', 'VariableDeclarator', 'MethodDefinition', 'Property'].includes(n.type) && SKIP_FNS.has(nameOf(n) ?? '')) return false;
      if (n.type === 'TaggedTemplateExpression') return false;
      if (n.type === 'CallExpression') {
        const c = n.callee as Node;
        if (LOG_CALLS.has(calleeName(n) ?? '') || (c.type === 'MemberExpression' && LOG_METHODS.has((c.property as Node)?.name as string))) return false;
        if (calleeName(n) === 'tr' || calleeName(n) === 'N') {
          // 记下消息；参数里可能还套着 tr()，接着往下走，但原文本身不算漏包
          const first = (n.arguments as Node[])[0];
          if (first?.type === 'Literal' && typeof first.value === 'string') {
            messages.set(first.value, `${name}:${lineOf(n.start)}`);
            handled.add(first);
          }
        }
      }
      // 模块顶层的模板（注入页面的脚本片段）不算
      if (n.type === 'TemplateLiteral' && !anc.some((a) => a.type.includes('Function'))) return false;
      const text = n.type === 'Literal' && typeof n.value === 'string' ? n.value : n.type === 'TemplateElement' ? (n.value as { raw: string }).raw : null;
      if (text && CJK.test(text) && !handled.has(n)) {
        const parent = anc[anc.length - 1];
        const logic = parent?.type === 'BinaryExpression' || (parent?.type === 'Property' && parent.key === n) || (parent?.type === 'CallExpression' && ((parent.callee as Node)?.property as Node)?.name === 'includes');
        if (!logic) untranslated.push(`${name}:${lineOf(n.start)}  ${text.trim().slice(0, 60)}`);
      }
    });
  }
  return { messages, untranslated };
}

const found = scan();
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('桌面版英文译文', () => {
  it('扫描本身没坏', () => {
    expect(found.messages.size).toBeGreaterThan(100);
  });

  it('每条中文原文都有英文，没有用不到的旧译文', () => {
    expect([...found.messages].filter(([m]) => !(m in EN)).map(([m, at]) => `${at}  ${m}`)).toEqual([]);
    expect(Object.keys(EN).filter((k) => !found.messages.has(k))).toEqual([]);
  });

  it('英文里的参数和原文一致', () => {
    const bad: string[] = [];
    for (const [k, v] of Object.entries(EN)) {
      const want = placeholders(k);
      if (typeof v === 'string') {
        if (JSON.stringify(placeholders(v)) !== JSON.stringify(want) || CJK.test(v)) bad.push(`${k} → ${v}`);
      } else {
        for (const count of [1, 2]) {
          const out = v(Object.fromEntries(want.map((p) => [p, count])));
          if (/\{\w+\}|undefined|NaN/.test(out) || CJK.test(out)) bad.push(`${k} (${count}) → ${out}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('给用户看的中文都包了 tr()（日志、演示数据、页面脚本、模型用的页面摘要除外）', () => {
    expect(found.untranslated).toEqual([]);
  });
});

describe('语言切换', () => {
  it('设置文件里的语言：没有文件、没有字段、值不认识都按英文', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'maban-lang-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    expect(readSavedLang(dir)).toBe('en');
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ language: 'zh' }));
    expect(readSavedLang(dir)).toBe('zh');
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ language: 'fr' }));
    expect(readSavedLang(dir)).toBe('en');
    writeFileSync(path.join(dir, 'settings.json'), '{ broken');
    expect(readSavedLang(dir)).toBe('en');
  });

  it('换语言通知订阅者（托盘菜单靠它重建），同一种语言不重复通知', () => {
    setLang('zh');
    const seen: string[] = [];
    const off = onLangChange((l) => seen.push(l));
    setLang('en');
    setLang('en');
    expect(tr('显示主界面')).toBe('Show Maban');
    expect(tr('有 {busy} 个任务正在进行', { busy: 1 })).toBe('1 task is running');
    setLang('zh');
    expect(tr('显示主界面')).toBe('显示主界面');
    off();
    setLang('en');
    expect(seen).toEqual(['en', 'zh']);
    expect(getLang()).toBe('en');
  });
});

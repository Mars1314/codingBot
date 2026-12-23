import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diagnoseError } from '../src/engine/diagnose.js';
import { describeError } from '../src/engine/resilience.js';
import { TaskBusyError } from '../src/engine/taskRunner.js';
import { getLang, setLang, tr } from '../src/i18n.js';
import { EN } from '../src/i18nEn.js';
import { validateSettings } from '../src/storage/settingsStore.js';

/**
 * 服务端给人看的文字（接口报错、设置校验、诊断卡片、重试原因、工单状态）跟着界面语言走。
 * 1) 每条 tr()/N() 的中文原文都有英文、参数对得上、没有用不到的；
 * 2) 这些模块里给人看的中文都包了 tr()。给模型看的提示、工具说明、程序要解析的固定写法不翻译，按函数列在下面。
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

/** 要检查的模块 → 其中只给模型看、不翻译的函数 / 常量 */
const CHECKED: Record<string, string[]> = {
  'api/app.ts': [],
  'storage/settingsStore.ts': [],
  'storage/secretsStore.ts': [],
  'storage/projectStore.ts': [],
  'storage/memoryStore.ts': ['memorySection'],
  'storage/attachmentStore.ts': [],
  'storage/taskStore.ts': [],
  'engine/diagnose.ts': [],
  'engine/resilience.ts': ['RESUME_NUDGE'],
  'engine/modelService.ts': [],
  'engine/gitOps.ts': [],
  'engine/network.ts': [],
  'engine/permissions.ts': ['denyReason'],
  'engine/fileCoord.ts': ['reason', 'names'],
  'engine/workerGuard.ts': [],
  'engine/attachmentPayload.ts': ['attachmentPayload'],
  'engine/workspace.ts': [],
  'engine/scheduler.ts': [],
  'lock.ts': [],
  'paths.ts': [],
  'engine/taskRunner.ts': [
    'THINKING_RETRY_NUDGE',
    'promptSupervisor',
    'writeSessionNote',
    'nudge',
    'deliveryGate',
    'secretGuard',
    'alignPlanTo',
    'planNote',
    'externalDispatch',
    'externalRunCheck',
    'externalFinish',
    // 给模型的返工提示、给「继续」用的进度摘要
    'enforceReviewModelText',
    'ensureSessionProgress',
  ],
};
/** 按行放过的：给模型的文字刚好写在给人看的函数里 */
const MODEL_LINES = ['上一次审查判定的不达标项', "'（失败）'", '【协调提示】', "reason: '任务已中止'"];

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
const nameOf = (n: Node) => ((n.id as Node | undefined)?.name ?? (n.key as Node | undefined)?.name) as string | undefined;
const calleeName = (n: Node) => ((n.callee as Node)?.type === 'Identifier' ? ((n.callee as Node).name as string) : null);
const LOGIC = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'match', 'test', 'replace', 'split', 'has', 'get']);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (name.endsWith('.ts') && !['i18n.ts', 'i18nEn.ts'].includes(name)) out.push(p);
  }
  return out;
}

function scan() {
  const messages = new Map<string, string>();
  const untranslated: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).replace(/\\/g, '/');
    const code = readFileSync(file, 'utf8');
    if (!code.includes('tr(') && !(rel in CHECKED)) continue;
    const skip = new Set(CHECKED[rel] ?? []);
    const checked = rel in CHECKED;
    const lines = code.split('\n');
    const lineOf = (pos: number) => code.slice(0, pos).split('\n').length;
    const handled = new Set<Node>();
    walk(parseAst(code, { lang: 'ts' }), (n, anc) => {
      if (n.type === 'CallExpression' && (calleeName(n) === 'tr' || calleeName(n) === 'N')) {
        const first = (n.arguments as Node[])[0];
        if (first?.type === 'Literal' && typeof first.value === 'string') {
          messages.set(first.value, `${rel}:${lineOf(n.start)}`);
          handled.add(first);
        }
        return;
      }
      if (!checked) return;
      // 只给模型看的函数、日志调用：里面的中文不算漏包（其中的 tr() 照样在上面记下）
      if (anc.some((a) => ['FunctionDeclaration', 'VariableDeclarator', 'MethodDefinition'].includes(a.type) && skip.has(nameOf(a) ?? ''))) return;
      const logCall = (a: Node) =>
        a.type === 'CallExpression' &&
        (a.callee as Node)?.type === 'MemberExpression' &&
        ['log', 'error', 'warn', 'info', 'debug', 'write'].includes((((a.callee as Node).property as Node)?.name as string) ?? '');
      if (anc.some(logCall)) return;
      const text = n.type === 'Literal' && typeof n.value === 'string' ? n.value : n.type === 'TemplateElement' ? (n.value as { raw: string }).raw : null;
      if (!text || !CJK.test(text) || handled.has(n)) return;
      const parent = anc[anc.length - 1];
      if (anc.some((a) => a.type.startsWith('TS'))) return;
      if (parent?.type === 'BinaryExpression' || (parent?.type === 'Property' && parent.key === n)) return;
      if (parent?.type === 'CallExpression' && LOGIC.has(((parent.callee as Node)?.property as Node)?.name as string)) return;
      const line = lines[lineOf(n.start) - 1] ?? '';
      if (MODEL_LINES.some((m) => line.includes(m))) return;
      untranslated.push(`${rel}:${lineOf(n.start)}  ${text.trim().slice(0, 60)}`);
    });
  }
  return { messages, untranslated };
}

const found = scan();
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('服务端英文译文', () => {
  it('扫描本身没坏', () => {
    expect(found.messages.size).toBeGreaterThan(200);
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

  it('给人看的中文都包了 tr()（给模型的提示按函数放过）', () => {
    expect(found.untranslated).toEqual([]);
  });
});

describe('跟着界面语言输出', () => {
  it('诊断卡片、重试原因按当前语言写', () => {
    setLang('en');
    const d = diagnoseError('429 {"type":"error","error":{"message":"usage limit reached (monthly, resets in 16d)"}}');
    expect(d.title).toBe('The model quota is used up');
    expect(d.advice.join(' ')).toMatch(/Top up/);
    expect(describeError('HTTP 503 Service Unavailable')).toBe('Upstream service error (5xx)');
    setLang('zh');
    expect(diagnoseError('HTTP 401 Unauthorized').title).toBe('模型服务不认这把 API Key（401）');
  });

  it('设置校验的报错按当前语言写', () => {
    setLang('en');
    expect(() => validateSettings({ language: 'fr' })).toThrow('The interface language must be one of en, zh (en = English, zh = Chinese)');
    expect(() => validateSettings({ maxConcurrentTasks: 99 })).toThrow('maxConcurrentTasks must be a whole number from 1 to 16');
    setLang('zh');
    expect(() => validateSettings({ language: 'fr' })).toThrow('界面语言必须是 en、zh 之一');
  });

  it('设置里的语言：缺省英文，只认 en / zh', () => {
    expect(validateSettings({}).language).toBe('en');
    expect(validateSettings({ language: 'zh' }).language).toBe('zh');
  });

  it('「任务在排队」不再靠中文字面量判断，换成英文也还是 409 那一类错误', () => {
    setLang('en');
    const e = new TaskBusyError(tr('任务正在排队或启动，暂时不能发送消息'));
    expect(e).toBeInstanceOf(TaskBusyError);
    expect(e.message).toBe("The task is queued or starting; messages can't be sent yet");
    expect(new TaskBusyError().message).toBe('The task is running; wait for it to finish or stop it first');
  });

  it('setLang 只认 en / zh', () => {
    setLang('zh');
    setLang('fr');
    expect(getLang()).toBe('zh');
  });
});

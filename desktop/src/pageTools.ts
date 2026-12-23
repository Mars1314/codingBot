
import { tr } from './i18n.js';// 会话浏览器的页面操作：注入页面的脚本、按键映射、给模型看的页面摘要。
// 全是纯函数，不依赖 electron，便于单元测试。脚本在隔离环境（isolated world）里跑：
// 和页面共用 DOM，但页面自己的 JS 看不到也改不了这里存的元素编号。

/** 模型能做的浏览器动作 */
export const BROWSER_ACTIONS = [
  'open',
  'snapshot',
  'click',
  'type',
  'select',
  'press',
  'scroll',
  'wait',
  'screenshot',
  'back',
  'forward',
  'reload',
] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export function isBrowserAction(v: unknown): v is BrowserAction {
  return typeof v === 'string' && (BROWSER_ACTIONS as readonly string[]).includes(v);
}

/** 发起浏览器操作的人 */
export interface Actor {
  scope: 'supervisor' | 'worker';
  runId?: string;
  /** 界面上显示的名字，例如「工人·改登录页」 */
  label?: string;
}

/** 标签页归属：班头一个，每个工人一个 */
export function ownerKey(actor: Actor): string {
  return actor.scope === 'worker' && actor.runId ? `worker:${actor.runId}` : 'supervisor';
}

/** 定位一个元素：优先用页面摘要里的编号，其次 CSS 选择器，最后按看得见的文字找 */
export interface Target {
  ref?: number;
  selector?: string;
  label?: string;
}

export function readTarget(o: Record<string, unknown>): Target | null {
  const ref = typeof o.ref === 'number' ? o.ref : typeof o.ref === 'string' && /^\d+$/.test(o.ref) ? Number(o.ref) : undefined;
  const selector = typeof o.selector === 'string' && o.selector.trim() ? o.selector.trim().slice(0, 500) : undefined;
  const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim().slice(0, 200) : undefined;
  if (ref === undefined && !selector && !label) return null;
  return { ...(ref !== undefined ? { ref } : {}), ...(selector ? { selector } : {}), ...(label ? { label } : {}) };
}

export function describeTarget(t: Target): string {
  if (t.ref !== undefined) return `[${t.ref}]`;
  if (t.selector) return tr('选择器 {selector}', { selector: t.selector });
  return tr('「{label}」', { label: t.label });
}

// ------------------------------------------------------------------ 注入脚本
// 所有脚本共享 globalThis.__maban（隔离环境里的全局对象，换页面后自动清空）。

const PRELUDE = String.raw`
const S = globalThis.__maban || (globalThis.__maban = { next: 1, ids: new WeakMap(), els: new Map(), mut: 0, observing: false });
if (!S.observing && document.documentElement) {
  S.observing = true;
  new MutationObserver(() => { S.mut += 1; }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
}
const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const INTERACTIVE = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=option], [role=switch], [role=combobox], [role=textbox], [role=searchbox], [role=slider], [role=treeitem], [contenteditable=""], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])';
const visible = (el) => {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const s = getComputedStyle(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
};
const roleOf = (el) => {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio' || t === 'range' || t === 'file' || t === 'color') return t === 'range' ? 'slider' : t;
    if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
    if (t === 'search') return 'searchbox';
    return 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  return 'clickable';
};
const nameOf = (el) => {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return clean(aria, 80);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const t = by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.innerText || n.textContent : ''; }).join(' ');
    if (t.trim()) return clean(t, 80);
  }
  if (el.labels && el.labels.length) {
    const t = Array.from(el.labels).map((l) => l.innerText || l.textContent || '').join(' ');
    if (t.trim()) return clean(t, 80);
  }
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' && /^(submit|button|reset)$/i.test(el.type || '')) return clean(el.value, 80);
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
    const t = el.innerText || el.textContent || '';
    if (t.trim()) return clean(t, 80);
  }
  const alt = el.getAttribute('alt') || (el.querySelector && el.querySelector('img[alt]') ? el.querySelector('img[alt]').getAttribute('alt') : '');
  if (alt && alt.trim()) return clean(alt, 80);
  return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '', 80);
};
const refOf = (el) => {
  let id = S.ids.get(el);
  if (!id) { id = S.next++; S.ids.set(el, id); }
  S.els.set(id, new WeakRef(el));
  return id;
};
const describe = (el) => {
  if (!el || el === document.body || el === document.documentElement) return '';
  const n = nameOf(el);
  return roleOf(el) + (n ? ' "' + n.slice(0, 40) + '"' : '') + (el.id ? ' #' + el.id : '');
};
const findByLabel = (label) => {
  const want = label.toLowerCase();
  let best = null;
  let bestScore = 0;
  const consider = (el, base) => {
    if (!visible(el)) return;
    const n = nameOf(el).toLowerCase();
    if (!n) return;
    let score = 0;
    if (n === want) score = 3;
    else if (n.startsWith(want)) score = 2;
    else if (n.includes(want)) score = 1;
    if (!score) return;
    score += base;
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight) score += 0.5;
    if (score > bestScore) { best = el; bestScore = score; }
  };
  for (const el of document.querySelectorAll(INTERACTIVE)) consider(el, 1);
  if (best) return best;
  // 退一步：页面上文字完全等于 label 的最内层元素（用 addEventListener 绑点击的 div 也能找到）
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 0) continue;
    const t = clean(el.innerText || el.textContent || '', 120).toLowerCase();
    if (t === want && visible(el)) return el;
  }
  return null;
};
const resolve = (t) => {
  if (t.ref != null) {
    const w = S.els.get(Number(t.ref));
    const el = w && w.deref();
    if (!el || !el.isConnected) return { error: 'stale' };
    return { el };
  }
  if (t.selector) {
    let el = null;
    try { el = document.querySelector(t.selector); } catch (e) { return { error: 'bad-selector', detail: String(e && e.message || e) }; }
    return el ? { el } : { error: 'not-found' };
  }
  if (t.label) {
    const el = findByLabel(t.label);
    return el ? { el } : { error: 'not-found' };
  }
  return { error: 'no-target' };
};
`;

/** 读页面：可操作的元素（带编号）、滚动位置、正文摘录 */
export function snapshotScript(opts: { maxItems?: number; maxText?: number } = {}): string {
  const maxItems = Math.max(10, Math.min(400, opts.maxItems ?? 120));
  const maxText = Math.max(200, Math.min(20000, opts.maxText ?? 2500));
  return `(() => {${PRELUDE}
  for (const [id, w] of S.els) { const el = w.deref(); if (!el || !el.isConnected) S.els.delete(id); }
  const vw = innerWidth, vh = innerHeight;
  const inView = [];
  const offView = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    if (seen.has(el) || el.closest('[aria-hidden="true"]') || !visible(el)) continue;
    // 可点元素套着可点元素（a 里的 span[role=button]）只报外层，除非里层有自己的名字
    const parent = el.parentElement && el.parentElement.closest(INTERACTIVE);
    if (parent && seen.has(parent) && nameOf(el) === nameOf(parent)) continue;
    seen.add(el);
    const r = el.getBoundingClientRect();
    const role = roleOf(el);
    const item = { ref: refOf(el), role, name: nameOf(el) };
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') item.checked = !!el.checked;
      else if (type === 'password') item.value = el.value ? '••••' : '';
      else item.value = clean(el.value, 60);
      const ph = el.getAttribute('placeholder');
      if (ph && ph !== item.name) item.placeholder = clean(ph, 40);
    } else if (tag === 'select') {
      const opt = el.options[el.selectedIndex];
      item.value = opt ? clean(opt.text, 40) : '';
      item.options = Array.from(el.options).slice(0, 12).map((o) => clean(o.text, 30));
    } else if (el.getAttribute('aria-checked')) {
      item.checked = el.getAttribute('aria-checked') === 'true';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (tag === 'a') item.href = clean(el.getAttribute('href'), 80);
    const onScreen = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    (onScreen ? inView : offView).push(item);
  }
  const total = inView.length + offView.length;
  const items = inView.concat(offView.map((i) => Object.assign(i, { off: true }))).slice(0, ${maxItems});
  const body = document.body ? document.body.innerText || '' : '';
  const se = document.scrollingElement || document.documentElement;
  const active = document.activeElement;
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { y: Math.round(se ? se.scrollTop : 0), height: Math.round(se ? se.scrollHeight : 0) },
    items,
    total,
    text: body.replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${maxText}),
    focused: active && active !== document.body ? describe(active) : '',
  };
})()`;
}

/** 找到要操作的元素、滚到视口中间，返回中心点坐标和挡在上面的元素 */
export function locateScript(t: Target): string {
  return `((t) => {${PRELUDE}
  const got = resolve(t);
  if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
  const el = got.el;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1 || !visible(el)) return { ok: false, error: 'invisible', desc: describe(el), ref: refOf(el) };
  const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2));
  const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 2));
  const top = document.elementFromPoint(x, y);
  let occludedBy = '';
  if (top && top !== el && !el.contains(top) && !top.contains(el)) {
    // 点 label 等于点它关联的输入框，不算被挡
    const lab = top.closest && top.closest('label');
    if (!(lab && el.labels && Array.from(el.labels).includes(lab))) occludedBy = describe(top) || top.tagName.toLowerCase();
  }
  return { ok: true, x, y, desc: describe(el), ref: refOf(el), disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'), occludedBy };
})(${JSON.stringify(t)})`;
}

/** 聚焦输入目标；clear 时先选中已有内容（随后插入的文字会替换掉它） */
export function focusScript(t: Target | null, clear: boolean): string {
  return `((t, clear) => {${PRELUDE}
  let el = null;
  if (t) {
    const got = resolve(t);
    if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
    el = got.el;
    if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus({ preventScroll: false });
  } else {
    el = document.activeElement;
  }
  if (!el || el === document.body) return { ok: false, error: 'no-focus' };
  const tag = el.tagName.toLowerCase();
  const editable = tag === 'input' || tag === 'textarea' || el.isContentEditable;
  if (!editable) return { ok: false, error: 'not-editable', desc: describe(el) };
  if (el.readOnly || el.disabled) return { ok: false, error: 'readonly', desc: describe(el) };
  if (clear) {
    if (tag === 'input' || tag === 'textarea') {
      try { el.select(); } catch (e) { el.setSelectionRange && el.setSelectionRange(0, String(el.value || '').length); }
    } else {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  return { ok: true, desc: describe(el), ref: refOf(el), hadText: tag === 'input' || tag === 'textarea' ? String(el.value || '').length > 0 : (el.innerText || '').trim().length > 0 };
})(${JSON.stringify(t)}, ${clear ? 'true' : 'false'})`;
}

/** 输入框里现在是什么（输入后回读，确认真的填进去了） */
export function valueScript(): string {
  return `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return '';
  if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') return el.value ? '••••' : '';
  const v = 'value' in el ? el.value : el.innerText;
  return String(v == null ? '' : v).slice(0, 200);
})()`;
}

/** 下拉框选一项：按选项文字或 value 匹配，触发 input / change 事件 */
export function selectScript(t: Target, value: string): string {
  return `((t, value) => {${PRELUDE}
  const got = resolve(t);
  if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
  const el = got.el;
  if (el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'not-select', desc: describe(el) };
  const want = value.trim().toLowerCase();
  const opts = Array.from(el.options);
  const hit = opts.find((o) => o.value.toLowerCase() === want || clean(o.text, 200).toLowerCase() === want)
    || opts.find((o) => clean(o.text, 200).toLowerCase().includes(want));
  if (!hit) return { ok: false, error: 'no-option', options: opts.slice(0, 20).map((o) => clean(o.text, 30)) };
  el.value = hit.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, desc: describe(el), chosen: clean(hit.text, 60) };
})(${JSON.stringify(t)}, ${JSON.stringify(value)})`;
}

/** 页面上闪一下点击位置，让用户看见模型点了哪里（不拦截鼠标，0.6 秒后自己消失） */
export function clickMarkScript(x: number, y: number): string {
  const cx = Math.round(x);
  const cy = Math.round(y);
  return `(() => {
  const d = document.createElement('div');
  d.setAttribute('data-maban-mark', '');
  d.style.cssText = 'position:fixed;left:${cx - 14}px;top:${cy - 14}px;width:28px;height:28px;border-radius:50%;border:2px solid #54dfc3;background:rgba(84,223,195,.28);box-shadow:0 0 0 4px rgba(84,223,195,.18);pointer-events:none;z-index:2147483647;transition:transform .5s ease-out,opacity .5s ease-out;';
  (document.body || document.documentElement).appendChild(d);
  requestAnimationFrame(() => requestAnimationFrame(() => { d.style.transform = 'scale(1.9)'; d.style.opacity = '0'; }));
  setTimeout(() => d.remove(), 650);
  return true;
})()`;
}

/** 截图前去掉点击标记，免得把它拍进去 */
export const CLEAR_MARKS_SCRIPT = `(() => { document.querySelectorAll('[data-maban-mark]').forEach((n) => n.remove()); return true; })()`;

/** DOM 变动计数：用来判断页面是不是安静下来了 */
export const MUTATION_COUNT_SCRIPT = `(() => {${PRELUDE}
  return S.mut;
})()`;

/** 等某段文字或某个元素出现 */
export function probeScript(cond: { text?: string; selector?: string }): string {
  return `((c) => {${PRELUDE}
  if (c.text) return !!document.body && (document.body.innerText || '').includes(c.text);
  if (c.selector) {
    let el = null;
    try { el = document.querySelector(c.selector); } catch (e) { return 'bad-selector'; }
    return !!el && visible(el);
  }
  return false;
})(${JSON.stringify(cond)})`;
}

/** 滚动后的位置 */
export const SCROLL_POS_SCRIPT = `(() => { const se = document.scrollingElement || document.documentElement; return { y: Math.round(se ? se.scrollTop : 0), height: Math.round(se ? se.scrollHeight : 0), vh: innerHeight }; })()`;

// ------------------------------------------------------------------ 按键

export interface KeyEventParams {
  type: 'keyDown' | 'rawKeyDown' | 'keyUp' | 'char';
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  unmodifiedText?: string;
}

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pgup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  pgdn: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const MODIFIERS: Record<string, { bit: number; def: KeyDef }> = {
  alt: { bit: 1, def: { key: 'Alt', code: 'AltLeft', keyCode: 18 } },
  option: { bit: 1, def: { key: 'Alt', code: 'AltLeft', keyCode: 18 } },
  control: { bit: 2, def: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  ctrl: { bit: 2, def: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  meta: { bit: 4, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  cmd: { bit: 4, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  command: { bit: 4, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  shift: { bit: 8, def: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
};

function charKey(ch: string, shift: boolean): KeyDef | null {
  if (/^[a-z]$/i.test(ch)) {
    const upper = ch.toUpperCase();
    const key = shift ? upper : ch.toLowerCase();
    return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key };
  }
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  const punct: Record<string, [string, number]> = {
    '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
    ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191],
    '\\': ['Backslash', 220], '`': ['Backquote', 192],
  };
  const p = punct[ch];
  if (p) return { key: ch, code: p[0], keyCode: p[1], text: ch };
  return null;
}

/**
 * 把「Enter」「Control+A」「Shift+Tab」这样的按键描述展开成 CDP 的按键事件序列。
 * 认不出来时抛错，错误文字直接给模型看。
 */
export function keyEvents(spec: string): KeyEventParams[] {
  const raw = String(spec ?? '').trim();
  if (!raw) throw new Error(tr('key 不能为空，例如 Enter、Tab、Escape、Control+A'));
  const parts = raw === '+' ? ['+'] : raw.split('+').map((s) => s.trim()).filter(Boolean);
  const mods: Array<{ bit: number; def: KeyDef }> = [];
  for (const p of parts.slice(0, -1)) {
    const m = MODIFIERS[p.toLowerCase()];
    if (!m) throw new Error(tr('不认识的修饰键「{p}」，可用 Control / Shift / Alt / Meta', { p }));
    mods.push(m);
  }
  const last = parts[parts.length - 1] ?? '';
  const shift = mods.some((m) => m.bit === 8);
  const named = NAMED[last.toLowerCase()];
  const def = named ?? (last.length === 1 ? charKey(last, shift) : null);
  if (!def) throw new Error(tr('不认识的按键「{last}」，可用 Enter、Tab、Escape、Backspace、Delete、方向键、Home、End、PageUp、PageDown、F1~F12 或单个字母数字', { last }));
  const modifiers = mods.reduce((n, m) => n | m.bit, 0);
  const ev = (type: KeyEventParams['type'], d: KeyDef, mask: number, text?: string): KeyEventParams => ({
    type,
    key: d.key,
    code: d.code,
    windowsVirtualKeyCode: d.keyCode,
    nativeVirtualKeyCode: d.keyCode,
    modifiers: mask,
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  });
  const out: KeyEventParams[] = [];
  let mask = 0;
  for (const m of mods) {
    mask |= m.bit;
    out.push(ev('rawKeyDown', m.def, mask));
  }
  // 带 Ctrl / Alt / Meta 的组合键不产生字符输入，只发原始按键
  const printable = def.text !== undefined && (modifiers & (1 | 2 | 4)) === 0;
  out.push(printable ? ev('keyDown', def, modifiers, def.text) : ev('rawKeyDown', def, modifiers));
  out.push(ev('keyUp', def, modifiers));
  for (const m of [...mods].reverse()) {
    mask &= ~m.bit;
    out.push(ev('keyUp', m.def, mask));
  }
  return out;
}

// ------------------------------------------------------------------ 给模型看的页面摘要

export interface SnapshotItem {
  ref: number;
  role: string;
  name: string;
  value?: string;
  placeholder?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  options?: string[];
  off?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { y: number; height: number };
  items: SnapshotItem[];
  total: number;
  text: string;
  focused: string;
}

export function isPageSnapshot(v: unknown): v is PageSnapshot {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.url === 'string' && Array.isArray(o.items) && !!o.viewport && typeof o.viewport === 'object';
}

const q = (s: string) => `"${s.replace(/"/g, "'")}"`;

function itemLine(i: SnapshotItem): string {
  const bits = [`[${i.ref}] ${i.role}`];
  if (i.name) bits.push(q(i.name));
  if (i.value !== undefined && i.role !== 'button') bits.push(`value=${q(i.value)}`);
  if (i.placeholder) bits.push(`placeholder=${q(i.placeholder)}`);
  if (i.checked !== undefined) bits.push(i.checked ? 'checked' : 'unchecked');
  if (i.options && i.options.length) bits.push(`options=${i.options.map((o) => q(o)).join('/')}`);
  if (i.href && i.role === 'link') bits.push(`→ ${i.href}`);
  if (i.disabled) bits.push('disabled');
  return bits.join(' ');
}

/** 页面摘要：模型据此决定下一步点哪个编号。元素按「视口内 → 视口外」排，太多时截断并说明。 */
export function formatSnapshot(s: PageSnapshot, opts: { maxText?: number } = {}): string {
  const lines: string[] = [];
  lines.push(`页面：${s.title || '（无标题）'}`);
  lines.push(`地址：${s.url}`);
  const scrollable = s.scroll.height > s.viewport.height + 4;
  lines.push(
    `视口：${s.viewport.width}×${s.viewport.height}` +
      (scrollable ? `，已滚到 ${s.scroll.y}/${Math.max(0, s.scroll.height - s.viewport.height)}（页面总高 ${s.scroll.height}）` : '，页面不需要滚动'),
  );
  if (s.focused) lines.push(`焦点在：${s.focused}`);
  const inView = s.items.filter((i) => !i.off);
  const offView = s.items.filter((i) => i.off);
  if (s.items.length === 0) {
    lines.push('可操作元素：没有找到（页面可能还在加载，或者是纯文字页面）');
  } else {
    lines.push('可操作元素（用 ref 编号点击 / 输入）：');
    for (const i of inView) lines.push(itemLine(i));
    if (offView.length) {
      lines.push('视口外（要先滚动或直接用编号操作，会自动滚过去）：');
      for (const i of offView) lines.push(itemLine(i));
    }
    const hidden = s.total - s.items.length;
    if (hidden > 0) lines.push(`…还有 ${hidden} 个元素没列出，滚动后再 snapshot，或用 label / selector 定位`);
  }
  const maxText = opts.maxText ?? 1500;
  const text = s.text.length > maxText ? `${s.text.slice(0, maxText)}…` : s.text;
  if (text) lines.push('正文摘录：', text);
  return lines.join('\n');
}

/** 定位失败时给模型看的话 */
export function locateError(code: unknown, target: Target, detail?: unknown): string {
  const where = describeTarget(target);
  switch (code) {
    case 'stale':
      return tr('{where} 已经失效（页面变了或换了页面）。先用 action=snapshot 重新读一遍页面，再用新的编号。', { where });
    case 'not-found':
      return tr('页面上找不到 {where}。先用 action=snapshot 看看现在有哪些元素。', { where });
    case 'bad-selector':
      return tr('选择器写法不对：{p}', { p: String(detail ?? '') });
    case 'invisible':
      return tr('{where} 现在看不见（尺寸为 0 或被隐藏），点不了。', { where });
    case 'not-editable':
      return tr('{where} 不是输入框，没法输入文字。', { where });
    case 'readonly':
      return tr('{where} 是只读或禁用的输入框。', { where });
    case 'no-focus':
      return tr('当前没有聚焦的输入框：请用 ref / label / selector 指定要输入的元素。');
    case 'not-select':
      return tr('{where} 不是下拉框（select），请用 click 打开自定义下拉菜单再点选项。', { where });
    case 'no-target':
      return tr('没有指定要操作的元素：传 ref（snapshot 里的编号）、label（看得见的文字）或 selector 其中一个。');
    default:
      return tr('操作 {where} 失败：{p}', { where, p: String(code ?? tr('未知原因')) });
  }
}

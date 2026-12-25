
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
  'upload',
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
const styleOf = (el) => ((el.ownerDocument && el.ownerDocument.defaultView) || window).getComputedStyle(el);
const visible = (el) => {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const s = styleOf(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
};
const isMark = (el) => !!(el && el.closest && el.closest('[data-maban-mark]'));
const frameOf = (doc) => { try { return doc && doc.defaultView ? doc.defaultView.frameElement : null; } catch (e) { return null; } };
const frameDoc = (el) => { try { return el.contentDocument || null; } catch (e) { return null; } };
/** iframe 内容区的左上角在主视口里的位置（套了几层就一层层加上去） */
const frameOffset = (frame) => {
  let x = 0, y = 0, f = frame;
  for (let i = 0; f && i < 10; i++) {
    const r = f.getBoundingClientRect();
    const cs = styleOf(f);
    x += r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0);
    y += r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0);
    f = frameOf(f.ownerDocument);
  }
  return { x, y };
};
const offsetOf = (el) => { const f = frameOf(el.ownerDocument); return f ? frameOffset(f) : { x: 0, y: 0 }; };
/** b 是不是在 a 里面：穿过 shadow root 和同源 iframe */
const within = (a, b) => {
  for (let n = b, i = 0; n && i < 80; i++) {
    if (n === a) return true;
    n = n.parentNode || n.host || (n.nodeType === 9 ? frameOf(n) : null);
  }
  return false;
};
/** 主页面、同源 iframe 的文档、打开的 shadow root（最多套 6 层） */
const allRoots = () => {
  const out = [document];
  const walk = (root, depth) => {
    if (depth > 6) return;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot && !isMark(el)) { out.push(el.shadowRoot); walk(el.shadowRoot, depth + 1); }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') { const d = frameDoc(el); if (d && d.documentElement) { out.push(d); walk(d, depth + 1); } }
    }
  };
  walk(document, 0);
  return out;
};
/** 真正有焦点的元素：钻进 shadow root 和同源 iframe */
const deepActive = () => {
  let a = document.activeElement;
  for (let i = 0; i < 10 && a; i++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
      const d = frameDoc(a);
      if (d && d.activeElement && d.activeElement !== d.body) { a = d.activeElement; continue; }
    }
    break;
  }
  return a;
};
/** 主视口坐标上最上面的元素：钻进 shadow root 和同源 iframe */
const deepElementFromPoint = (x, y) => {
  let el = document.elementFromPoint(x, y), ox = 0, oy = 0;
  for (let i = 0; i < 10 && el; i++) {
    if (el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x - ox, y - oy); if (inner && inner !== el) { el = inner; continue; } }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      const d = frameDoc(el);
      if (d) { const o = frameOffset(el); const inner = d.elementFromPoint(x - o.x, y - o.y); if (inner) { ox = o.x; oy = o.y; el = inner; continue; } }
    }
    break;
  }
  return el;
};
const roleOf = (el) => {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a' && el.hasAttribute('href')) return 'link';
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
    const doc = el.ownerDocument || document;
    const t = by.split(/\s+/).map((id) => { const n = doc.getElementById(id); return n ? n.innerText || n.textContent : ''; }).join(' ');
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
/** 「×」「+」这种看不出是谁的按钮：带上旁边的文字，例如 "× · excel"。「原创」「OK」「12」本身就有意思，不加 */
const withContext = (el, n) => {
  if (n.length > 2 || /[\p{L}\p{N}]{2,}/u.test(n) || /^\d+$/.test(n)) return n;
  let p = el.parentElement;
  for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
    const t = clean(clean(p.innerText || p.textContent || '', 60).split(n).join(' '), 30);
    if (t) return (n || '图标') + ' · ' + t;
  }
  return n;
};
const refOf = (el) => {
  let id = S.ids.get(el);
  if (!id) { id = S.next++; S.ids.set(el, id); }
  // 已经登记过就不再新建 WeakRef：大页面上每次读页面都给几千个元素新建一遍，垃圾回收会卡好几秒
  if (!S.els.has(id)) S.els.set(id, new WeakRef(el));
  return id;
};
const describe = (el) => {
  if (!el || el === document.body || el === document.documentElement) return '';
  const n = nameOf(el);
  return roleOf(el) + (n ? ' "' + n.slice(0, 40) + '"' : '') + (el.id ? ' #' + el.id : '');
};
/** 手形光标的最外层：网站用 div / span 加脚本做的按钮、标签、× 都是这样 */
const pointerRoot = (el) => {
  if (styleOf(el).cursor !== 'pointer') return false;
  const p = el.parentElement;
  return !p || styleOf(p).cursor !== 'pointer';
};
const findByLabel = (label) => {
  const want = label.toLowerCase();
  let best = null;
  let bestScore = 0;
  const consider = (el, base) => {
    if (isMark(el) || !visible(el)) return;
    const n = nameOf(el).toLowerCase();
    if (!n) return;
    let score = 0;
    if (n === want) score = 3;
    else if (n.startsWith(want)) score = 2;
    else if (n.includes(want)) score = 1;
    if (!score) return;
    score += base;
    const r = el.getBoundingClientRect();
    const o = offsetOf(el);
    if (r.bottom + o.y > 0 && r.top + o.y < innerHeight) score += 0.5;
    if (score > bestScore) { best = el; bestScore = score; }
  };
  const roots = allRoots();
  for (const root of roots) for (const el of root.querySelectorAll(INTERACTIVE)) consider(el, 1);
  if (best) return best;
  // 手形光标的元素（用 addEventListener 绑点击的 div / span）
  for (const root of roots) for (const el of root.querySelectorAll('*')) if (!el.matches(INTERACTIVE) && pointerRoot(el)) consider(el, 0.5);
  if (best) return best;
  // 退一步：文字完全等于 label 的最内层元素
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (el.children.length > 0 || isMark(el)) continue;
      const t = clean(el.innerText || el.textContent || '', 120).toLowerCase();
      if (t === want && visible(el)) return el;
    }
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
    for (const root of allRoots()) {
      let el = null;
      try { el = root.querySelector(t.selector); } catch (e) { return { error: 'bad-selector', detail: String(e && e.message || e) }; }
      if (el) return { el };
    }
    return { error: 'not-found' };
  }
  if (t.label) {
    const el = findByLabel(t.label);
    return el ? { el } : { error: 'not-found' };
  }
  return { error: 'no-target' };
};
`;

/** 读页面：可操作的元素（带编号，含手形光标的自制控件、同源 iframe 和 shadow DOM 里的）、弹窗、提示、视口里的文字 */
export function snapshotScript(opts: { maxItems?: number; maxText?: number } = {}): string {
  const maxItems = Math.max(10, Math.min(400, opts.maxItems ?? 120));
  const maxText = Math.max(200, Math.min(20000, opts.maxText ?? 2500));
  return `(() => {${PRELUDE}
  for (const [id, w] of S.els) { const el = w.deref(); if (!el || !el.isConnected) S.els.delete(id); }
  const vw = innerWidth, vh = innerHeight;
  const area = (r) => Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
  const found = [];
  const seen = new Set();
  const fixed = [];
  const frames = [];
  const textRoots = [];
  let scanned = 0;
  const scan = (root, off, frameName, depth) => {
    if (depth > 6) return;
    textRoots.push({ root, off });
    for (const el of root.querySelectorAll('*')) {
      if (++scanned > 60000) return;
      if (el.ownerSVGElement || el.hasAttribute('data-maban-mark')) continue;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'HEAD' || tag === 'META' || tag === 'LINK') continue;
      if (el.shadowRoot) scan(el.shadowRoot, off, frameName, depth + 1);
      if (tag === 'IFRAME' || tag === 'FRAME') {
        if (!visible(el)) continue;
        const d = frameDoc(el);
        if (d && d.documentElement) scan(d, frameOffset(el), clean(el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('src') || 'iframe', 40), depth + 1);
        else frames.push(clean(el.getAttribute('src') || el.getAttribute('title') || 'iframe', 80));
        continue;
      }
      const interactive = el.matches(INTERACTIVE);
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const top = r.top + off.y, left = r.left + off.x;
      // 视口附近（上下各多看半屏）才算样式：整页每个元素都算太慢。远处的可操作元素只看有没有尺寸；
      // 手形光标的自制控件、fixed 浮层只在视口附近找
      const near = top < vh * 1.5 && top + r.height > -vh * 0.5 && left < vw * 1.5 && left + r.width > -vw * 0.5;
      if (!interactive && !near) continue;
      let pointer = false;
      if (near) {
        const cs = styleOf(el);
        if (root === document && cs.position === 'fixed') fixed.push(el);
        if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        if (!interactive) {
          if (cs.cursor !== 'pointer') continue;
          const p = el.parentElement;
          if (p && styleOf(p).cursor === 'pointer') continue;
          pointer = true;
        }
      }
      if (seen.has(el) || el.closest('[aria-hidden="true"]')) continue;
      if (pointer) {
        // 手形的大块容器、里面已经有正经按钮 / 链接的，不单列
        if (el.querySelector(INTERACTIVE)) continue;
        if (r.width * r.height > vw * vh * 0.6) continue;
        if (!clean(nameOf(el), 2) && !el.querySelector('svg,img,i')) continue;
      }
      // 可点元素套着可点元素（a 里的 span[role=button]）只报外层，除非里层有自己的名字
      const parent = el.parentElement && el.parentElement.closest(INTERACTIVE);
      if (parent && seen.has(parent) && nameOf(el) === nameOf(parent)) continue;
      seen.add(el);
      // 先只记下元素和位置；名字、状态、编号等排完序、截断以后只给列出来的那些算（大页面上能省掉几千次）
      const onScreen = top + r.height > 0 && left + r.width > 0 && top < vh && left < vw;
      found.push({ el, off: !onScreen, frameName });
    }
  };
  const buildItem = (f) => {
    const el = f.el;
    const item = { ref: refOf(el), role: roleOf(el), name: withContext(el, nameOf(el)) };
    const ltag = el.tagName.toLowerCase();
    if (ltag === 'input' || ltag === 'textarea') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') item.checked = !!el.checked;
      else if (type === 'password') item.value = el.value ? '••••' : '';
      else item.value = clean(el.value, 60);
      const ph = el.getAttribute('placeholder');
      if (ph && ph !== item.name) item.placeholder = clean(ph, 40);
    } else if (ltag === 'select') {
      const opt = el.options[el.selectedIndex];
      item.value = opt ? clean(opt.text, 40) : '';
      item.options = Array.from(el.options).slice(0, 12).map((o) => clean(o.text, 30));
    } else if (el.getAttribute('aria-checked')) {
      item.checked = el.getAttribute('aria-checked') === 'true';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (ltag === 'a' && el.hasAttribute('href')) item.href = clean(el.getAttribute('href'), 80);
    if (f.frameName) item.frame = f.frameName;
    if (f.off) item.off = true;
    if (f.layer !== undefined) item.layer = f.layer;
    return item;
  };
  scan(document, { x: 0, y: 0 }, '', 0);

  const zOf = (el) => { let z = 0; for (let n = el; n && n !== document.documentElement; n = n.parentElement) { const v = parseInt(styleOf(n).zIndex, 10); if (Number.isFinite(v) && v > z) z = v; } return z; };
  // 遮罩：铺满视口、半透明的 fixed 元素（弹窗可能就套在它里面）。有遮罩说明后面的页面被挡住了
  const alphaOf = (c) => { const m = /rgba?\\(([^)]+)\\)/.exec(c || ''); if (!m) return 0; const p = m[1].split(',').map((x) => parseFloat(x)); return p.length >= 4 ? p[3] : 1; };
  let maskZ = -1;
  for (const el of fixed) {
    const r = el.getBoundingClientRect();
    if (area(r) < vw * vh * 0.9 || isMark(el) || !visible(el)) continue;
    const cs = styleOf(el);
    const a = alphaOf(cs.backgroundColor) * Number(cs.opacity || 1);
    if (a > 0.05 && a < 0.95) maskZ = Math.max(maskZ, zOf(el));
  }

  // 弹窗 / 浮层：标了 dialog 的，加上 position:fixed 的大块元素；铺满整屏的遮罩往里找真正的弹窗。
  // 贴着视口边的大块 fixed 元素（侧边栏、顶栏、整页外壳）是页面布局，不算浮层；有遮罩时只有盖在遮罩上面的才算
  const docked = (r) => {
    const top = r.top <= 1, bottom = r.bottom >= vh - 1, left = r.left <= 1, right = r.right >= vw - 1;
    return (top && bottom && (left || right)) || ((top || bottom) && left && right);
  };
  const cands = new Set();
  for (const el of document.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]')) cands.add(el);
  for (const el of fixed) {
    const r = el.getBoundingClientRect();
    if (area(r) < vw * vh * 0.1 || r.height < 100) continue;
    if (docked(r) && (maskZ < 0 || zOf(el) < maskZ)) continue;
    cands.add(el);
  }
  const refine = (el) => {
    for (let i = 0; i < 6; i++) {
      if (area(el.getBoundingClientRect()) < vw * vh * 0.9) break;
      let next = null;
      for (const c of el.children) {
        const a = area(c.getBoundingClientRect());
        if (a >= vw * vh * 0.05 && clean(c.innerText, 2)) { next = c; if (a < vw * vh * 0.9) break; }
      }
      if (!next) break;
      el = next;
    }
    return el;
  };
  let overlays = [];
  for (const raw of cands) {
    const el = refine(raw);
    if (isMark(el) || !visible(el) || !clean(el.innerText, 2)) continue;
    if (overlays.some((o) => o.el === el)) continue;
    overlays.push({ el, z: zOf(el) });
  }
  // 套在一起的只留里面那个（遮罩里的弹窗）；按层级从上到下，最多 3 个
  overlays = overlays.filter((o) => !overlays.some((p) => p !== o && o.el.contains(p.el)));
  overlays.sort((a, b) => b.z - a.z);
  overlays = overlays.slice(0, 3);
  const overlayName = (el) => {
    const n = el.getAttribute('aria-label');
    if (n && n.trim()) return clean(n, 40);
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\\s+/).map((id) => { const x = document.getElementById(id); return x ? x.innerText || '' : ''; }).join(' '); if (t.trim()) return clean(t, 40); }
    const h = el.querySelector('h1,h2,h3,h4,[class*=title],[class*=Title],strong,b');
    const ht = h ? clean(h.innerText || h.textContent, 40) : '';
    if (ht) return ht;
    return clean((el.innerText || '').split('\\n').find((l) => l.trim()) || '', 30) || '弹窗';
  };
  const dialogs = overlays.map((o) => ({ name: overlayName(o.el), text: clean(o.el.innerText, 300) }));
  for (const f of found) {
    const k = overlays.findIndex((o) => within(o.el, f.el));
    if (k >= 0) f.layer = k;
  }

  // 提示：role=alert / status、aria-live 区域，以及浮在页面上的 toast / message
  const notices = [];
  for (const root of [document]) {
    for (const el of root.querySelectorAll('[role=alert],[role=status],[aria-live=assertive],[aria-live=polite],[class*=toast],[class*=Toast],[class*=message],[class*=Message],[class*=notice],[class*=Notice],[class*=snackbar],[class*=alert]')) {
      if (isMark(el) || !visible(el)) continue;
      if (!el.getAttribute('role') && !el.getAttribute('aria-live')) {
        const p = styleOf(el).position;
        if (p !== 'fixed' && p !== 'absolute') continue;
      }
      const t = clean(el.innerText, 160);
      if (!t || t.length < 2 || notices.some((n) => n.includes(t) || t.includes(n))) continue;
      notices.push(t);
      if (notices.length >= 4) break;
    }
  }

  // 视口里看得到的文字（同源 iframe、shadow DOM 也算），按块分行。有遮罩时只取弹窗里的：后面的页面被挡着，读了也点不到
  const masked = maskZ >= 0 && overlays.length > 0;
  const parts = [];
  let len = 0;
  for (const { root, off } of textRoots) {
    if (len >= ${maxText}) break;
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    const start = root.nodeType === 9 ? (root.body || root.documentElement) : root;
    if (!start) continue;
    const tw = doc.createTreeWalker(start, NodeFilter.SHOW_TEXT, null);
    // 一个文档只建一个 Range 反复用：Range 是「活的」，建几千个会让之后的每次 DOM 改动和垃圾回收都变慢
    const range = doc.createRange();
    let n, last = null, count = 0;
    while ((n = tw.nextNode()) && len < ${maxText} && count < 30000) {
      count++;
      const v = n.nodeValue;
      if (!v || !v.trim()) continue;
      const p = n.parentElement;
      if (!p || p.closest('script,style,noscript,template,[data-maban-mark]')) continue;
      if (masked && !overlays.some((o) => within(o.el, p))) continue;
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const top = r.top + off.y, left = r.left + off.x;
      if (top + r.height < 0 || top > vh || left + r.width < 0 || left > vw) continue;
      const block = p.closest('p,li,div,section,article,td,th,h1,h2,h3,h4,h5,h6,label,dd,dt,pre,blockquote,header,footer,nav,aside,form') || p;
      const s = clean(v, 400);
      if (last && block !== last) parts.push('\\n');
      parts.push(s + ' ');
      len += s.length + 1;
      last = block;
    }
  }

  const order = (f) => (f.layer === 0 ? 0 : f.off ? 2 : 1);
  const sorted = found.slice().sort((a, b) => order(a) - order(b));
  const items = sorted.slice(0, ${maxItems}).map(buildItem);
  const se = document.scrollingElement || document.documentElement;
  const active = deepActive();
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { y: Math.round(se ? se.scrollTop : 0), height: Math.round(se ? se.scrollHeight : 0) },
    items,
    total: found.length,
    text: parts.join('').replace(/ *\\n */g, '\\n').replace(/\\n{2,}/g, '\\n').trim().slice(0, ${maxText}),
    focused: active && active !== document.body ? describe(active) : '',
    dialogs,
    notices,
    frames: frames.slice(0, 5),
    masked,
    loadedAt: Math.round(performance.timeOrigin),
  };
})()`;
}

/** 找到要操作的元素、滚到视口中间，返回中心点（主视口坐标）、大小和挡在上面的元素 */
export function locateScript(t: Target): string {
  return `((t) => {${PRELUDE}
  const got = resolve(t);
  if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
  const el = got.el;
  const f = frameOf(el.ownerDocument);
  if (f) f.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1 || !visible(el)) return { ok: false, error: 'invisible', desc: describe(el), ref: refOf(el) };
  const off = offsetOf(el);
  const x = Math.round(Math.min(Math.max(off.x + r.left + r.width / 2, 1), innerWidth - 2));
  const y = Math.round(Math.min(Math.max(off.y + r.top + r.height / 2, 1), innerHeight - 2));
  const top = deepElementFromPoint(x, y);
  let occludedBy = '';
  if (top && !within(el, top) && !within(top, el)) {
    // 点 label 等于点它关联的输入框，不算被挡
    const lab = top.closest && top.closest('label');
    if (!(lab && el.labels && Array.from(el.labels).includes(lab))) occludedBy = describe(top) || top.tagName.toLowerCase();
  }
  return {
    ok: true, x, y,
    rx: Math.round(off.x + r.left), ry: Math.round(off.y + r.top), rw: Math.round(r.width), rh: Math.round(r.height),
    desc: describe(el), ref: refOf(el), disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'), occludedBy,
  };
})(${JSON.stringify(t)})`;
}

/** 聚焦输入目标（同源 iframe、shadow DOM 里的也行）；clear 时先选中已有内容（随后插入的文字会替换掉它） */
export function focusScript(t: Target | null, clear: boolean): string {
  return `((t, clear) => {${PRELUDE}
  let el = null;
  if (t) {
    const got = resolve(t);
    if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
    el = got.el;
    const doc = el.ownerDocument;
    if (doc !== document) { try { doc.defaultView.focus(); } catch (e) { /* cross-origin parent: ignore */ } }
    const active = deepActive();
    if (active !== el && !within(el, active)) el.focus({ preventScroll: false });
  } else {
    el = deepActive();
  }
  if (!el || el === document.body) return { ok: false, error: 'no-focus' };
  const tag = el.tagName.toLowerCase();
  const editable = tag === 'input' || tag === 'textarea' || el.isContentEditable;
  if (!editable) return { ok: false, error: 'not-editable', desc: describe(el) };
  if (el.readOnly || el.disabled) return { ok: false, error: 'readonly', desc: describe(el) };
  const doc = el.ownerDocument || document;
  if (clear) {
    if (tag === 'input' || tag === 'textarea') {
      try { el.select(); } catch (e) { el.setSelectionRange && el.setSelectionRange(0, String(el.value || '').length); }
    } else {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const sel = (doc.defaultView || window).getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  const r = el.getBoundingClientRect();
  const off = offsetOf(el);
  return {
    ok: true, desc: describe(el), ref: refOf(el),
    hadText: tag === 'input' || tag === 'textarea' ? String(el.value || '').length > 0 : (el.innerText || '').trim().length > 0,
    x: Math.round(off.x + r.left + Math.min(r.width / 2, 48)), y: Math.round(off.y + r.top + r.height / 2),
    rx: Math.round(off.x + r.left), ry: Math.round(off.y + r.top), rw: Math.round(r.width), rh: Math.round(r.height),
  };
})(${JSON.stringify(t)}, ${clear ? 'true' : 'false'})`;
}

/** 输入框里现在是什么（输入后回读，确认真的填进去了） */
export function valueScript(): string {
  return `(() => {${PRELUDE}
  const el = deepActive();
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

// ------------------------------------------------------------------ 选文件 / 选文件夹
// 网页的上传控件（input type=file）点了会弹系统的选择文件窗口，模型操作不了那个窗口。
// 所以模型操作期间拦下这个窗口（Page.setInterceptFileChooserDialog），用 DOM.setFileInputFiles 直接把文件填进输入框，
// 网页照常收到 input / change 事件。这里的脚本负责找到要填的那个输入框，给它打个记号，主进程按记号拿到节点再填。

/** upload 一次最多选多少个文件或文件夹 */
export const MAX_UPLOAD_FILES = 20;

/**
 * 找要填文件的输入框：t 是文件输入框本身、包着它的 label（或 label 里的文字）、或者里面只有一个文件输入框的容器时直接用；
 * t 是网站自己画的上传按钮（点了才由脚本去点背后的输入框，可能好几个按钮共用一个输入框）时返回 needClick，
 * 主进程点一下、拦下它打开的选择文件窗口，填网页要的那个输入框。
 * 没给 t 时页面上只有一个文件输入框就用它，有好几个就列出来（带编号，隐藏的也列）让模型指定。
 */
export function fileInputScript(t: Target | null, nonce: string): string {
  return `((t, nonce) => {${PRELUDE}
  const isFile = (el) => !!el && el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'file';
  const selOf = (el) => {
    if (el.id) return '#' + CSS.escape(el.id);
    const n = el.getAttribute('name');
    return n ? 'input[type=file][name=' + JSON.stringify(n) + ']' : '';
  };
  const info = (el) => ({
    ref: refOf(el), desc: describe(el), multiple: !!el.multiple,
    directory: el.hasAttribute('webkitdirectory') || el.hasAttribute('directory'),
    accept: clean(el.getAttribute('accept') || '', 80), hidden: !visible(el), disabled: !!el.disabled, sel: selOf(el),
  });
  const allFiles = () => { const out = []; for (const r of allRoots()) for (const x of r.querySelectorAll('input[type=file]')) if (!x.disabled) out.push(x); return out; };
  let el = null;
  if (t) {
    const got = resolve(t);
    if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
    const via = got.el;
    const label = via.closest ? via.closest('label') : null;
    if (isFile(via)) el = via;
    else if (label && isFile(label.control)) el = label.control;
    else {
      const inner = [];
      for (const r of [via, via.shadowRoot]) if (r) for (const x of r.querySelectorAll('input[type=file]')) inner.push(x);
      if (inner.length === 1) el = inner[0];
    }
    if (!el) return { ok: true, needClick: true, ref: refOf(via), desc: describe(via) };
  } else {
    const all = allFiles();
    if (all.length === 0) return { ok: false, error: 'no-file-input' };
    if (all.length > 1) return { ok: false, error: 'many-file-inputs', count: all.length, inputs: all.slice(0, 8).map(info) };
    el = all[0];
  }
  if (el.disabled) return { ok: false, error: 'readonly', detail: describe(el) };
  el.setAttribute('data-maban-file', nonce);
  return { ok: true, ...info(el) };
})(${JSON.stringify(t)}, ${JSON.stringify(nonce)})`;
}

/** 填完把记号去掉 */
export function clearFileMarkScript(nonce: string): string {
  return `((nonce) => {${PRELUDE}
  for (const r of allRoots()) for (const el of r.querySelectorAll('[data-maban-file]')) if (el.getAttribute('data-maban-file') === nonce) el.removeAttribute('data-maban-file');
  return true;
})(${JSON.stringify(nonce)})`;
}

/** 在页面里按记号找回那个输入框（穿过打开的 shadow root 和同源 iframe），交给 Runtime.evaluate 拿到节点 */
export function findMarkedFileInput(nonce: string): string {
  // 记号是主进程生成的字母数字，直接拼进选择器；不调用页面里的函数拼（页面可以改掉它们）
  const sel = `[data-maban-file="${nonce.replace(/[^a-z0-9]/gi, '')}"]`;
  return `(() => {
  const sel = ${JSON.stringify(sel)};
  const walk = (root, depth) => {
    if (depth > 6) return null;
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { const x = walk(el.shadowRoot, depth + 1); if (x) return x; }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try { d = el.contentDocument; } catch (e) { d = null; }
        if (d) { const x = walk(d, depth + 1); if (x) return x; }
      }
    }
    return null;
  };
  return walk(document, 0);
})()`;
}

// ------------------------------------------------------------------ showOpenFilePicker / showDirectoryPicker
// 这两个接口打开的系统窗口不走文件输入框，协议的拦截只会把它们直接拒掉（网页收到 AbortError）。所以每个页面一开始就装一个钩子：
// 平时原样交给浏览器（用户自己点照常弹窗口）；模型动手时（主进程先 arm 再点）把请求挂起来，等 upload 交文件：
// 在发起请求的那个窗口里建一个文件输入框，主进程用 DOM.setFileInputFiles 填进去，钩子再拿里面的文件做成只读的
// FileSystemFileHandle / FileSystemDirectoryHandle 交给网页（instanceof 判断照样成立，写入一律 NotAllowedError）。
// 另存为窗口（showSaveFilePicker）在模型动手期间先压着，主进程关掉协议拦截、disarm 时再交给浏览器照常弹。
// 跨域 iframe 不许用这几个接口（浏览器直接拒），所以只管主页面和同源 iframe：登记表放在顶层窗口上。

/** 钩子本身：主页面（调试会话的 Page.addScriptToEvaluateOnNewDocument，每个新页面开头先跑）和同源 iframe 都装上 */
export const FILE_PICKER_HOOK_SCRIPT = String.raw`(() => {
  const own = (o, k) => { try { return Object.prototype.hasOwnProperty.call(o, k); } catch (e) { return false; } };
  const makeRegistry = () => {
    const reqs = new Map();
    const deferred = [];
    let seq = 0;
    let since = 0;
    let armedUntil = 0;
    const abort = (rw) => new (rw.DOMException || DOMException)('The user aborted a request.', 'AbortError');
    const finish = (r) => { reqs.delete(r.id); clearTimeout(r.timer); };
    const acceptOf = (o) => {
      try {
        const out = [];
        for (const t of (o && o.types) || []) for (const [m, e] of Object.entries((t && t.accept) || {})) out.push(m, ...[].concat(e || []));
        return out.join(',').slice(0, 80);
      } catch (e) { return ''; }
    };
    const handlesFor = (rw) => {
      const FP = rw.FileSystemFileHandle ? rw.FileSystemFileHandle.prototype : Object.prototype;
      const DP = rw.FileSystemDirectoryHandle ? rw.FileSystemDirectoryHandle.prototype : Object.prototype;
      const E = (name, msg) => new rw.DOMException(msg, name);
      const def = (o, props) => { for (const k of Reflect.ownKeys(props)) Object.defineProperty(o, k, { value: props[k], configurable: true, writable: true }); return o; };
      const perm = async (d) => (d && d.mode === 'readwrite' ? 'denied' : 'granted');
      const readOnly = async () => { throw E('NotAllowedError', 'The file was picked read-only.'); };
      const notFound = () => E('NotFoundError', 'A requested file or directory could not be found.');
      const file = (f) => {
        const h = Object.create(FP);
        return def(h, { kind: 'file', name: f.name, getFile: async () => f, createWritable: readOnly, createSyncAccessHandle: readOnly, move: readOnly, remove: readOnly, queryPermission: perm, requestPermission: perm, isSameEntry: async (o) => o === h });
      };
      const dir = (name, node) => {
        const h = Object.create(DP);
        node.h = h;
        const list = () => {
          const out = [];
          for (const [n, d] of node.dirs) out.push([n, d.h || dir(n, d)]);
          for (const [n, f] of node.files) out.push([n, f.h || (f.h = file(f.file))]);
          return out;
        };
        const find = (target, n, at) => {
          for (const [k, d] of n.dirs) { if (d.h === target) return at.concat(k); const r = find(target, d, at.concat(k)); if (r) return r; }
          for (const [k, f] of n.files) if (f.h === target) return at.concat(k);
          return null;
        };
        async function* entries() { for (const e of list()) yield e; }
        async function* keys() { for (const [k] of list()) yield k; }
        async function* values() { for (const [, v] of list()) yield v; }
        return def(h, {
          kind: 'directory', name, entries, keys, values, [Symbol.asyncIterator]: entries,
          getFileHandle: async (n, o) => { const f = node.files.get(n); if (f) return f.h || (f.h = file(f.file)); if (o && o.create) return readOnly(); throw notFound(); },
          getDirectoryHandle: async (n, o) => { const d = node.dirs.get(n); if (d) return d.h || dir(n, d); if (o && o.create) return readOnly(); throw notFound(); },
          removeEntry: readOnly, move: readOnly, remove: readOnly,
          resolve: async (o) => (o === h ? [] : find(o, node, [])),
          queryPermission: perm, requestPermission: perm, isSameEntry: async (o) => o === h,
        });
      };
      return { file, dir };
    };
    const list = () => JSON.stringify([...reqs.values()].filter((r) => r.id > since).map((r) => ({ id: r.id, kind: r.kind, multiple: r.multiple, accept: r.accept })));
    return {
      armed: () => Date.now() < armedUntil,
      arm(ms) { armedUntil = Date.now() + (ms || 60000); since = seq; return true; },
      disarm() {
        armedUntil = 0;
        const saves = deferred.splice(0);
        for (const d of saves) Promise.resolve().then(() => d.orig.apply(d.self, d.args)).then(d.resolve, d.reject);
        return list();
      },
      waiting: list,
      request(kind, opts, rw, orig, self, args) {
        if (kind === 'save') return new Promise((resolve, reject) => deferred.push({ orig, self, args, resolve, reject }));
        for (const old of [...reqs.values()]) { finish(old); old.reject(abort(old.rw)); }
        const id = ++seq;
        return new Promise((resolve, reject) => {
          const r = { id, kind, rw, resolve, reject, input: null, multiple: kind === 'open' && !!(opts && opts.multiple), accept: acceptOf(opts) };
          r.timer = setTimeout(() => { if (reqs.get(id) === r) { finish(r); reject(abort(rw)); } }, 600000);
          reqs.set(id, r);
        });
      },
      alive(id) { return reqs.has(id); },
      input(id) {
        const r = reqs.get(id);
        if (!r) return null;
        if (!r.input) {
          // a plain multi-file input: folders are listed by the main process and passed in with their relative paths
          const i = r.rw.document.createElement('input');
          i.type = 'file';
          if (r.multiple || r.kind === 'directory') i.multiple = true;
          r.input = i;
        }
        return r.input;
      },
      count(id) { const r = reqs.get(id); return r && r.input && r.input.files ? r.input.files.length : -1; },
      fulfill(id, rootName, rels) {
        const r = reqs.get(id);
        if (!r || !r.input) return -1;
        finish(r);
        const files = Array.from(r.input.files || []);
        const H = handlesFor(r.rw);
        if (r.kind === 'directory') {
          const root = { dirs: new Map(), files: new Map() };
          for (let k = 0; k < files.length; k++) {
            const f = files[k];
            const parts = String((rels && rels[k]) || f.webkitRelativePath || f.name).split('/');
            let n = root;
            for (const p of parts.slice(1, -1)) { if (!n.dirs.has(p)) n.dirs.set(p, { dirs: new Map(), files: new Map() }); n = n.dirs.get(p); }
            n.files.set(parts[parts.length - 1], { file: f });
          }
          r.resolve(H.dir(rootName || (files[0] ? String(files[0].webkitRelativePath || '').split('/')[0] : ''), root));
        } else {
          r.resolve(files.map((f) => H.file(f)));
        }
        return files.length;
      },
      cancel(id) { const r = reqs.get(id); if (!r) return false; finish(r); r.reject(abort(r.rw)); return true; },
      dropStale() { for (const r of [...reqs.values()]) { finish(r); r.reject(abort(r.rw)); } },
    };
  };
  const install = (w, depth) => {
    try {
      if (!w || depth > 6 || own(w, '__mabanFsaHooked')) return;
      const kinds = [['showOpenFilePicker', 'open'], ['showDirectoryPicker', 'directory'], ['showSaveFilePicker', 'save']].filter(([k]) => typeof w[k] === 'function');
      if (!kinds.length) return;
      Object.defineProperty(w, '__mabanFsaHooked', { value: true });
      if (w === w.top && !own(w, '__mabanFsa')) Object.defineProperty(w, '__mabanFsa', { value: makeRegistry() });
      const reg = () => { try { return own(w.top, '__mabanFsa') ? w.top.__mabanFsa : null; } catch (e) { return null; } };
      for (const [k, kind] of kinds) {
        const orig = w[k];
        const f = function () {
          const r = reg();
          if (r && r.armed()) return r.request(kind, arguments[0], w, orig, this, arguments);
          if (r) r.dropStale();
          return orig.apply(this, arguments);
        };
        try { Object.defineProperty(f, 'name', { value: orig.name }); } catch (e) { /* keep */ }
        w[k] = f;
      }
    } catch (e) { /* locked down or cross-origin: keep the browser's own */ }
  };
  install(window, 0);
  if (window === window.top) {
    const walk = (w, depth) => { if (depth > 6) return; for (let i = 0; i < w.frames.length; i++) { let f = null; try { f = w.frames[i]; void f.document; } catch (e) { f = null; } if (f) { install(f, depth + 1); walk(f, depth + 1); } } };
    walk(window, 0);
  }
})()`;

/** 调钩子登记表的一个方法（在顶层窗口的页面环境里跑，Runtime.evaluate）；没装上钩子时得到 null */
export function filePickerCall(method: 'arm' | 'disarm' | 'waiting' | 'alive' | 'input' | 'count' | 'fulfill' | 'cancel', ...args: Array<string | number | string[]>): string {
  return `(window.__mabanFsa ? window.__mabanFsa.${method}(${args.map((a) => JSON.stringify(a)).join(', ')}) : null)`;
}

// ------------------------------------------------------------------ 页面不出画面时的点击和滚动
// 面板上没显示这个标签页（面板收起、在看别的任务、窗口缩到托盘）时，Chromium 不给它出画面，
// 协议发的真实鼠标事件送不进去（实测每次卡 5 秒、点不上）。键盘和文字输入不受影响。
// 这时改用页面脚本按真实操作的顺序派发事件。网页分得出这是脚本派发的（isTrusted=false），个别只认真实鼠标的网站会没反应。

/** 页面在不在出画面：等两帧。等不到就是没在画（标签页没显示），真实鼠标事件送不进去 */
export const FRAME_PROBE_SCRIPT = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`;

/**
 * 脚本模拟点击：按 pointerover → mouseover → pointermove → mousemove → pointerdown → mousedown → 聚焦 → pointerup → mouseup → click
 * 的顺序派发（双击再来一遍，最后 dblclick）。有 t 时点那个元素的中心，否则点主视口坐标 (x, y) 下面最上层的元素。
 * 事件坐标换成元素所在文档的坐标（同源 iframe 里减掉 iframe 的位置）。真实按下鼠标时浏览器会把焦点移过去
 * （点在不能聚焦的地方就让原来的焦点失去焦点），脚本派发的事件没有这一步，按下时补上。
 */
export function syntheticClickScript(t: Target | null, x: number, y: number, count: number): string {
  return `((t, x, y, count) => {${PRELUDE}
  let el = null;
  if (t) {
    const got = resolve(t);
    if (!got.el) return { ok: false, error: got.error, detail: got.detail || '' };
    el = got.el;
  } else {
    el = deepElementFromPoint(x, y);
  }
  if (!el || isMark(el)) return { ok: false, error: 'not-found' };
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const r = el.getBoundingClientRect();
  const o = offsetOf(el);
  const px = t ? r.left + r.width / 2 : x - o.x, py = t ? r.top + r.height / 2 : y - o.y;
  const base = { bubbles: true, cancelable: true, composed: true, view: win, clientX: px, clientY: py, screenX: px + o.x, screenY: py + o.y, button: 0 };
  const ME = win.MouseEvent || MouseEvent, PE = win.PointerEvent || ME;
  const ptr = (type, extra) => el.dispatchEvent(new PE(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }));
  const mouse = (type, extra) => el.dispatchEvent(new ME(type, { ...base, ...extra }));
  ptr('pointerover', { buttons: 0 });
  ptr('pointerenter', { buttons: 0, bubbles: false });
  mouse('mouseover', { buttons: 0 });
  mouse('mouseenter', { buttons: 0, bubbles: false });
  ptr('pointermove', { buttons: 0 });
  mouse('mousemove', { buttons: 0 });
  for (let i = 1; i <= count; i++) {
    ptr('pointerdown', { buttons: 1, detail: i });
    const down = mouse('mousedown', { buttons: 1, detail: i });
    if (down && i === 1) {
      const f = el.closest('a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable=true]');
      if (f && typeof f.focus === 'function') f.focus({ preventScroll: true });
      else { const a = deepActive(); if (a && a !== doc.body && a !== el && typeof a.blur === 'function') a.blur(); }
    }
    ptr('pointerup', { buttons: 0, detail: i });
    mouse('mouseup', { buttons: 0, detail: i });
    mouse('click', { buttons: 0, detail: i });
  }
  if (count >= 2) mouse('dblclick', { buttons: 0, detail: 2 });
  return { ok: true, desc: describe(el), ref: refOf(el) };
})(${JSON.stringify(t)}, ${Math.round(x)}, ${Math.round(y)}, ${count >= 2 ? 2 : 1})`;
}

/** 脚本模拟滚轮：先派发 wheel（轮播、整屏滚动这类页面自己处理滚轮），页面没拦下就滚 (x, y) 下面能滚的那一层，都不能滚就滚整页 */
export function syntheticScrollScript(x: number, y: number, dx: number, dy: number): string {
  return `((x, y, dx, dy) => {${PRELUDE}
  const el = deepElementFromPoint(x, y) || document.scrollingElement || document.documentElement;
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  const WE = win.WheelEvent || WheelEvent;
  const passed = el.dispatchEvent(new WE('wheel', { bubbles: true, cancelable: true, composed: true, view: win, clientX: x, clientY: y, deltaX: dx, deltaY: dy, deltaMode: 0 }));
  if (!passed) return 'page';
  for (let n = el, i = 0; n && i < 60; i++) {
    if (n.nodeType === 1 && n !== doc.documentElement && n !== doc.body) {
      const cs = styleOf(n);
      const canY = dy !== 0 && /(auto|scroll|overlay)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1;
      const canX = dx !== 0 && /(auto|scroll|overlay)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1;
      if (canY || canX) { n.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return 'element'; }
    }
    n = n.parentElement || (n.parentNode && n.parentNode.host) || null;
  }
  win.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  return 'window';
})(${Math.round(x)}, ${Math.round(y)}, ${Math.round(dx)}, ${Math.round(dy)})`;
}

// ------------------------------------------------------------------ 页面上的指针
// 一个会移动的鼠标指针加一句说明（这一步要干什么），点击时泛一圈波纹，输入时框一下输入框。
// 全画在一个 closed shadow root 里，不受网页样式影响，网页的脚本也碰不到；
// 动画只改 shadow root 里的东西，页面上的 MutationObserver 看不到，不会拖慢「等页面安静」。
// 样式全用 style 属性（CSSOM）写，不插 <style>：严格 CSP 的网站也显示得出来。

const POINTER_PRELUDE = String.raw`
const ensurePointer = () => {
  let P = S.pointer;
  if (P && P.host.isConnected) return P;
  const host = document.createElement('div');
  host.setAttribute('data-maban-mark', '');
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  const p = document.createElement('div');
  p.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;will-change:transform;transition:opacity .3s ease;';
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '26');
  svg.setAttribute('viewBox', '0 0 22 26');
  svg.style.cssText = 'display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.4));';
  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', 'M2 2 L2 21 L7 16.5 L10.5 24 L13.5 22.6 L10 15.4 L17 15.4 Z');
  path.setAttribute('fill', '#ffffff');
  path.setAttribute('stroke', '#0f172a');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  const cap = document.createElement('div');
  cap.style.cssText = 'position:absolute;left:20px;top:20px;max-width:320px;width:max-content;padding:5px 9px;border-radius:8px;background:rgba(15,23,42,.92);color:#fff;font:12px/1.45 system-ui,-apple-system,"Microsoft YaHei",sans-serif;white-space:normal;word-break:break-word;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none;';
  p.appendChild(svg);
  p.appendChild(cap);
  root.appendChild(p);
  (document.documentElement || document.body).appendChild(host);
  P = S.pointer = { host, root, p, cap, timer: 0 };
  return P;
};
const placeCaption = (P, x, y) => {
  // 靠右、靠下时把说明翻到另一边，别跑出视口
  P.cap.style.left = x > innerWidth - 360 ? 'auto' : '20px';
  P.cap.style.right = x > innerWidth - 360 ? '6px' : 'auto';
  P.cap.style.top = y > innerHeight - 70 ? 'auto' : '20px';
  P.cap.style.bottom = y > innerHeight - 70 ? '6px' : 'auto';
};
`;

/** 把指针移到 (x, y)（主视口坐标），说明换成 caption；x、y 传 -1 表示停在原地只换说明 */
export function pointerScript(x: number, y: number, caption: string, moveMs: number): string {
  return `((x, y, caption, ms) => {${PRELUDE}${POINTER_PRELUDE}
  const P = ensurePointer();
  const fresh = typeof S.px !== 'number';
  if (x < 0 || y < 0) { x = fresh ? Math.round(innerWidth / 2) : S.px; y = fresh ? Math.round(innerHeight / 2) : S.py; }
  const fromX = fresh ? x : S.px, fromY = fresh ? y : S.py;
  P.p.style.transition = 'none';
  P.p.style.transform = 'translate(' + fromX + 'px,' + fromY + 'px)';
  P.p.style.opacity = '1';
  void P.p.offsetWidth;
  P.p.style.transition = 'transform ' + ms + 'ms cubic-bezier(.2,.7,.2,1), opacity .3s ease';
  P.p.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  S.px = x;
  S.py = y;
  S.caption = caption;
  S.fadeAt = Date.now() + 6000;
  P.cap.textContent = caption;
  P.cap.style.display = caption ? 'block' : 'none';
  placeCaption(P, x, y);
  clearTimeout(P.timer);
  P.timer = setTimeout(() => { P.p.style.opacity = '0'; }, 6000);
  return true;
})(${Math.round(x)}, ${Math.round(y)}, ${JSON.stringify(caption.slice(0, 160))}, ${Math.max(0, Math.round(moveMs))})`;
}

/** 截完图把指针和说明原样画回去（还没到该淡出的时候才画），用户看着不会一闪就没了 */
export const RESTORE_POINTER_SCRIPT = `(() => {${PRELUDE}${POINTER_PRELUDE}
  if (typeof S.px !== 'number' || !S.fadeAt || Date.now() >= S.fadeAt) return false;
  const P = ensurePointer();
  P.p.style.transition = 'none';
  P.p.style.transform = 'translate(' + S.px + 'px,' + S.py + 'px)';
  P.p.style.opacity = '1';
  P.cap.textContent = S.caption || '';
  P.cap.style.display = S.caption ? 'block' : 'none';
  placeCaption(P, S.px, S.py);
  clearTimeout(P.timer);
  P.timer = setTimeout(() => { P.p.style.opacity = '0'; }, Math.max(0, S.fadeAt - Date.now()));
  return true;
})()`;

/** 点击时在 (x, y) 泛一圈波纹，让用户看见点在哪（0.6 秒后自己消失） */
export function rippleScript(x: number, y: number): string {
  return `((x, y) => {${PRELUDE}${POINTER_PRELUDE}
  const P = ensurePointer();
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;left:' + (x - 14) + 'px;top:' + (y - 14) + 'px;width:28px;height:28px;border-radius:50%;border:2px solid #54dfc3;background:rgba(84,223,195,.28);box-shadow:0 0 0 4px rgba(84,223,195,.18);pointer-events:none;transition:transform .5s ease-out,opacity .5s ease-out;';
  P.root.appendChild(d);
  requestAnimationFrame(() => requestAnimationFrame(() => { d.style.transform = 'scale(1.9)'; d.style.opacity = '0'; }));
  setTimeout(() => d.remove(), 650);
  return true;
})(${Math.round(x)}, ${Math.round(y)})`;
}

/** 输入时把输入框框一下（0.9 秒后淡掉） */
export function ringScript(rect: { x: number; y: number; w: number; h: number }): string {
  return `((r) => {${PRELUDE}${POINTER_PRELUDE}
  const P = ensurePointer();
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;left:' + (r.x - 3) + 'px;top:' + (r.y - 3) + 'px;width:' + (r.w + 6) + 'px;height:' + (r.h + 6) + 'px;border:2px solid #54dfc3;border-radius:6px;box-shadow:0 0 0 4px rgba(84,223,195,.2);pointer-events:none;transition:opacity .6s ease-out;';
  P.root.appendChild(d);
  setTimeout(() => { d.style.opacity = '0'; }, 600);
  setTimeout(() => d.remove(), 1300);
  return true;
})(${JSON.stringify({ x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) })})`;
}

/**
 * 截图前去掉指针、波纹这些标记，免得把它们拍进去（下一步会在原位置重新画出来）。
 * 去掉以后要等页面画出新的一帧再截，否则截到的还是带指针的上一帧；页面不出帧时最多等 150 毫秒。
 */
export const CLEAR_MARKS_SCRIPT = `(() => {
  const marks = document.querySelectorAll('[data-maban-mark]');
  if (!marks.length) return true;
  marks.forEach((n) => n.remove());
  return new Promise((done) => {
    let left = true;
    const end = () => { if (left) { left = false; done(true); } };
    requestAnimationFrame(() => requestAnimationFrame(end));
    setTimeout(end, 150);
  });
})()`;

/** DOM 变动计数：用来判断页面是不是安静下来了 */
export const MUTATION_COUNT_SCRIPT = `(() => {${PRELUDE}
  return S.mut;
})()`;

/** 等某段文字或某个元素出现 */
export function probeScript(cond: { text?: string; selector?: string }): string {
  return `((c) => {${PRELUDE}
  const roots = allRoots();
  if (c.text) return roots.some((r) => r.nodeType === 9 && !!r.body && (r.body.innerText || '').includes(c.text));
  if (c.selector) {
    for (const r of roots) {
      let el = null;
      try { el = r.querySelector(c.selector); } catch (e) { return 'bad-selector'; }
      if (el && visible(el)) return true;
    }
    return false;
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
  /** 和按键一起交给页面执行的编辑命令（只在 macOS 上用，见 macEditCommand） */
  commands?: string[];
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
 * macOS 上全选、复制、粘贴、撤销这类快捷键不由网页自己处理：系统先把按键翻译成编辑命令，再交给网页执行。
 * DevTools 协议发的按键不经过这一步，光发按键页面没反应（实测 Control+A、Meta+A 在输入框里都选不中文字）。
 * 所以在 macOS 上给这几个组合键带上对应的编辑命令，效果和 Windows 上按 Ctrl 组合键一样；Control 和 Meta（⌘）都算。
 */
const MAC_EDIT_COMMANDS: Record<string, string> = {
  KeyA: 'selectAll',
  KeyC: 'copy',
  KeyX: 'cut',
  KeyV: 'paste',
  'Shift+KeyV': 'pasteAndMatchStyle',
  KeyZ: 'undo',
  'Shift+KeyZ': 'redo',
  KeyY: 'redo',
};

/** 组合键在 macOS 上对应的编辑命令：要按着 Control 或 Meta、不按 Alt，键是上表里的那几个，否则返回 null */
export function macEditCommand(code: string, modifiers: number): string | null {
  if ((modifiers & (2 | 4)) === 0 || (modifiers & 1) !== 0) return null;
  return MAC_EDIT_COMMANDS[`${modifiers & 8 ? 'Shift+' : ''}${code}`] ?? null;
}

/**
 * 把「Enter」「Control+A」「Shift+Tab」这样的按键描述展开成 CDP 的按键事件序列。
 * macOS 上编辑类组合键另外带上编辑命令（见 macEditCommand）。认不出来时抛错，错误文字直接给模型看。
 */
export function keyEvents(spec: string, platform: NodeJS.Platform = process.platform): KeyEventParams[] {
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
  const down = printable ? ev('keyDown', def, modifiers, def.text) : ev('rawKeyDown', def, modifiers);
  const command = platform === 'darwin' ? macEditCommand(def.code, modifiers) : null;
  out.push(command ? { ...down, commands: [command] } : down);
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
  /** 在第几个弹窗 / 浮层里（0 是最上面那个） */
  layer?: number;
  /** 在哪个同源 iframe 里 */
  frame?: string;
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
  /** 弹窗 / 浮层，最上面的在前 */
  dialogs?: Array<{ name: string; text: string }>;
  /** 提示条（toast、alert、aria-live） */
  notices?: string[];
  /** 读不到里面的跨域 iframe */
  frames?: string[];
  /** 这份文档是什么时候建的：换了页面（哪怕地址一样）就变，元素编号也从头算 */
  loadedAt?: number;
  /** 弹窗下面有半透明遮罩：弹窗外面的元素点不到 */
  masked?: boolean;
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
  if (i.role === 'file') bits.push('（选文件用 action=upload）');
  return bits.join(' ') + (i.frame ? `（在内嵌页面「${i.frame}」里）` : '');
}

/**
 * 页面摘要：模型据此决定下一步点哪个编号。弹窗 / 浮层和提示单列在前面；
 * 元素按「最上面的弹窗里 → 视口内 → 视口外」排，太多时截断并说明；正文摘录取的是视口里看得到的文字。
 */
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
  const dialogs = s.dialogs ?? [];
  if (dialogs.length) {
    lines.push('弹窗 / 浮层（最上面的先列，它里面的元素排在元素列表最前面）：');
    for (const d of dialogs) lines.push(`- 「${d.name}」：${d.text}`);
  }
  if (s.notices?.length) lines.push(`提示：${s.notices.map((n) => `「${n}」`).join(' ')}`);
  if (s.frames?.length) {
    lines.push(
      `跨域内嵌页面（读不到里面的元素，要操作就截图后按坐标点；里面的上传控件直接 upload：不指定元素、给 selector 或按钮文字 label，或者给截图上的 x / y）：${s.frames.join('、')}`,
    );
  }
  const top = s.items.filter((i) => i.layer === 0);
  const inView = s.items.filter((i) => !i.off && i.layer !== 0);
  const offView = s.items.filter((i) => i.off && i.layer !== 0);
  if (s.items.length === 0) {
    lines.push('可操作元素：没有找到（页面可能还在加载，或者是纯文字页面）');
  } else {
    lines.push('可操作元素（用 ref 编号点击 / 输入）：');
    if (top.length) {
      lines.push(`弹窗「${dialogs[0]?.name ?? ''}」里：`);
      for (const i of top) lines.push(itemLine(i));
      if (inView.length) lines.push(s.masked ? '页面其它地方（被弹窗的遮罩挡着，先关掉弹窗才点得到）：' : '页面其它地方：');
    }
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

/** 看不出变化也要提醒的动作：点了、按了、选了，页面却没动，多半是没点中 */
const EXPECT_CHANGE = new Set<BrowserAction>(['click', 'press', 'select']);

/**
 * 这一步之后页面变了什么：给模型核对用（该出现的出现了没有、有没有报错、是不是没点中）。
 * 同一个元素编号不变，所以按编号比；框架重绘换了节点、但角色和名字都一样的，一增一减互相抵掉。
 */
export function diffSnapshots(
  before: PageSnapshot | null,
  after: PageSnapshot,
  action: BrowserAction,
  opts: { typed?: string; message?: string; chooser?: boolean } = {},
): string[] {
  if (!before) return [];
  const out: string[] = [];
  const navigated = before.url !== after.url;
  // 地址没变但换了一份文档（表单提交回同一页、刷新）：编号从头算，按编号比会张冠李戴
  const reloaded = !navigated && before.loadedAt !== undefined && after.loadedAt !== undefined && before.loadedAt !== after.loadedAt;
  if (navigated) out.push(`地址变了：${before.url} → ${after.url}`);
  if (reloaded) out.push('页面重新加载了（元素编号从头算，用下面的新编号）');
  if (after.title && after.title !== before.title) out.push(`标题变成「${after.title}」`);
  const bd = (before.dialogs ?? []).map((d) => d.name);
  const ad = (after.dialogs ?? []).map((d) => d.name);
  for (const n of ad) if (!bd.includes(n)) out.push(`弹出了「${n}」`);
  for (const n of bd) if (!ad.includes(n)) out.push(`「${n}」关掉了`);
  for (const n of after.notices ?? []) if (!(before.notices ?? []).includes(n)) out.push(`出现提示「${n}」`);
  if (!navigated && !reloaded && action !== 'scroll') {
    const key = (i: SnapshotItem) => `${i.role}|${i.name}`;
    const beforeRefs = new Map(before.items.map((i) => [i.ref, i]));
    const afterRefs = new Map(after.items.map((i) => [i.ref, i]));
    const addedRaw = after.items.filter((i) => !beforeRefs.has(i.ref) && !i.off);
    // 列表被截断时，「不见了」可能只是没排进列表，不报
    const removedRaw = after.items.length >= after.total ? before.items.filter((i) => !afterRefs.has(i.ref) && !i.off) : [];
    const cancel = (list: SnapshotItem[], other: SnapshotItem[]) => {
      const pool = new Map<string, number>();
      for (const i of other) pool.set(key(i), (pool.get(key(i)) ?? 0) + 1);
      return list.filter((i) => {
        const n = pool.get(key(i)) ?? 0;
        if (n > 0) {
          pool.set(key(i), n - 1);
          return false;
        }
        return true;
      });
    };
    const added = cancel(addedRaw, removedRaw);
    const removed = cancel(removedRaw, addedRaw);
    const brief = (i: SnapshotItem) => `[${i.ref}] ${i.role}${i.name ? ` "${i.name.slice(0, 40)}"` : ''}`;
    if (added.length) out.push(`新出现 ${added.length} 个元素：${added.slice(0, 6).map(brief).join('、')}${added.length > 6 ? ' …' : ''}`);
    if (removed.length) out.push(`不见了 ${removed.length} 个元素：${removed.slice(0, 4).map(brief).join('、')}${removed.length > 4 ? ' …' : ''}`);
    // 输入时输入框的值和焦点本来就会变（返回里已经回读了内容），不重复报；别的元素被勾上、变得能点照样报
    const typing = action === 'type';
    for (const i of after.items) {
      const b = beforeRefs.get(i.ref);
      if (!b) continue;
      if (!typing && i.value !== undefined && b.value !== i.value) out.push(i.value === '' ? `${brief(i)} 被清空了` : `${brief(i)} 现在是「${i.value}」`);
      if (i.checked !== undefined && b.checked !== i.checked) out.push(`${brief(i)} ${i.checked ? '勾上了' : '取消了勾选'}`);
      if (!!b.disabled !== !!i.disabled) out.push(`${brief(i)} ${i.disabled ? '变成禁用' : '现在能点了'}`);
    }
    // 焦点落在刚点的那个元素上是理所当然的，不报；跳到别处（按 Tab、弹窗自动聚焦输入框）才报
    const focus = after.focused;
    const onSelf = !!focus && !!opts.message && opts.message.includes(focus);
    if (!typing && focus && focus !== before.focused && !onSelf) out.push(`焦点到了 ${focus}`);
    // 视口里新出现的文字（报错、结果）：按行比，去掉已经在新元素名字里、新提示和新弹窗里（上面报过了）、或者就是刚输入的内容
    const known = new Set(added.map((i) => i.name));
    const newNotices = (after.notices ?? []).filter((n) => !(before.notices ?? []).includes(n));
    const newDialogs = (after.dialogs ?? []).filter((d) => !bd.includes(d.name)).map((d) => d.text);
    const reported = (l: string) => newNotices.some((n) => n.includes(l)) || newDialogs.some((t) => t.includes(l));
    const typed = (opts.typed ?? '').trim();
    // 遮罩出现或消失时，摘录换成了弹窗里 / 整页的文字，逐行比只会把整段正文当成「新出现」
    const maskFlipped = !!before.masked !== !!after.masked;
    const fresh = maskFlipped
      ? []
      : after.text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length >= 2 && !before.text.includes(l) && !known.has(l) && !reported(l) && !(typed && typed.includes(l)));
    if (fresh.length) out.push(`新出现的文字：${fresh.slice(0, 4).map((l) => `「${l.slice(0, 80)}」`).join(' ')}`);
  }
  // 点开了选择文件窗口（已经拦下）时页面本来就不会变，下一步是 upload，别提醒「没点中」
  if (out.length === 0 && EXPECT_CHANGE.has(action) && !opts.chooser) {
    out.push('页面看不出变化：可能没点中、被挡住了，或者要等加载。别对同一处连点，先 screenshot 看一眼，或者 wait 一下再 snapshot。');
  }
  return out.slice(0, 12);
}

/** 拼进返回给模型的文字 */
export function formatChanges(lines: string[]): string {
  return lines.length ? `这一步之后的变化：\n${lines.map((l) => `- ${l}`).join('\n')}` : '';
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

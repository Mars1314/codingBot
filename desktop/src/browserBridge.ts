// 内置浏览器桥：主进程里跑一个只监听 127.0.0.1 的小服务，把服务端的请求交给「会话浏览器」。
// 服务端（班头/工人）通过这个桥打开网页、点击、输入、读页面、截图，页面对用户可见，且每个会话一个独立分区。
// 安全：只监听回环地址；必须带一次性 token；只允许 http/https；不开 nodeIntegration；禁止弹新窗口。
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrowserWindow } from 'electron';
import { BrowserQueue } from './browserQueue.js';
import { MAX_UPLOAD_FILES, isBrowserAction, ownerKey, readTarget } from './pageTools.js';
import type { Actor } from './pageTools.js';
import type { ActRequest, SessionBrowserManager } from './sessionBrowser.js';

import { getLang, tr } from './i18n.js';
import type { Lang } from './i18n.js';
export interface BridgeHandle {
  baseUrl: string;
  token: string;
  close: () => Promise<void>;
}

interface ShotBody {
  /** 会话（任务）id：每个会话一个浏览器，不共用 */
  taskId?: unknown;
  url?: unknown;
  width?: unknown;
  height?: unknown;
  waitMs?: unknown;
  scope?: unknown;
  runId?: unknown;
  sender?: unknown;
  actorLabel?: unknown;
  [key: string]: unknown;
}

interface BridgeOptions {
  /** 会话浏览器管理器；不传时桥只能做无状态的打开和审计（测试/降级用） */
  browsers?: SessionBrowserManager;
  /** 操控电脑（Windows）：不传就没有 /computer */
  computer?: { handle(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> };
  /** 看文档：把 Office / WPS 文档和 PDF 画成图片、取 PDF 文字；不传就没有 /office */
  office?: { handle(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> };
}

/** 输入的文字可能比较长（一段文案、一份 JSON），放宽到 64KB */
const MAX_BODY = 64 * 1024;
const DEFAULT_WAIT_MS = 800;
const MAX_WAIT_MS = 15_000;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error(tr('请求体太大')), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 可选数字：没传就是 undefined，传了就夹到范围里 */
function optNum(v: unknown, min: number, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, n));
}

function optStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v !== '' ? v.slice(0, max) : undefined;
}

function readTaskId(body: ShotBody): string {
  const id = String(body.taskId ?? '').trim();
  if (!id) throw Object.assign(new Error(tr('缺少会话 id（taskId）')), { status: 400 });
  return id;
}

function readActor(body: ShotBody): Actor {
  const scope = body.scope === 'worker' ? 'worker' : 'supervisor';
  const runId = typeof body.runId === 'string' && body.runId ? body.runId.slice(0, 80) : undefined;
  const label = optStr(body.actorLabel, 60);
  return { scope, ...(runId ? { runId } : {}), ...(label ? { label } : {}) };
}

function openOptions(parsed: ShotBody) {
  const url = String(parsed.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error(tr('网址必须是 http:// 或 https://')), { status: 400 });
  return {
    url,
    width: num(parsed.width, 1280, 320, 2400),
    height: num(parsed.height, 900, 240, 2400),
  };
}

function closedWhileQueued(): Error {
  return Object.assign(new Error(tr('浏览器已关闭，本次排队请求已取消')), { status: 409 });
}

/** 把请求体整理成一次浏览器操作；参数不合法时抛 400，错误文字直接给模型看 */
export function parseActRequest(body: ShotBody, fallbackAction?: 'open'): ActRequest {
  const taskId = readTaskId(body);
  const action = body.action === undefined && fallbackAction ? fallbackAction : body.action;
  if (!isBrowserAction(action)) {
    throw Object.assign(new Error(tr('action 只能是 open / snapshot / click / type / select / press / scroll / wait / screenshot / back / forward / reload / upload')), {
      status: 400,
    });
  }
  const req: ActRequest = { taskId, action, actor: readActor(body) };
  const target = readTarget(body);
  if (action === 'open') {
    const url = String(body.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error(tr('网址必须是 http:// 或 https:// 开头，收到的是：{p}', { p: url || tr('(空)') })), { status: 400 });
    req.url = url;
  }
  if (action === 'wait') {
    // wait 的 text / selector 是「等它出现」，不是操作目标
    const text = optStr(body.text, 200);
    const selector = optStr(body.selector, 500);
    if (text) req.waitText = text;
    else if (selector) req.waitSelector = selector;
  } else if (target) {
    req.target = target;
  }
  if (action === 'type') {
    if (typeof body.text !== 'string') throw Object.assign(new Error(tr('type 要传 text（要输入的文字，传空字符串表示清空）')), { status: 400 });
    req.text = body.text.slice(0, 20_000);
  }
  if (action === 'select') {
    const value = optStr(body.value, 200) ?? optStr(body.text, 200);
    if (!value) throw Object.assign(new Error(tr('select 要传 value（选项的文字或值）')), { status: 400 });
    req.value = value;
  }
  if (action === 'press') {
    const key = optStr(body.key, 40);
    if (!key) throw Object.assign(new Error(tr('press 要传 key，例如 Enter、Tab、Escape、Control+A')), { status: 400 });
    req.key = key;
  }
  if (action === 'upload') {
    // 要选的文件或文件夹：服务端已经换成本机绝对路径、核对过能不能传；单个字符串也认
    const list: unknown[] = Array.isArray(body.paths) ? body.paths : typeof body.paths === 'string' ? [body.paths] : [];
    if (list.length === 0 || list.some((p) => typeof p !== 'string' || !p.trim() || p.length > 1024)) {
      throw Object.assign(new Error(tr('upload 要传 paths：要选的文件或文件夹的路径')), { status: 400 });
    }
    if (list.length > MAX_UPLOAD_FILES) throw Object.assign(new Error(tr('一次最多选 {n} 个文件', { n: MAX_UPLOAD_FILES })), { status: 400 });
    req.paths = (list as string[]).map((p) => p.trim());
  }
  if (action === 'click' && !target && (typeof body.x !== 'number' || typeof body.y !== 'number')) {
    throw Object.assign(new Error(tr('click 要指定元素：ref（snapshot 里的编号）、label（看得见的文字）、selector，或者坐标 x / y')), { status: 400 });
  }
  const direction = optStr(body.direction, 10);
  if (direction) req.direction = direction;
  const x = optNum(body.x, 0, 10_000);
  const y = optNum(body.y, 0, 10_000);
  if (x !== undefined) req.x = x;
  if (y !== undefined) req.y = y;
  const amount = optNum(body.amount, 1, 20_000);
  if (amount !== undefined) req.amount = amount;
  const ms = optNum(body.ms, 0, MAX_WAIT_MS);
  if (ms !== undefined) req.ms = ms;
  const timeoutMs = optNum(body.timeoutMs, 500, 30_000);
  if (timeoutMs !== undefined) req.timeoutMs = timeoutMs;
  const width = optNum(body.width, 320, 2400);
  const height = optNum(body.height, 240, 2400);
  // open 的 width/height 只影响截图视口；没指定时跟着面板大小走
  if (width !== undefined) req.width = width;
  if (height !== undefined) req.height = height;
  const waitMs = optNum(body.waitMs, 0, MAX_WAIT_MS);
  if (waitMs !== undefined) req.waitMs = waitMs;
  if (typeof body.double === 'boolean') req.double = body.double;
  if (typeof body.force === 'boolean') req.force = body.force;
  if (typeof body.clear === 'boolean') req.clear = body.clear;
  if (typeof body.submit === 'boolean') req.submit = body.submit;
  if (typeof body.screenshot === 'boolean') req.screenshot = body.screenshot;
  // 这一步要达到什么：只用来显示（页面上的指针旁边、操作记录），截短、压成一行
  const intent = typeof body.intent === 'string' ? body.intent.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  if (intent) req.intent = intent;
  return req;
}

/** 降级：没有会话浏览器（例如只跑桌面桥的测试）时，用一次性不可见窗口截图，行为和旧版一致 */
async function shootStandalone(body: ShotBody): Promise<{ url: string; title: string; text: string; png: Buffer }> {
  const { url, width, height } = openOptions(body);
  const waitMs = num(body.waitMs, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, target) => {
      if (!/^https?:\/\//i.test(target)) e.preventDefault();
    });
    await win.loadURL(url);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const title = String(await win.webContents.executeJavaScript('document.title').catch(() => ''));
    const text = String(
      await win.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => ''),
    );
    const image = await win.webContents.capturePage();
    return { url: win.webContents.getURL() || url, title, text, png: image.toPNG() };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

async function inspectStandalone(body: ShotBody): Promise<AuditOutcome> {
  const { url, width, height } = openOptions(body);
  const waitMs = num(body.waitMs, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  try {
    // 内容区必须正好是要求的尺寸，不能把窗口边框算进去
    win.setContentSize(width, height);
    await win.loadURL(url);
    return await inspectInWindow(win, width, waitMs);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/**
 * 页面质量审计脚本：在页面里量真实几何，只报机器能判定的问题。
 * 故意不做"好不好看"的主观判断——那要人看；这里保证的是"没溢出、点得到、不叠、不空白、图没坏"。
 */
/** 审查脚本：问题说明按界面语言写（同一份结果给界面上的质量审查卡片，也回给模型） */
const auditScript = (lang: Lang): string => String.raw`(() => {
  const EN_UI = ${lang === 'en' ? 'true' : 'false'};
  const L = (zh, en) => (EN_UI ? en : zh);
  const issues = [];
  const de = document.documentElement;
  const vw = de.clientWidth;
  // 视口窄到不可能正常渲染，说明测量环境没拿到尺寸：先报错，别把每个元素都当成溢出
  if (vw < 50) {
    return {
      url: location.href,
      title: document.title || '',
      ok: false,
      issues: [{ kind: 'bad-viewport', detail: L('测量窗口宽度只有 ' + vw + 'px，这次结果不可信（内置浏览器没有拿到尺寸），不算通过也不代表页面有问题', 'The measuring window is only ' + vw + 'px wide, so this result is unreliable (the built-in browser got no size). It does not pass, but that does not mean the page has a problem') }],
      counts: { elements: 0, clickable: 0, textLen: 0, viewport: vw },
    };
  }
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const sel = (el) => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return tag + id + cls;
  };
  const all = Array.from(document.querySelectorAll('body *')).filter(vis);
  const clickables = all.filter((el) => /^(BUTTON|A|SELECT|INPUT|TEXTAREA|LABEL)$/.test(el.tagName) || el.getAttribute('role') === 'button');
  if (de.scrollWidth > vw + 1) {
    issues.push({ kind: 'h-overflow', detail: L('页面横向溢出 ' + (de.scrollWidth - vw) + 'px（视口 ' + vw + 'px）', 'The page overflows horizontally by ' + (de.scrollWidth - vw) + 'px (viewport ' + vw + 'px)') });
  }
  let tiny = 0;
  for (const el of clickables) {
    const r = el.getBoundingClientRect();
    if (r.height < 24 || r.width < 24) {
      tiny += 1;
      if (tiny <= 6) issues.push({ kind: 'tiny-target', selector: sel(el), detail: L('点击区 ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px，小于 24px', 'Click target is ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px, smaller than 24px') });
    }
  }
  let out = 0;
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    if (r.right > vw + 1) {
      out += 1;
      if (out <= 6) issues.push({ kind: 'out-of-view', selector: sel(el), detail: L('右边缘 ' + Math.round(r.right) + 'px 超出视口 ' + vw + 'px', 'Right edge at ' + Math.round(r.right) + 'px is past the ' + vw + 'px viewport') });
    }
  }
  const boxes = clickables.map((el) => ({ el, r: el.getBoundingClientRect() })).filter((b) => b.r.width > 0 && b.r.height > 0);
  let overlap = 0;
  for (let i = 0; i < boxes.length && overlap < 6; i += 1) {
    for (let j = i + 1; j < boxes.length && overlap < 6; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ox > 2 && oy > 2) {
        overlap += 1;
        issues.push({ kind: 'overlap', selector: sel(a.el) + ' × ' + sel(b.el), detail: L('点击区重叠 ' + Math.round(ox) + '×' + Math.round(oy) + 'px', 'Click targets overlap by ' + Math.round(ox) + '×' + Math.round(oy) + 'px') });
        break;
      }
    }
  }
  Array.from(document.images).filter((img) => img.complete && img.naturalWidth === 0 && vis(img)).slice(0, 3).forEach((img) => {
    issues.push({ kind: 'image-broken', selector: sel(img), detail: L('图片加载失败：' + String(img.getAttribute('src') || '').slice(0, 80), 'Image failed to load: ' + String(img.getAttribute('src') || '').slice(0, 80)) });
  });
  const textLen = (document.body && document.body.innerText ? document.body.innerText : '').trim().length;
  if (textLen === 0 && clickables.length === 0) issues.push({ kind: 'blank', detail: L('页面几乎是空白：没有文字也没有可点击元素', 'The page is almost blank: no text and nothing clickable') });
  // ---- 「细看不对劲」的几何规则：不靠模型审美，靠渲染事实 ----
  const clipAncestor = (el) => {
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      const s = getComputedStyle(p);
      // 只把 hidden / clip 当裁剪；auto / scroll 是正常滚动容器，不能把滚动区外元素误判为缺一块
      const clipX = s.overflowX === 'hidden' || s.overflowX === 'clip';
      const clipY = s.overflowY === 'hidden' || s.overflowY === 'clip';
      if (clipX || clipY) return { p: p, clipX: clipX, clipY: clipY };
      p = p.parentElement;
    }
    return null;
  };
  // 1) 被祖先裁掉一块：这就是「缺胳膊少腿」
  let clipped = 0;
  for (const el of all) {
    if (el.tagName === 'HTML' || el.tagName === 'BODY') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const c = clipAncestor(el);
    if (!c) continue;
    const pr = c.p.getBoundingClientRect();
    // 注意方向：是「元素超出父级裁剪框多少」，写反了就会把每个正常元素都当成被裁
    const cutX = c.clipX ? Math.max(0, pr.left - r.left) + Math.max(0, r.right - pr.right) : 0;
    const cutY = c.clipY ? Math.max(0, pr.top - r.top) + Math.max(0, r.bottom - pr.bottom) : 0;
    const cut = Math.max(cutX, cutY);
    if (cut > 4) {
      clipped += 1;
      if (clipped <= 4) issues.push({ kind: 'clipped', selector: sel(el), detail: L('被父级 ' + sel(c.p) + ' 裁掉 ' + Math.round(cut) + 'px（看着像缺一块）', 'Clipped by its parent ' + sel(c.p) + ' by ' + Math.round(cut) + 'px (looks like a piece is missing)') });
    }
  }
  // 2) 空图形/畸形图形：尺寸接近 0，或属性里有 NaN/Infinity
  //    注意：这类图形本来就「看不见」，不能从「可见元素」里找，得单独捞 SVG 图形
  let degenerate = 0;
  const svgShapes = document.querySelectorAll('svg path, svg rect, svg circle, svg ellipse, svg polygon, svg polyline, svg line, svg use');
  for (const el of svgShapes) {
    let bb = null;
    try { bb = el.getBBox(); } catch (err) { bb = null; }
    const attrs = ['d', 'points', 'transform', 'cx', 'cy', 'r', 'width', 'height'].map((a) => el.getAttribute(a) || '').join(' ');
    const bad = /NaN|Infinity/.test(attrs);
    const zero = !!bb && bb.width < 0.5 && bb.height < 0.5;
    if (bad || zero) {
      degenerate += 1;
      if (degenerate <= 4) issues.push({ kind: 'degenerate-shape', selector: sel(el), detail: L(bad ? '图形属性里有 NaN/Infinity，画出来是畸形的' : '图形尺寸接近 0，等于没画出来', bad ? 'The shape has NaN/Infinity attributes, so it renders distorted' : 'The shape is nearly zero-size, so nothing is really drawn') });
    }
  }
  // 3) 被盖住：可点元素的中心点最上层不是它自己
  // 3.5) 疑似穿模：一条直线画进了某个空心图形的内部（典型的「腿插进身体」「路穿过轮子」）
  //      只做提示，不做判决 —— 轮辐这类正常画法也会命中，所以文案写「疑似」，让模型再核一眼
  const segsOf = (el) => {
    const out = [];
    if (el.tagName === 'line') {
      out.push([Number(el.getAttribute('x1')), Number(el.getAttribute('y1')), Number(el.getAttribute('x2')), Number(el.getAttribute('y2'))]);
      return out;
    }
    const d = el.getAttribute('d') || '';
    if (!/^[\\sMLml0-9.,+-]+$/.test(d)) return out;
    const nums = d.match(/-?\\d*\\.?\\d+/g) || [];
    for (let i = 0; i + 3 < nums.length; i += 2) {
      out.push([Number(nums[i]), Number(nums[i + 1]), Number(nums[i + 2]), Number(nums[i + 3])]);
    }
    return out;
  };
  const distToSeg = (px, py, x1, y1, x2, y2) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (!len2) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  };
  let penetrates = 0;
  for (const svg of document.querySelectorAll('svg')) {
    const hollow = [];
    for (const c of svg.querySelectorAll('circle, ellipse')) {
      const cs = getComputedStyle(c);
      const isHollow = cs.fill === 'none' || Number(cs.fillOpacity) === 0;
      if (!isHollow) continue;
      const cx = Number(c.getAttribute('cx'));
      const cy = Number(c.getAttribute('cy'));
      const rx = Number(c.getAttribute('r') || c.getAttribute('rx'));
      const ry = Number(c.getAttribute('r') || c.getAttribute('ry'));
      if (![cx, cy, rx, ry].every((n) => Number.isFinite(n)) || rx <= 0) continue;
      hollow.push({ c: c, cx: cx, cy: cy, r: Math.min(rx, ry) });
    }
    if (!hollow.length) continue;
    for (const g of svg.querySelectorAll('line, path')) {
      for (const s of segsOf(g)) {
        if (!s.every((n) => Number.isFinite(n))) continue;
        for (const h of hollow) {
          if (h.c === g) continue;
          const inner = Math.min(
            distToSeg(h.cx, h.cy, s[0], s[1], s[0], s[1]),
            distToSeg(h.cx, h.cy, s[2], s[3], s[2], s[3]),
          );
          const closest = distToSeg(h.cx, h.cy, s[0], s[1], s[2], s[3]);
          const len = Math.hypot(s[2] - s[0], s[3] - s[1]);
          // 端点画进空心图形内部，或一条长线从图形中间穿过去
          const hit = inner < h.r - 1.5 || (closest < h.r - 1.5 && len > h.r);
          if (hit) {
            penetrates += 1;
            if (penetrates <= 3) {
              issues.push({ kind: 'penetrates', selector: sel(g), detail: L('这条线穿进了 ' + sel(h.c) + ' 内部（疑似穿模，请对照截图核对）', 'This line goes inside ' + sel(h.c) + ' (possible overlap; check it against the screenshot)') });
            }
          }
        }
      }
    }
  }
  let occluded = 0;
  // 3.8) 疑似悬空 / 陷进地面：画面里有一条横向的「地面线」，圆形部件的底边却没贴着它
  //      只对「横线 + 空心圆」这种最常见的构图有效，所以文案写「疑似」，让模型对图核对
  let floating = 0;
  for (const svg of document.querySelectorAll('svg')) {
    const grounds = [];
    for (const l of svg.querySelectorAll('line')) {
      if (l.getAttribute('transform')) continue;
      const x1 = Number(l.getAttribute('x1'));
      const y1 = Number(l.getAttribute('y1'));
      const x2 = Number(l.getAttribute('x2'));
      const y2 = Number(l.getAttribute('y2'));
      if (![x1, y1, x2, y2].every((n) => Number.isFinite(n))) continue;
      if (Math.abs(y1 - y2) > 1.5) continue; // 不是横线
      const box = svg.getBBox ? svg.getBBox() : null;
      const span = Math.abs(x2 - x1);
      if (box && span < box.width * 0.5) continue; // 太短，不像地面线
      grounds.push({ y: (y1 + y2) / 2, left: Math.min(x1, x2), right: Math.max(x1, x2) });
    }
    if (!grounds.length) continue;
    for (const c of svg.querySelectorAll('circle')) {
      if (c.getAttribute('transform')) continue;
      const cs = getComputedStyle(c);
      if (!(cs.fill === 'none' || Number(cs.fillOpacity) === 0)) continue;
      const radius = Number(c.getAttribute('r'));
      const cx = Number(c.getAttribute('cx'));
      const cy = Number(c.getAttribute('cy'));
      if (![radius, cx, cy].every((n) => Number.isFinite(n)) || radius < 5) continue;
      for (const g of grounds) {
        if (cx < g.left || cx > g.right) continue; // 这个圆不在这条线上
        const gap = g.y - (cy + radius);
        if (gap > 0.75 && gap <= 12) {
          floating += 1;
          if (floating <= 2) {
            issues.push({ kind: 'floating', selector: sel(c), detail: L('部件底部离下面那条横线还有 ' + Math.round(gap) + 'px（疑似悬空，不符合物理）', 'The bottom of this part is ' + Math.round(gap) + 'px above the line below it (possibly floating, physically odd)') });
          }
        } else if (gap < -2 && gap > -radius) {
          // 只算「陷进去一点」；线从圆心穿过属于穿模，交给 penetrates 报，不重复报
          floating += 1;
          if (floating <= 2) {
            issues.push({ kind: 'sunken', selector: sel(c), detail: L('部件底部穿过了下面那条横线 ' + Math.round(-gap) + 'px（疑似陷进地面）', 'The bottom of this part goes ' + Math.round(-gap) + 'px past the line below it (possibly sunk into the ground)') });
          }
        }
      }
    }
  }
  // 3.9) 左右不对称：并排的一对圆（轮子、眼睛、耳朵）半径或高度对不上
  let asymmetric = 0;
  for (const svg of document.querySelectorAll('svg')) {
    const circles = Array.from(svg.querySelectorAll('circle'))
      .filter((c) => !c.getAttribute('transform'))
      .map((c) => ({ el: c, r: Number(c.getAttribute('r')), cx: Number(c.getAttribute('cx')), cy: Number(c.getAttribute('cy')) }))
      .filter((c) => [c.r, c.cx, c.cy].every((n) => Number.isFinite(n)) && c.r > 4);
    for (let i = 0; i < circles.length; i += 1) {
      for (let j = i + 1; j < circles.length; j += 1) {
        const a = circles[i];
        const b = circles[j];
        const dx = Math.abs(a.cx - b.cx);
        const dy = Math.abs(a.cy - b.cy);
        const rMin = Math.min(a.r, b.r);
        const rMax = Math.max(a.r, b.r);
        // 只认「并排的一对」：水平分开 1.5 个半径以上，垂直基本同高
        if (dx < rMin * 1.5) continue;
        if (dy > Math.max(4, rMin * 0.35)) continue;
        const radiusGap = rMax - rMin;
        if (radiusGap > 1.5) {
          asymmetric += 1;
          if (asymmetric <= 2) {
            issues.push({ kind: 'asymmetric', selector: sel(b.el), detail: L('并排的两个圆半径不一致（' + Math.round(rMin) + ' vs ' + Math.round(rMax) + '），看着一大一小', 'Two side-by-side circles have different radii (' + Math.round(rMin) + ' vs ' + Math.round(rMax) + '), so one looks bigger') });
          }
        } else if (dy > 2) {
          asymmetric += 1;
          if (asymmetric <= 2) {
            issues.push({ kind: 'asymmetric', selector: sel(b.el), detail: L('并排的两个圆没对齐（差 ' + Math.round(dy) + 'px），看着一高一低', 'Two side-by-side circles are not aligned (off by ' + Math.round(dy) + 'px), so one looks higher') });
          }
        }
      }
    }
  }
  for (const el of clickables) {
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    // 跳过视口外的可点击元素，避免把首屏以下的按钮误判为被页面底部固定元素遮挡
    if (r.bottom < 0 || r.top > de.clientHeight || r.right < 0 || r.left > vw) continue;
    const cx = Math.min(Math.max(r.left + r.width / 2, 0), vw - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 0), Math.max(de.clientHeight, 1) - 1);
    let top = null;
    try { top = document.elementFromPoint(cx, cy); } catch (err) { top = null; }
    if (!top || top === el || el.contains(top)) continue;
    occluded += 1;
    if (occluded <= 4) issues.push({ kind: 'occluded', selector: sel(el), detail: L('中心点最上层是 ' + sel(top) + '，这个可点元素被盖住了', 'The topmost element at its center is ' + sel(top) + ', so this clickable element is covered') });
  }
  // 4) 文字被切：容器比文字小，读起来少字
  let textClip = 0;
  for (const el of all) {
    if (el.children.length > 0) continue;
    if (!(el.textContent || '').trim()) continue;
    const s = getComputedStyle(el);
    const clamp = s.webkitLineClamp && s.webkitLineClamp !== 'none';
    // 省略号、多行截断都是「设计如此」，不算被切；只有没做省略号却溢出的才是真被切
    if (clamp) continue;
    if (s.textOverflow === 'ellipsis') continue;
    const hidden = s.overflow === 'hidden' || s.overflowY === 'hidden' || s.overflowX === 'hidden';
    if (!hidden) continue;
    const cut = Math.max(el.scrollHeight - el.clientHeight, el.scrollWidth - el.clientWidth);
    if (cut > 4) {
      textClip += 1;
      if (textClip <= 4) issues.push({ kind: 'text-clipped', selector: sel(el), detail: L('文字被容器切掉 ' + Math.round(cut) + 'px', 'Text is cut off by its container by ' + Math.round(cut) + 'px') });
    }
  }
  return {
    url: location.href,
    title: document.title || '',
    ok: issues.length === 0,
    issues: issues.slice(0, 40),
    counts: { elements: all.length, clickable: clickables.length, textLen: textLen, viewport: vw },
  };
})()`;

export interface AuditOutcome {
  url: string;
  title: string;
  ok: boolean;
  issues: Array<{ kind: string; detail: string; selector?: string }>;
  counts: { elements: number; clickable: number; textLen: number; viewport: number };
  consoleErrors: number;
}

/** 在已打开的会话浏览器里量真实几何，返回结构化质量问题清单（不截图、不靠模型主观判断） */
async function inspectInWindow(win: BrowserWindow, width: number, waitMs: number): Promise<AuditOutcome> {
  let consoleErrors = 0;
  let loadError = '';
    // 控制台错误也算质量问题：页面报错通常意味着功能已经坏了
    win.webContents.on('console-message', (...args: unknown[]) => {
      const second = args[1] as unknown;
      const level = typeof second === 'object' && second !== null ? (second as { level?: unknown }).level : second;
      const isError = level === 3 || level === 'error' || String(level).toLowerCase() === 'error';
      if (isError) consoleErrors += 1;
    });
    win.webContents.on('render-process-gone', () => {
      consoleErrors += 1;
    });
    win.webContents.on('did-fail-load', (...args: unknown[]) => {
      const code = args[1];
      const desc = args[2];
      loadError = `${String(code)} ${String(desc)}`;
    });
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    // 页面可能还在渲染。不等到真正画出来就量，会把「空白」当成「零问题」——假 PASS。
    const drawable = async () => {
      try {
        return Boolean(
          await win.webContents.executeJavaScript(
            "document.readyState !== 'loading' && !!document.body && document.body.children.length > 0 && document.body.getBoundingClientRect().height > 0",
          ),
        );
      } catch {
        return false;
      }
    };
    let isReady = await drawable();
    for (let i = 0; i < 20 && !isReady; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      isReady = await drawable();
    }
    const raw = (await win.webContents.executeJavaScript(auditScript(getLang()))) as Partial<AuditOutcome> | undefined;
    const issues = Array.isArray(raw?.issues) ? raw!.issues! : [];
    const counts = raw?.counts ?? { elements: 0, clickable: 0, textLen: 0, viewport: width };
    // 审查脚本没返回结果、或页面压根没东西，都不能算通过
    if (!Array.isArray(raw?.issues)) {
      issues.push({ kind: 'audit-failed', detail: tr('审查脚本没有返回结果（页面可能崩溃或还没渲染），这次审查不算通过') });
    } else if (!isReady || (counts.elements ?? 0) === 0) {
      issues.push({ kind: 'not-ready', detail: tr('等待期间页面没有渲染出可视内容（空白或还在加载），这次审查不算通过') });
    }
    // 打不开的页面（404/500/连不上）也是一张能渲染的页面，不拦下来就会被当成「零问题」通过
    const pageTitle = String(raw?.title ?? '').trim();
    if (loadError) {
      issues.push({ kind: 'load-failed', detail: tr('页面没打开成功：{loadError}', { loadError }) });
    } else if (/^(error response|error|not found|bad gateway|service unavailable)$/i.test(pageTitle) || /^(404|500|502|503)\b/.test(pageTitle)) {
      issues.push({ kind: 'load-failed', detail: tr('打开的是一个报错页面（标题「{pageTitle}」），不是真正的界面', { pageTitle }) });
    } else if ((counts.textLen ?? 0) === 0 && (counts.elements ?? 0) <= 5) {
      issues.push({ kind: 'blank', detail: tr('页面上没有任何文字，元素也几乎为空——多半是白屏或加载失败') });
    }
    return {
      url: win.webContents.getURL(),
      title: String(raw?.title ?? ''),
      ok: issues.length === 0,
      issues,
      counts,
      consoleErrors,
    };
  }

export async function startBrowserBridge(opts: BridgeOptions = {}): Promise<BridgeHandle> {
  const token = randomBytes(16).toString('hex');
  // 同一个会话里同一个操作者的动作排队执行；不同操作者（班头、各个工人）各用各的标签页，可以同时进行
  const queue = new BrowserQueue();

  const server = http.createServer((req, res) => {
    const send = (status: number, payload: unknown) => {
      if (res.destroyed) return;
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };

    const ROUTES = ['/shot', '/act', '/audit', '/state', '/close', '/actions', '/computer', '/office'];
    if (req.method !== 'POST' || !ROUTES.includes(String(req.url))) return send(404, { error: tr('没有这个接口') });
    if (req.headers['x-bridge-token'] !== token) return send(403, { error: tr('令牌不对') });

    void (async () => {
      try {
        const raw = await readBody(req);
        let parsed: ShotBody = {};
        try {
          parsed = JSON.parse(raw) as ShotBody;
        } catch {
          return send(400, { error: tr('请求体不是合法 JSON') });
        }
        if (req.url === '/computer') {
          if (!opts.computer) return send(503, { error: tr('这个版本没有操控电脑') });
          const out = await opts.computer.handle(parsed);
          return send(out.status, out.body);
        }
        if (req.url === '/office') {
          if (!opts.office) return send(503, { error: tr('这个版本渲染不了文档') });
          const out = await opts.office.handle(parsed);
          return send(out.status, out.body);
        }
        const browsers = opts.browsers;
        if (req.url === '/actions') {
          const taskId = readTaskId(parsed);
          return send(200, { ok: true, actions: browsers?.getActions(taskId) ?? [] });
        }
        if (req.url === '/state' || req.url === '/close') {
          const taskId = readTaskId(parsed);
          if (!browsers) return send(503, { error: tr('会话浏览器没有启动') });
          if (req.url === '/close') {
            browsers.close(taskId);
            return send(200, { ok: true });
          }
          const shot = await browsers.capture(taskId);
          return send(200, { ok: true, open: browsers.has(taskId), snapshot: shot });
        }
        if (req.url === '/audit') {
          const taskId = readTaskId(parsed);
          const { url, width, height } = openOptions(parsed);
          const waitMs = num(parsed.waitMs, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);
          if (!browsers) return send(200, await inspectStandalone(parsed));
          const actor = readActor(parsed);
          const wasOpen = browsers.has(taskId);
          const result = await queue.run(`${taskId}|${ownerKey(actor)}`, () => {
            if (res.destroyed) return Promise.resolve(null);
            if (wasOpen && !browsers.has(taskId)) throw closedWhileQueued();
            return browsers.inspect(taskId, { url, width, height, waitMs, script: auditScript(getLang()), actor });
          });
          return send(200, result);
        }

        // /shot 是旧接口，等于 action=open
        const act = parseActRequest(parsed, req.url === '/shot' ? 'open' : undefined);
        if (!browsers) {
          if (act.action !== 'open') return send(503, { error: tr('会话浏览器没有启动，只能打开网页截图') });
          const out = await shootStandalone(parsed);
          const png = out.png.toString('base64');
          return send(200, { ok: true, action: 'open', url: out.url, title: out.title, page: out.text, text: out.text, image: png, imageMime: 'image/png', png });
        }
        // 排队期间模型取消了请求（连接断了），或用户把这个会话的浏览器关掉了，就不再为旧请求重新打开它
        const wasOpen = browsers.has(act.taskId);
        const result = await queue.run(`${act.taskId}|${ownerKey(act.actor)}`, async () => {
          if (res.destroyed) return null;
          if (wasOpen && !browsers.has(act.taskId)) throw closedWhileQueued();
          return browsers.act(act);
        });
        if (!result) return;
        const image = result.shot ? result.shot.data.toString('base64') : undefined;
        return send(200, {
          ok: true,
          action: result.action,
          tabId: result.tabId,
          tabOwner: result.tabOwner,
          url: result.url,
          title: result.title,
          message: result.message,
          ...(result.changes ? { changes: result.changes } : {}),
          page: result.page,
          text: result.page,
          viewport: result.viewport,
          ...(image && result.shot
            ? { image, imageMime: result.shot.mime, imageWidth: result.shot.width, imageHeight: result.shot.height, png: image }
            : {}),
          ...(result.shotNote ? { shotNote: result.shotNote } : {}),
          ...(result.shotError ? { shotError: result.shotError } : {}),
          actions: result.actions,
        });
      } catch (e) {
        const err = e as Error & { status?: number; actions?: unknown };
        return send(err.status ?? 500, { error: err.message.slice(0, 600), ...(Array.isArray(err.actions) ? { actions: err.actions } : {}) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

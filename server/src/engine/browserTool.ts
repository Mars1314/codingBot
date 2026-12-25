// 内置浏览器：让班头和工人在用户看得见的浏览器面板里打开网页、点击、输入、滚动、读页面、截图，做真实的界面验证。
// 真正的浏览器内核是桌面版的 Electron（应用自带 Chromium）；服务端通过本机回环桥接进程调用它，
// 所以没有安装 Chrome/Edge 的机器也能用。桥接不可用时（例如只跑 server）会明确报错而不是假装成功。
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AttachmentMeta, Scope, UiEvent } from '../types.js';
import { MAX_UPLOAD_PATHS, resolveUploadPaths } from './uploadPaths.js';
import type { UploadScope } from './uploadPaths.js';

export interface BrowserBridge {
  baseUrl: string;
  token: string;
}

export interface BrowserToolCtx {
  taskId: () => string;
  /** 把截图存成任务附件，返回元数据（界面据此显示图片） */
  saveShot: (taskId: string, image: Buffer, name: string) => Promise<AttachmentMeta>;
  onEvent: (e: UiEvent) => void;
  scope: () => { scope: Scope; runId?: string };
  /** 浏览器面板标签页上显示的操作者名字，例如「工人·改登录页」 */
  actorLabel?: () => string;
  /**
   * 截图能不能作为图片交给当前模型：设置里勾了「支持看图」并且网关没拒收过工具结果里的图片。
   * 不传按不能处理：图片只存成附件给用户看，模型只拿文字。
   */
  imagesOk?: () => boolean;
  /** upload 能传哪些文件（工作目录、项目目录、附件；完全访问模式下别处也行）。不传就不能 upload */
  uploadScope?: () => UploadScope;
  /** 测试可注入；不传则走发现逻辑 */
  bridge?: () => BrowserBridge | null;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const TEXT_EXCERPT = 1500;

export const BROWSER_TOOL_ACTIONS = [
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
type Action = (typeof BROWSER_TOOL_ACTIONS)[number];

/** 找桌面版留下的桥接地址：先看环境变量，再看数据目录里的发现文件 */
export function findBrowserBridge(): BrowserBridge | null {
  const base = process.env.CODINGBOT_BROWSER_BRIDGE;
  const token = process.env.CODINGBOT_BROWSER_TOKEN;
  if (base && token) return { baseUrl: base.replace(/\/+$/, ''), token };
  const home = process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'browser-bridge.json'), 'utf8')) as Partial<BrowserBridge>;
    if (typeof raw.baseUrl === 'string' && typeof raw.token === 'string' && raw.baseUrl && raw.token) {
      return { baseUrl: raw.baseUrl.replace(/\/+$/, ''), token: raw.token };
    }
  } catch {
    /* 没有就是没有 */
  }
  return null;
}

const NO_BRIDGE_HINT =
  '这台机器上没有可用的内置浏览器（内置浏览器由桌面版提供）。可以改用 run_check 做静态检查，或让用户自己在界面里打开看。';

const DESCRIPTION = `操作内置浏览器。页面显示在用户看得见的浏览器面板里（外网网站的登录状态所有会话共用，用户登录过的网站你打开就是登录着的；本机和内网地址（localhost、127.0.0.1、192.168.x.x 等）每个会话各用各的 Cookie；你有自己的标签页，不会和别的工人抢页面）。
用法：先 open 打开网址，返回里有「可操作元素」列表，每个元素前面的 [编号] 就是 ref；再用 click / type / select 按 ref 操作。每次操作后都会返回新的元素列表，页面变了就用新编号。
做法（一步一步来，每步都核对）：
1. 每次 click / type / select / press 都带上 intent：一句话说这一步要达到什么，例如「给文章加上『浏览器插件』标签」。它显示在页面上的指针旁边，用户看得懂你在干什么。
2. 做完先看返回里的「这一步之后的变化」：该弹出的弹窗、下拉选项、提示有没有出现，有没有报错。写着「页面看不出变化」就是没点中或者还没加载完：先 screenshot 看一眼或 wait 一下，别对同一处连点。
3. 结果不对就撤掉重来：填错了重新 type（默认先清空）；标签、选项加错了点它的 ×（列表里写成 "× · 标签名"）去掉；弹窗开错了 press Escape；跳错了页面 back。
4. 列表开头有「弹窗 / 浮层」时先处理最上面的那个，它里面的元素排在最前；别去点被它盖住的东西。
5. 自己画的下拉框、标签选择器：先 click 打开，再从「新出现的元素」里点选项；带联想的输入框 type 之后等候选项出来再点，不要直接按回车碰运气。
6. 发布、提交、付款、删除这类撤不回的操作：先 screenshot 核对要提交的内容，没问题再点，点完看提示或地址确认成功了。
7. 要登录、扫码、输验证码时停下来，请用户在浏览器面板里自己操作（面板上有「我来接手」），不要猜账号密码。用户接手期间浏览器会拒绝你的操作，这时别再调用，等用户交还。
- open：url 必填。可以打开外网，也可以打开自己在本地启动的服务（如 http://127.0.0.1:5173/）。默认附一张截图。
- snapshot：重新读一遍页面（元素编号、滚动位置、正文摘录）。
- click：ref / label（看得见的文字）/ selector（CSS）三选一，或者 x、y 坐标（截图上的像素位置）。被弹窗挡住时会报出来，不会盲点；double=true 双击。
- type：在 ref / label / selector 指定的输入框里填 text（默认先清空原内容，clear=false 改成追加）；submit=true 填完按回车。不指定元素时输入到当前焦点。
- select：在下拉框（select 元素）里选 value 那一项（按选项文字或值匹配）。
- upload：给网页的上传控件选文件或文件夹，不会弹出系统的选择文件窗口（那个窗口你操作不了，别去等它）。paths 写路径数组（绝对路径或相对工作目录，最多 ${MAX_UPLOAD_PATHS} 个）；ref / label / selector 指定上传按钮、上传区域或文件输入框，页面上只有一个上传控件时可以不指定。选文件夹的控件 paths 只写一个文件夹。用 showOpenFilePicker / showDirectoryPicker 打开选择窗口的网站一样用 upload。跨域内嵌页面（iframe）里的上传控件：不指定元素、给 selector 或按钮文字 label，或者给截图上的 x / y。click 点开了上传按钮时选择窗口会被拦下，接着直接 upload、不指定元素。能传工作目录、项目目录里的文件和用户在对话里附上的文件（直接用附件路径，网页收到的是原来的文件名）；别处的文件只有「完全访问」模式下能传，否则请用户在对话里附上。
- press：key，例如 Enter、Tab、Escape、Backspace、ArrowDown、Control+A。
- scroll：direction=down/up/left/right，amount 像素（默认一屏）；或传 ref / label 滚到那个元素。
- wait：等 text（文字出现）或 selector（元素出现），最多 timeoutMs（默认 10 秒）；或者只等 ms 毫秒。
- screenshot：截一张图。width / height 指定视口时临时按这个尺寸排版再拍（比如 1280 和 375 各看一次），拍完恢复，页面状态不丢。
- back / forward / reload：后退、前进、刷新。
截图会作为图片返回（当前模型能看图时你能直接看到）；click / type 等动作默认不截图，需要时传 screenshot=true 或单独调 screenshot。
回答用户时用一句话说明你在浏览器里做了什么、看到了什么，不要只丢一个截图。`;

function asAction(v: unknown, hasUrl: boolean): Action | null {
  if (v === undefined || v === null || v === '') return hasUrl ? 'open' : 'snapshot';
  return (BROWSER_TOOL_ACTIONS as readonly string[]).includes(String(v)) ? (String(v) as Action) : null;
}

const ACTION_TEXT: Record<Action, string> = {
  open: '打开网页',
  snapshot: '读页面',
  click: '点击',
  type: '输入',
  select: '选择',
  press: '按键',
  scroll: '滚动',
  wait: '等待',
  screenshot: '截图',
  back: '后退',
  forward: '前进',
  reload: '刷新',
  upload: '上传文件',
};

interface BridgeReply {
  ok?: boolean;
  url?: string;
  title?: string;
  message?: string;
  page?: string;
  /** 这一步之后页面变了什么（桌面版已经排好版的几行字） */
  changes?: string;
  text?: string;
  tabOwner?: string;
  viewport?: { width?: number; height?: number };
  image?: string;
  imageMime?: string;
  imageWidth?: number;
  imageHeight?: number;
  png?: string;
  shotNote?: string;
  shotError?: string;
  error?: string;
}

export function createBrowserTool(ctx: BrowserToolCtx) {
  return defineTool({
    name: 'browser',
    label: '浏览器',
    description: DESCRIPTION,
    parameters: Type.Object({
      action: Type.Optional(
        Type.Union(
          BROWSER_TOOL_ACTIONS.map((a) => Type.Literal(a)),
          { description: '要做的事，默认 open（传了 url 时）或 snapshot' },
        ),
      ),
      url: Type.Optional(Type.String({ description: 'open 用：要打开的网址，必须是 http:// 或 https://' })),
      ref: Type.Optional(Type.Number({ description: '元素编号：open / snapshot 返回的列表里 [编号]' })),
      label: Type.Optional(Type.String({ description: '按看得见的文字找元素（按钮文字、输入框的标签或占位提示）' })),
      selector: Type.Optional(Type.String({ description: 'CSS 选择器；wait 时表示等这个元素出现' })),
      text: Type.Optional(Type.String({ description: 'type 用：要输入的文字；wait 时表示等这段文字出现' })),
      value: Type.Optional(Type.String({ description: 'select 用：要选的选项文字或值' })),
      paths: Type.Optional(
        Type.Array(Type.String(), {
          description: `upload 用：要选的文件或文件夹路径（绝对路径，或相对工作目录的路径），最多 ${MAX_UPLOAD_PATHS} 个；选文件夹的控件只写一个文件夹`,
        }),
      ),
      key: Type.Optional(Type.String({ description: 'press 用：按键，如 Enter、Tab、Escape、Control+A' })),
      direction: Type.Optional(Type.String({ description: 'scroll 用：down / up / left / right' })),
      amount: Type.Optional(Type.Number({ description: 'scroll 用：滚动多少像素，默认一屏' })),
      x: Type.Optional(Type.Number({ description: 'click / upload 用：按坐标点（截图上的像素）' })),
      y: Type.Optional(Type.Number({ description: 'click / upload 用：按坐标点（截图上的像素）' })),
      double: Type.Optional(Type.Boolean({ description: 'click 用：双击' })),
      force: Type.Optional(Type.Boolean({ description: 'click 用：元素被挡住也照点' })),
      clear: Type.Optional(Type.Boolean({ description: 'type 用：先清空原内容，默认 true' })),
      submit: Type.Optional(Type.Boolean({ description: 'type 用：输入后按回车' })),
      ms: Type.Optional(Type.Number({ description: 'wait 用：只等这么多毫秒（最多 15000）' })),
      timeoutMs: Type.Optional(Type.Number({ description: 'wait 用：最多等多久，默认 10000' })),
      width: Type.Optional(Type.Number({ description: 'open / screenshot 用：截图视口宽度（不传就是面板当前大小）' })),
      height: Type.Optional(Type.Number({ description: 'open / screenshot 用：截图视口高度' })),
      waitMs: Type.Optional(Type.Number({ description: 'open 用：打开后再多等多久（毫秒），页面有动画时可加大' })),
      screenshot: Type.Optional(Type.Boolean({ description: '这一步做完要不要附截图；open / screenshot 默认要，其它默认不要' })),
      intent: Type.Optional(
        Type.String({ description: '这一步要达到什么，一句话（不超过 40 字），例如「搜索框里输入关键词找到浏览器插件标签」。显示在页面上的指针旁边给用户看' }),
      ),
    }),
    executionMode: 'sequential',
    execute: async (_id, params, signal) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });
      const p = params as Record<string, unknown>;

      const url = typeof p.url === 'string' ? p.url.trim() : '';
      const action = asAction(p.action, !!url);
      if (!action) return fail(`action 只能是 ${BROWSER_TOOL_ACTIONS.join(' / ')}`);
      if (action === 'open' && !/^https?:\/\//i.test(url)) return fail(`网址必须是 http:// 或 https:// 开头，收到的是：${url || '(空)'}`);

      const bridge = ctx.bridge ? ctx.bridge() : findBrowserBridge();
      if (!bridge) return fail(NO_BRIDGE_HINT);

      // 网页拿到文件就能传走：先核对能不能传，换成本机绝对路径再交给桌面版
      let uploadPaths: string[] | undefined;
      if (action === 'upload') {
        if (!ctx.uploadScope) return fail('上传文件没成功：这里不能用 upload');
        try {
          uploadPaths = resolveUploadPaths(p.paths, ctx.uploadScope());
        } catch (e) {
          return fail(`上传文件没成功：${e instanceof Error ? e.message : String(e)}`);
        }
      }

      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort);
      const waitBudget = action === 'wait' ? Math.min(30_000, Number(p.timeoutMs ?? p.ms ?? 10_000) || 10_000) : 0;
      const timer = setTimeout(() => controller.abort(), (ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS) + waitBudget);
      const scope = ctx.scope();
      const body: Record<string, unknown> = { taskId: ctx.taskId(), action, scope: scope.scope };
      if (scope.runId) body.runId = scope.runId;
      const label = ctx.actorLabel?.();
      if (label) body.actorLabel = label;
      for (const k of ['url', 'ref', 'label', 'selector', 'text', 'value', 'key', 'direction', 'amount', 'x', 'y', 'double', 'force', 'clear', 'submit', 'ms', 'timeoutMs', 'width', 'height', 'waitMs', 'screenshot', 'intent']) {
        if (p[k] !== undefined) body[k] = p[k];
      }
      if (uploadPaths) body.paths = uploadPaths;

      try {
        const res = await fetch(`${bridge.baseUrl}/act`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-bridge-token': bridge.token },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const raw = await res.text();
        let data: BridgeReply = {};
        try {
          data = JSON.parse(raw) as BridgeReply;
        } catch {
          return fail(`内置浏览器返回了无法解析的内容（HTTP ${res.status}）：${raw.slice(0, 200)}`);
        }
        if (!res.ok) {
          const why = data.error ?? raw.slice(0, 300);
          return fail(`${ACTION_TEXT[action]}没成功：${why}`);
        }

        const title = (data.title ?? '').trim() || '(无标题)';
        const pageText = String(data.page ?? data.text ?? '');
        const imageB64 = data.image ?? data.png;
        const mime = data.imageMime === 'image/png' ? 'image/png' : 'image/jpeg';
        let meta: AttachmentMeta | null = null;
        if (imageB64) {
          const img = Buffer.from(imageB64, 'base64');
          if (img.length > 0) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            meta = await ctx.saveShot(ctx.taskId(), img, `browser-${stamp}.${mime === 'image/png' ? 'png' : 'jpg'}`);
            ctx.onEvent({
              t: 'browser_shot',
              ...scope,
              url: data.url ?? url,
              title,
              attachment: meta,
              text: excerpt(pageText),
            });
          }
        }

        const lines = [`${data.message ?? ACTION_TEXT[action]}（${data.tabOwner ? `${data.tabOwner}的标签页，` : ''}用户在浏览器面板里看得到）`];
        // 先说变了什么，再给完整的页面摘要：模型先核对这一步有没有达到目的
        if (typeof data.changes === 'string' && data.changes.trim()) lines.push(data.changes.trim());
        if (pageText) lines.push(pageText);
        const withImage = !!(imageB64 && meta && ctx.imagesOk?.());
        if (meta) {
          const size = data.imageWidth && data.imageHeight ? `${data.imageWidth}×${data.imageHeight}，` : '';
          lines.push(
            withImage
              ? `截图（${size}已显示在对话里，附件 ${meta.id}）见下图。坐标和 click 的 x / y 一致。`
              : `截图（${size}附件 ${meta.id}）已显示在对话里给用户看；当前模型收不了图片，请以上面的页面摘要为准。`,
          );
          if (data.shotNote) lines.push(data.shotNote);
        } else if (data.shotError) {
          lines.push(`这次没截到图：${data.shotError}`);
        }
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          { type: 'text', text: lines.join('\n') },
        ];
        if (withImage && imageB64) content.push({ type: 'image', data: imageB64, mimeType: mime });
        return { content, details: {} };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (controller.signal.aborted) return fail(`内置浏览器操作超时或被中止：${msg}`);
        return fail(`内置浏览器调用失败：${msg}`);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  });
}

/** 截图卡片下面给人看的一小段正文：取页面摘要里「正文摘录」之后的部分 */
function excerpt(page: string): string {
  const i = page.indexOf('正文摘录：');
  const body = i >= 0 ? page.slice(i + '正文摘录：'.length) : page;
  return body.replace(/\s+/g, ' ').trim().slice(0, TEXT_EXCERPT);
}

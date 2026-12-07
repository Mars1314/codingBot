// 内置浏览器：让打工模型能打开链接、或者打开本地刚启动的服务，截图 + 读页面文字来做真实界面验证。
// 真正的浏览器内核是桌面版的 Electron（应用自带 Chromium）；服务端通过本机回环桥接进程调用它，
// 所以没有安装 Chrome/Edge 的机器也能用。桥接不可用时（例如只跑 server）会明确报错而不是假装成功。
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AttachmentMeta, Scope, UiEvent } from '../types.js';

export interface BrowserBridge {
  baseUrl: string;
  token: string;
}

export interface BrowserToolCtx {
  taskId: () => string;
  /** 把截图存成任务附件，返回元数据（界面据此显示图片） */
  saveShot: (taskId: string, png: Buffer, name: string) => Promise<AttachmentMeta>;
  onEvent: (e: UiEvent) => void;
  scope: () => { scope: Scope; runId?: string };
  /** 测试可注入；不传则走发现逻辑 */
  bridge?: () => BrowserBridge | null;
  timeoutMs?: number;
}

/** 桌面版返回的一步操作（会话浏览器看得见，同时记进对话） */
interface BridgeAction {
  kind?: unknown;
  detail?: unknown;
  url?: unknown;
  title?: unknown;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const TEXT_EXCERPT = 1500;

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

export function createBrowserTool(ctx: BrowserToolCtx) {
  return defineTool({
    name: 'browser',
    label: '打开网页',
    description:
      '用内置浏览器打开一个网址，页面会出现在用户看得见的浏览器窗口里（每个会话一个独立浏览器，Cookies 和登录态互不共享），同时截图并读回页面标题和正文。可以打开外网链接，也可以打开自己刚在本地启动的服务（如 http://127.0.0.1:5173）来做真实界面验证。回答用户时要写清这次在浏览器里打开了什么、看到什么。',
    parameters: Type.Object({
      url: Type.String({ description: '要打开的网址，必须是 http:// 或 https://，例如 http://127.0.0.1:5173/' }),
      width: Type.Optional(Type.Number({ description: '视口宽度，默认 1280' })),
      height: Type.Optional(Type.Number({ description: '视口高度，默认 900' })),
      waitMs: Type.Optional(Type.Number({ description: '打开后等多久再截图（毫秒），默认 800，页面有动画时可加大' })),
    }),
    executionMode: 'sequential',
    execute: async (_id, params, signal) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });

      const url = String(params.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return fail(`网址必须是 http:// 或 https:// 开头，收到的是：${url || '(空)'}`);

      const bridge = ctx.bridge ? ctx.bridge() : findBrowserBridge();
      if (!bridge) return fail(NO_BRIDGE_HINT);

      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort);
      const timer = setTimeout(() => controller.abort(), ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      try {
        const res = await fetch(`${bridge.baseUrl}/shot`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-bridge-token': bridge.token },
          body: JSON.stringify({
            taskId: ctx.taskId(),
            url,
            width: Number(params.width ?? 1280),
            height: Number(params.height ?? 900),
            waitMs: Number(params.waitMs ?? 800),
          }),
          signal: controller.signal,
        });
        const raw = await res.text();
        if (!res.ok) return fail(`内置浏览器打不开这个网址（HTTP ${res.status}）：${raw.slice(0, 300)}`);

        let data: { png?: string; title?: string; text?: string; url?: string; actions?: BridgeAction[] } = {};
        try {
          data = JSON.parse(raw) as typeof data;
        } catch {
          return fail(`内置浏览器返回了无法解析的内容：${raw.slice(0, 200)}`);
        }
        if (!data.png) return fail('内置浏览器没有返回截图：' + raw.slice(0, 200));

        const png = Buffer.from(data.png, 'base64');
        if (png.length === 0) return fail('截图字节为空，可能是页面加载失败');

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const meta = await ctx.saveShot(ctx.taskId(), png, `browser-${stamp}.png`);
        const title = (data.title ?? '').trim() || '(无标题)';
        const text = (data.text ?? '').replace(/\s+/g, ' ').trim();
        // 步骤记录由桌面端会话浏览器直接上报（/api/tasks/:id/browser-actions），这里只用来给模型拼文字
        const actions = Array.isArray(data.actions) ? data.actions : [];
        ctx.onEvent({
          t: 'browser_shot',
          ...ctx.scope(),
          url: data.url ?? url,
          title,
          attachment: meta,
          text: text.slice(0, TEXT_EXCERPT),
        });

        const lines = [
          `已在用户可见的内置浏览器里打开 ${data.url ?? url}`,
          `标题：${title}`,
          `截图已保存并显示在对话里（附件 ${meta.id}，${Math.round(png.length / 1024)} KB）`,
        ];
        if (actions.length > 0) {
          lines.push(`浏览器步骤：${actions.map((a) => `${a.kind ?? 'open'} ${String(a.url ?? '')}`.trim()).join(' → ')}`);
        }
        if (text) lines.push(`正文开头：${text.slice(0, TEXT_EXCERPT)}`);
        lines.push('回答用户时请用一句话说明这次在浏览器里打开了什么页面，不要只丢一个截图。');
        return { content: [{ type: 'text' as const, text: lines.join('\n') }], details: {} };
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

// 页面质量审查：不是"模型看一眼觉得还行"，而是真的打开页面、量每个元素的几何位置，
// 用可复现的规则判定质量（溢出/过小点击区/重叠/空页/图片失败/控制台报错）。
// 主模型审查阶段和打工模型自检阶段都用它，这样"做得好不好"有统一标准。
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AuditCounts, AuditIssue, Scope, UiEvent } from '../types.js';

import { findBrowserBridge } from './browserTool.js';
import type { BrowserBridge } from './browserTool.js';

export interface PageAuditResult {
  url: string;
  title: string;
  ok: boolean;
  issues: AuditIssue[];
  counts?: AuditCounts;
  consoleErrors: number;
}

export interface PageAuditCtx {
  /** 会话（任务）id：审计和 browser 工具用同一份会话浏览器，用户看得到 */
  taskId: () => string;
  onEvent: (e: UiEvent) => void;
  scope: () => { scope: Scope; runId?: string };
  /** 浏览器面板标签页上显示的操作者名字：审查的页面在操作者自己的标签页里打开 */
  actorLabel?: () => string;
  /** 测试可注入；不传则走发现逻辑 */
  bridge?: () => BrowserBridge | null;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_ISSUES_SHOWN = 20;
const MAX_WARNINGS_SHOWN = 12;

/**
 * 必修问题：渲染事实明确、几乎不会误报的几类，有一条就判不通过。
 * 其余（超出视口、点击区偏小、被父级裁剪、文字被切、疑似穿模 / 悬空 / 不对称 / 图形尺寸为 0）是「建议核对」：
 * 本机真实记录里 inspect_page 110 次有 70% 判不通过，其中大量是这类推测规则和正常写法的误报（轮播、滑出菜单、图标按钮、SVG 图标），
 * 模型为了「清零」去改并不存在的问题，既慢又可能改坏。它们照样列出来给模型对照截图判断，但不挡收工。
 */
export const MUST_FIX_KINDS = new Set([
  'blank',
  'load-failed',
  'audit-failed',
  'not-ready',
  'bad-viewport',
  'h-overflow',
  'image-broken',
  'overlap',
  'occluded',
]);

export function issueLevel(kind: string): 'error' | 'warn' {
  return MUST_FIX_KINDS.has(kind) ? 'error' : 'warn';
}

const NO_BRIDGE_HINT =
  '这台机器上没有可用的内置浏览器（内置浏览器由桌面版提供，需要应用正在运行）。有界面的工单不能只靠"编译通过"验收：让用户打开桌面版后重试，或先用 run_check 做静态检查，并在总结里如实说明界面质量没有实测。';

/** 调桌面版桥的 /audit，拿回结构化问题清单 */
export async function auditPage(
  body: { taskId: string; url: string; width?: number; height?: number; waitMs?: number },
  bridge: BrowserBridge,
  opts: { timeoutMs?: number; signal?: AbortSignal; scope?: Scope; runId?: string; actorLabel?: string } = {},
): Promise<PageAuditResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${bridge.baseUrl}/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-token': bridge.token },
      body: JSON.stringify({
        taskId: body.taskId,
        url: body.url,
        width: body.width ?? 1280,
        height: body.height ?? 900,
        waitMs: body.waitMs ?? 800,
        scope: opts.scope ?? 'supervisor',
        ...(opts.runId ? { runId: opts.runId } : {}),
        ...(opts.actorLabel ? { actorLabel: opts.actorLabel } : {}),
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`内置浏览器审计失败（HTTP ${res.status}）：${raw.slice(0, 300)}`);
    let data: Partial<PageAuditResult> = {};
    try {
      data = JSON.parse(raw) as Partial<PageAuditResult>;
    } catch {
      throw new Error(`内置浏览器返回了无法解析的内容：${raw.slice(0, 200)}`);
    }
    const issues = (Array.isArray(data.issues) ? data.issues : []).map((i) => ({ ...i, level: issueLevel(String(i.kind)) }));
    return {
      url: String(data.url ?? body.url),
      title: String(data.title ?? ''),
      // 只看必修问题：建议核对项不挡收工。桥自己报的 ok 不作数，按问题清单重新判
      ok: !issues.some((i) => i.level === 'error'),
      issues,
      ...(data.counts ? { counts: data.counts } : {}),
      consoleErrors: Number(data.consoleErrors ?? 0),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export function createPageAuditTool(ctx: PageAuditCtx) {
  return defineTool({
    name: 'inspect_page',
    label: '质量审查',
    description:
      '打开一个网址做结构化的界面质量审查：量每个元素的真实位置和尺寸，检查横向溢出、超出视口、点击区过小、点击区重叠、空页面、图片加载失败、控制台报错。返回 PASS/FAIL 和问题清单。审查界面工单必须用它，不能只信打工的汇报。' +
      '\n还会抓「细看才看得出来」的结构毛病：clipped（被父级裁掉一块，典型就是缺胳膊少腿）、degenerate-shape（图形尺寸为 0 或属性里带 NaN，等于没画出来 / 画畸形了）、occluded（可点元素被别的元素盖住）、text-clipped（文字被容器切掉）、penetrates（线条从别的图形内部穿过去，典型就是穿模）、floating / sunken（部件底部没贴住下面那条地面线，悬空或陷进去）、asymmetric（并排的一对圆一大一小或一高一低）。penetrates / floating / sunken / asymmetric 都只是疑似：轮辐、装饰线这类正常画法也会命中，要对着截图确认。图形、插画、动画类界面必须用它，并且换个更窄的宽度再跑一次。',
    parameters: Type.Object({
      url: Type.String({ description: '要审查的网址，必须是 http:// 或 https://，例如 http://127.0.0.1:5173/' }),
      width: Type.Optional(Type.Number({ description: '视口宽度，默认 1280。窄屏适配要另跑一次 1280×720' })),
      height: Type.Optional(Type.Number({ description: '视口高度，默认 900' })),
      waitMs: Type.Optional(Type.Number({ description: '打开后等多久再审计（毫秒），默认 800' })),
    }),
    executionMode: 'sequential',
    execute: async (_id, params, signal) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {}, isError: true });

      const url = String(params.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return fail(`网址必须是 http:// 或 https:// 开头，收到的是：${url || '(空)'}`);

      const bridge = ctx.bridge ? ctx.bridge() : findBrowserBridge();
      if (!bridge) return fail(NO_BRIDGE_HINT);

      try {
        const out = await auditPage(
          { taskId: ctx.taskId(), url, ...(params.width ? { width: Number(params.width) } : {}), ...(params.height ? { height: Number(params.height) } : {}), ...(params.waitMs ? { waitMs: Number(params.waitMs) } : {}) },
          bridge,
          {
            timeoutMs: ctx.timeoutMs,
            scope: ctx.scope().scope,
            ...(ctx.scope().runId ? { runId: ctx.scope().runId } : {}),
            ...(ctx.actorLabel ? { actorLabel: ctx.actorLabel() } : {}),
            ...(signal ? { signal } : {}),
          },
        );
        ctx.onEvent({
          t: 'audit',
          ...ctx.scope(),
          url: out.url,
          ...(out.title ? { title: out.title } : {}),
          ok: out.ok,
          issues: out.issues,
          ...(out.counts ? { counts: out.counts } : {}),
          ...(out.consoleErrors ? { consoleErrors: out.consoleErrors } : {}),
        });

        const counts = out.counts;
        const head = counts
          ? `视口 ${counts.viewport}px，检查了 ${counts.elements} 个元素（${counts.clickable} 个可点击），正文 ${counts.textLen} 字`
          : '';
        const line = (i: AuditIssue, n: number) => `${n + 1}. [${i.kind}] ${i.detail}${i.selector ? `（${i.selector}）` : ''}`;
        const mustFix = out.issues.filter((i) => i.level === 'error');
        const warns = out.issues.filter((i) => i.level !== 'error');
        const warnBlock = warns.length
          ? [
              '',
              `建议核对 ${warns.length} 条（推测规则，常有误报，不挡收工）：对照截图看一眼，是真问题就修，不是就在汇报 / 总结里说一句为什么可以接受。`,
              ...warns.slice(0, MAX_WARNINGS_SHOWN).map(line),
              ...(warns.length > MAX_WARNINGS_SHOWN ? [`…另有 ${warns.length - MAX_WARNINGS_SHOWN} 条`] : []),
            ]
          : [];
        if (out.ok) {
          return {
            content: [
              {
                type: 'text' as const,
                text: [
                  `质量审查通过（没有必修问题）：${out.url}`,
                  head,
                  out.consoleErrors ? `但有 ${out.consoleErrors} 条控制台错误，请确认是否影响使用。` : '',
                  ...warnBlock,
                ]
                  .filter((s) => s !== '')
                  .join('\n'),
              },
            ],
            details: {},
          };
        }

        const more = mustFix.length > MAX_ISSUES_SHOWN ? `…另有 ${mustFix.length - MAX_ISSUES_SHOWN} 条同类问题` : '';
        return fail(
          [
            `质量审查未通过：${out.url} 有 ${mustFix.length} 个必修问题${out.consoleErrors ? `，另有 ${out.consoleErrors} 条控制台错误` : ''}`,
            head,
            '',
            ...mustFix.slice(0, MAX_ISSUES_SHOWN).map(line),
            more,
            ...warnBlock,
            '',
            '处理方式：把必修问题逐条写进下一次 dispatch_worker 的 quality / acceptance，改完再跑一次 inspect_page，直到必修问题清零。不要带着必修问题向用户交付。',
          ]
            .filter((s) => s !== '')
            .join('\n'),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return fail(`质量审查没跑起来：${msg.slice(0, 300)}`);
      }
    },
  });
}

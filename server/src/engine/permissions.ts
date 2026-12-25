import type { ApprovalInfo, PermissionMode } from '../types.js';

import { tr } from '../i18n.js';
export type ToolKind = 'read' | 'edit' | 'bash' | 'other';

const READ_TOOLS = new Set([
  'read',
  'grep',
  'find',
  'ls',
  // 班头内部只读/记录类安全工具，在 solo 模式下也无需弹审批
  'update_plan',
  'review_delivery',
  'propose_memory',
  'propose_schedule',
  'note_project',
  'run_check',
  'inspect_page',
]);
const EDIT_TOOLS = new Set(['edit', 'write']);
const BASH_TOOLS = new Set(['bash', 'powershell']);

export function toolKind(name: string): ToolKind {
  if (READ_TOOLS.has(name)) return 'read';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (BASH_TOOLS.has(name)) return 'bash';
  return 'other';
}

/**
 * | 工具   | 每次询问 | 自动编辑 | 完全访问 |
 * | 只读   | 放行     | 放行     | 放行     |
 * | 改文件 | 询问     | 放行     | 放行     |
 * | 命令   | 询问     | 询问     | 放行     |
 * 不认识的工具按"命令"处理。
 */
export function needsApproval(mode: PermissionMode, kind: ToolKind): boolean {
  if (mode === 'full' || kind === 'read') return false;
  if (mode === 'auto-edit') return kind !== 'edit';
  return true;
}

const clip = (s: string, n: number) => (s.length > n ? tr('{s}\n…（共 {n} 个字符，已截断）', { s: s.slice(0, n), n: s.length }) : s);
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v, null, 2));

/** 给审批卡片用的说明：一句话摘要 + 完整内容（命令全文、写入内容、修改前后） */
export function describeToolCall(name: string, input: unknown): Pick<ApprovalInfo, 'summary' | 'detail'> {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (BASH_TOOLS.has(name)) {
    const cmd = str(a.command);
    return { summary: tr('运行命令：{p}', { p: cmd.split('\n')[0].slice(0, 100) }), detail: clip(cmd, 4000) };
  }
  if (name === 'write') {
    return { summary: tr('写入文件 {p}', { p: str(a.path) }), detail: clip(str(a.content), 3000) };
  }
  if (name === 'browser' && a.action === 'upload') {
    // 要交给网页的文件：卡片上一眼看清传的是哪几个
    const list = (Array.isArray(a.paths) ? a.paths : [a.paths]).filter((p): p is string => typeof p === 'string' && p.trim() !== '');
    const names = list
      .slice(0, 3)
      .map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p)
      .join(tr('、'));
    return {
      summary: tr('在浏览器里上传 {names}{more}', { names, more: list.length > 3 ? tr('等 {n} 个', { n: list.length }) : '' }),
      detail: clip([...list, '', str(input)].join('\n'), 3000),
    };
  }
  if (name === 'edit') {
    const edits = Array.isArray(a.edits) ? a.edits : [a];
    const parts = edits.slice(0, 8).map((e) => {
      const x = (e ?? {}) as Record<string, unknown>;
      return tr('--- 原文\n{p}\n+++ 改为\n{p1}', { p: str(x.oldText), p1: str(x.newText) });
    });
    return { summary: tr('修改文件 {p}（{n} 处）', { p: str(a.path), n: edits.length }), detail: clip(parts.join('\n\n'), 3000) };
  }
  return { summary: tr('调用工具 {name}', { name }), detail: clip(str(input), 3000) };
}

export function denyReason(feedback?: string): string {
  const fb = feedback?.trim();
  return `用户拒绝了这个操作。${fb ? `用户的反馈：${fb}。` : ''}请换一种做法；如果没有别的办法，就停止并在汇报里说明原因。`;
}

import type { RunDetail, WorkerTool } from './timeline';

import { N, tr } from './i18n';
/** 距离最后一个事件超过这么久没动静，就把状态行标黄 */
export const STALE_MS = 30_000;

export type RunPhase =
  | { kind: 'queued'; text: string; stale: false }
  | { kind: 'retry'; text: string; countdown: number; stale: boolean }
  | { kind: 'approval'; text: string; stale: boolean }
  | { kind: 'tool'; text: string; elapsed: number; stale: boolean }
  | { kind: 'thinking'; text: string; stale: boolean }
  | { kind: 'writing'; text: string; stale: boolean }
  | { kind: 'waiting'; text: string; stale: boolean }
  | { kind: 'finished'; text: string; stale: false };

const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));

/** 完成后的历史记录使用过去时，命令保留全文以便复制和排错。 */
export function toolSummary(t: Pick<WorkerTool, 'name' | 'args'>, history = false): string {
  const a = (t.args && typeof t.args === 'object' ? t.args : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof a[k] === 'string' && (a[k] as string).trim()) return a[k] as string;
    return '';
  };
  const path = pick('path', 'file', 'filePath');
  const cmd = pick('command', 'cmd');
  const pat = pick('pattern', 'query');
  const prefix = history ? '' : tr('正在');
  switch (t.name) {
    case 'read':
      return prefix + (path ? tr('读 {path}', { path }) : tr('读文件'));
    case 'edit':
    case 'write':
      return prefix + (path ? tr('修改 {path}', { path }) : tr('写文件'));
    case 'bash':
    case 'shell':
      return prefix + (cmd ? tr('运行 {cmd}', { cmd }) : tr('运行命令'));
    case 'grep':
      return prefix + (pat ? tr('查找 {pat}', { pat }) : tr('查找'));
    case 'find':
    case 'ls':
      return prefix + tr('查找文件');
    case 'browser':
      return prefix + browserToolText(t.args);
    case 'computer':
      return prefix + computerToolText(t.args);
    case 'office':
      return prefix + officeToolText(t.args);
    default:
      return tr('{prefix}执行 {name}', { prefix, name: t.name });
  }
}

const OFFICE_VERB: Record<string, string> = {
  guide: N('看文档的做法'),
  script: N('生成文档'),
  inspect: N('读文档'),
  render: N('看文档'),
};

/** office 工具的一句话说明：「生成文档」「读文档 汇报.pptx」「看文档 汇报.pptx 第 1-3 页」；写了 intent 就放在前面 */
export function officeToolText(args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const action = typeof a.action === 'string' ? a.action : 'inspect';
  const verb = tr(OFFICE_VERB[action] ?? action);
  const file = typeof a.path === 'string' ? (a.path.split(/[\\/]/).filter(Boolean).pop() ?? '') : '';
  const pages = action === 'render' && typeof a.pages === 'string' && a.pages.trim() ? tr('第 {p} 页', { p: a.pages.trim().slice(0, 20) }) : '';
  const topic = action === 'guide' && typeof a.topic === 'string' ? a.topic : '';
  const parts = [file, pages, topic].filter(Boolean);
  const base = parts.length ? `${verb} ${parts.join(' ')}` : verb;
  const intent = typeof a.intent === 'string' ? a.intent.replace(/\s+/g, ' ').trim() : '';
  return intent ? tr('{intent} · {base}', { intent: intent.length > 60 ? `${intent.slice(0, 60)}…` : intent, base }) : base;
}

const BROWSER_VERB: Record<string, string> = {
  open: N('打开'),
  snapshot: N('读页面'),
  click: N('点击'),
  type: N('输入'),
  select: N('选择'),
  press: N('按键'),
  scroll: N('滚动'),
  wait: N('等待'),
  screenshot: N('截图'),
  back: N('后退'),
  forward: N('前进'),
  reload: N('刷新'),
  upload: N('上传文件'),
};

/**
 * browser 工具的一句话说明：「打开 127.0.0.1:5173」「点击 [3]」「输入 「邮箱」」。
 * 模型写了这一步要达到什么（intent）就把它放在前面：「打开发布弹窗 · 浏览器点击 [3]」。
 */
export function browserToolText(args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const base = browserActionText(a);
  const intent = typeof a.intent === 'string' ? a.intent.replace(/\s+/g, ' ').trim() : '';
  if (!intent) return base;
  return tr('{intent} · {base}', { intent: intent.length > 60 ? `${intent.slice(0, 60)}…` : intent, base });
}

const COMPUTER_VERB: Record<string, string> = {
  windows: N('列出窗口'),
  snapshot: N('读窗口'),
  click: N('点击'),
  type: N('输入'),
  select: N('选择'),
  press: N('按键'),
  scroll: N('滚动'),
  focus: N('切到前台'),
  launch: N('打开程序'),
  close: N('关窗口'),
  screenshot: N('截图'),
  wait: N('等待'),
  batch: N('批量操作'),
};

/** computer 工具的一句话说明：「电脑点击 [12]」「电脑按键 Ctrl+S」「电脑打开程序 notepad」；写了 intent 就放在前面 */
export function computerToolText(args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const action = typeof a.action === 'string' ? a.action : 'snapshot';
  const verb = tr(COMPUTER_VERB[action] ?? action);
  const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const parts: string[] = [];
  if (typeof a.ref === 'number') parts.push(`[${a.ref}]`);
  else if (typeof a.window === 'number') parts.push(`{w${a.window}}`);
  if (action === 'press' && typeof a.keys === 'string') parts.push(a.keys);
  if (action === 'launch' && typeof a.app === 'string') parts.push(short(a.app, 40));
  if (action === 'type' && typeof a.text === 'string') parts.push(tr('「{p}」', { p: short(a.text, 24) }));
  if (action === 'select' && typeof a.value === 'string') parts.push(tr('「{p}」', { p: short(a.value, 24) }));
  if (action === 'batch' && Array.isArray(a.steps)) parts.push(tr('{n} 步', { n: a.steps.length }));
  const base = tr('电脑{verb}{p}', { verb, p: parts.length ? ` ${parts.join(' ')}` : '' });
  const intent = typeof a.intent === 'string' ? a.intent.replace(/\s+/g, ' ').trim() : '';
  return intent ? tr('{intent} · {base}', { intent: short(intent, 60), base }) : base;
}

function browserActionText(a: Record<string, unknown>): string {
  const url = typeof a.url === 'string' ? a.url : '';
  const action = typeof a.action === 'string' ? a.action : url ? 'open' : 'snapshot';
  const verb = tr(BROWSER_VERB[action] ?? action);
  const short = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const target =
    typeof a.ref === 'number'
      ? `[${a.ref}]`
      : typeof a.label === 'string' && a.label
        ? tr('「{p}」', { p: short(a.label, 24) })
        : typeof a.selector === 'string' && a.selector
          ? short(a.selector, 30)
          : '';
  switch (action) {
    case 'open':
      return tr('浏览器{verb} {p}', { verb, p: short(url.replace(/^https?:\/\//, ''), 60) });
    case 'type': {
      const text = typeof a.text === 'string' ? tr('「{p}」', { p: short(a.text, 24) }) : '';
      return tr('浏览器{verb}{p}{p1}', { verb, p: target ? ` ${target}` : '', p1: text ? ` ${text}` : '' });
    }
    case 'press':
      return tr('浏览器{verb} {p}', { verb, p: typeof a.key === 'string' ? a.key : '' }).trim();
    case 'wait':
      return tr('浏览器{verb}{p}', { verb, p: typeof a.text === 'string' ? tr(' 「{p}」', { p: short(a.text, 24) }) : typeof a.ms === 'number' ? ` ${a.ms}ms` : '' });
    case 'scroll':
      return tr('浏览器{verb}{p}', { verb, p: target ? tr(' 到 {target}', { target }) : typeof a.direction === 'string' ? ` ${a.direction}` : '' });
    case 'screenshot':
      return tr('浏览器{verb}{p}', { verb, p: typeof a.width === 'number' ? ` ${a.width}${typeof a.height === 'number' ? `×${a.height}` : ''}` : '' });
    case 'upload': {
      // 写选了哪些文件（只写文件名，最多三个）；没给路径就写目标
      const list = (Array.isArray(a.paths) ? a.paths : [a.paths]).filter((p): p is string => typeof p === 'string' && p.trim() !== '');
      const names = list
        .slice(0, 3)
        .map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p)
        .join(tr('、'));
      return tr('浏览器{verb}{p}', { verb, p: names ? ` ${short(names, 60)}${list.length > 3 ? '…' : ''}` : target ? ` ${target}` : '' });
    }
    default:
      return tr('浏览器{verb}{p}', { verb, p: target ? ` ${target}` : '' });
  }
}

/**
 * 从工单详情推导「此刻在做什么」。优先级：
 * 重试等待 > 待审批 > 未结束的工具 > 思考中 > 正在写汇报 > 等待响应 > 已结束。
 * **纯函数，当前时间由调用方传入**，方便测试。
 */
export function runPhase(d: RunDetail, now: number): RunPhase {
  const { run } = d;
  const sinceLast = Math.max(0, now - (d.lastEventAt || run.startedAt));
  const stale = run.status === 'running' && sinceLast > STALE_MS;

  if (run.status !== 'running') {
    const label = run.status === 'done' ? tr('已完成') : run.status === 'error' ? tr('失败') : tr('已中止');
    return { kind: 'finished', text: label, stale: false };
  }

  // 尚未获得执行名额时，不能把排队时间当作模型无响应。
  if (run.waitingFor) {
    const deps = run.dependsOn?.map((n) => `#${n}`).join(tr('、'));
    const reason = {
      capacity: tr('等待可用的并发名额'),
      files: tr('等待其他工单释放文件'),
      dependency: deps ? tr('等待工单 {deps} 完成', { deps }) : tr('等待前置工单完成'),
    };
    return { kind: 'queued', text: reason[run.waitingFor], stale: false };
  }

  // 1) 重试等待（还没 recovered / gave_up）
  if (d.retry && d.retry.phase === 'wait') {
    const left = d.retry.retryAt ? Math.max(0, Math.ceil((d.retry.retryAt - now) / 1000)) : 0;
    // reason 已经是给人看的诊断结论（网络断了 / 能连通但请求卡住），直接展示；
    // detail 是原始错误或诊断结果，截短接在后面，免得一行被撑爆
    const detail = (d.retry.detail ?? '').trim();
    const shortDetail = detail ? ` · ${detail.slice(0, 40)}` : '';
    return {
      kind: 'retry',
      text: tr('{reason}，第 {attempt} 次重试{shortDetail}', { reason: d.retry.reason, attempt: d.retry.attempt, shortDetail }),
      countdown: left,
      stale,
    };
  }

  // 2) 等审批
  const waitingApproval = d.approvals.some((x) => x.decision === null);
  if (waitingApproval) return { kind: 'approval', text: tr('等待你的批准'), stale };

  // 3) 有未结束的工具
  const open = [...d.tools].reverse().find((t) => !t.done);
  if (open) return { kind: 'tool', text: toolSummary(open), elapsed: open.startedAt == null ? sinceLast : now - open.startedAt, stale };

  // 4) 正在思考（有思考内容且没结束）
  if (d.thinking && !d.thinkingDone) {
    return { kind: 'thinking', text: tr('思考中 {p} 秒', { p: secs(sinceLast) }), stale };
  }

  // 5) 正在输出文字
  if (d.streaming.trim()) {
    const lastLine = d.streaming.trim().split('\n').filter((l) => l.trim()).pop() ?? '';
    return { kind: 'writing', text: tr('正在写汇报：{p}', { p: lastLine.replace(/^正在写汇报：/, '').slice(0, 80) }), stale };
  }

  // 6) 其它运行中：正在等模型响应。把已经等了多少秒写出来，用户才知道是不是卡住了；
  // 超过 90 秒程序会先诊断原因再自动重发，所以早点把这条规则告诉用户
  const waited = secs(sinceLast);
  const resendHint = waited >= 30 ? tr('（超过 90 秒无响应会先诊断再自动重发）') : '';
  return { kind: 'waiting', text: tr('等待模型响应 {waited} 秒{resendHint}', { waited, resendHint }), stale };
}

/** 秒数转人话：等了 9 小时就别再写成「34723 秒」 */
export function humanSecs(n: number): string {
  const s = Math.max(0, Math.round(n));
  if (s < 60) return tr('{s} 秒', { s });
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return rest > 0 ? tr('{m} 分 {rest} 秒', { m, rest }) : tr('{m} 分', { m });
  }
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return m > 0 ? tr('{h} 小时 {m} 分', { h, m }) : tr('{h} 小时', { h });
}

/** 短用时保留「12s」这种紧凑写法，超过一分钟才换成人话 */
export function durText(ms: number): string {
  const s = secs(ms);
  return s < 60 ? `${s}s` : humanSecs(s);
}

/** 状态行的最终文案（含倒计时与「已 N 秒没有新动静」） */
export function phaseText(p: RunPhase, d: RunDetail, now: number): string {
  if (p.kind === 'finished') {
    const total = (d.run.endedAt ?? now) - d.run.startedAt;
    return tr('{text}，用时 {p}', { text: p.text, p: durText(total) });
  }
  const base = p.kind === 'retry' ? tr('{text}，{countdown} 秒后', { text: p.text, countdown: p.countdown }) : p.kind === 'tool' ? tr('{text}（{p}）', { text: p.text, p: durText(p.elapsed) }) : p.text;
  // 任何运行中的状态卡住了都要说清楚，不能让人以为还在正常干活；
  // 等待模型的状态行本身已经带「等了多少秒」，不再重复「已 N 秒没有新动静」
  if (p.stale && p.kind !== 'waiting') {
    const silence = secs(Math.max(0, now - (d.lastEventAt || d.run.startedAt)));
    return tr('{base} · 已 {p}没有新动静', { base, p: humanSecs(silence) });
  }
  return base;
}

/** 工具行右侧的耗时文字 */
export function toolDuration(t: WorkerTool, now: number, fallbackStart: number): string {
  if (typeof t.durationMs === 'number') {
    return t.durationMs >= 60_000 ? humanSecs(t.durationMs / 1000) : `${(t.durationMs / 1000).toFixed(1)}s`;
  }
  // 未结束：用工具自己的开始时间算，避免用整条工单的起点导致数字爆表
  if (!t.done) {
    const s = secs(Math.max(0, now - (t.startedAt ?? fallbackStart)));
    return s >= 60 ? humanSecs(s) : `${s}s`;
  }
  return '';
}

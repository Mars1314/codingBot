// 工人跑构建 / 测试的统计：每张工单跑几次、花多少时间、有多少是「只改了一两处就重跑整套」。
// 用来衡量「改的过程中只跑小检查、整套的每批跑一次」和「跑得通的检查命令」的效果：改动前后各跑一次对比。
//
// 用法：
//   node --import tsx server/scripts/verify-stats.mjs                 统计本机全部工人会话
//   node --import tsx server/scripts/verify-stats.mjs --since=2026-12-24   只看这天之后开工的工单
//
// 数据来自 ~/.codingbot/tasks/*/sessions/workers/*.jsonl（设了 CODINGBOT_HOME 就用它）。只读，不改任何文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkKind } from '../src/storage/checkCommands.js';

const sinceArg = process.argv.find((a) => a.startsWith('--since='))?.slice('--since='.length);
const since = sinceArg ? Date.parse(sinceArg) : 0;
if (sinceArg && !Number.isFinite(since)) {
  console.error(`--since 的日期看不懂：${sinceArg}`);
  process.exit(2);
}
const home = process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot');
const tasksDir = path.join(home, 'tasks');

/** 命令里有没有检查段（构建、测试、类型检查、lint）：按 && ; | 切开逐段认 */
const isCheck = (cmd) => cmd.split(/&&|\|\||[;|\n]/).some((seg) => checkKind(seg.trim().replace(/^\(+/, '')) !== null);
/** 「跑的是什么」：去掉看输出的尾巴，用来判断是不是同一条命令重跑 */
const base = (cmd) =>
  cmd
    .replace(/\s*(2>&1|>\s*\S+|\|\s*(tail|head|grep|findstr|sed|awk|cat)[^|;&]*)/g, ' ')
    .replace(/\btimeout\s+\d+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const total = { orders: 0, ordersWithChecks: 0, wallMs: 0, runs: 0, cmdMs: 0, readMs: 0 };
const cat = { first: [0, 0], afterEdits: [0, 0], afterOneOrTwoEdits: [0, 0], sameCommandNoEdits: [0, 0], otherCommandNoEdits: [0, 0], overOneMinute: [0, 0] };
const perOrder = [];

for (const t of fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir) : []) {
  const dir = path.join(tasksDir, t, 'sessions', 'workers');
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    const entries = [];
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        /* 半行（会话还在写）跳过 */
      }
    }
    const times = entries.map((e) => Date.parse(e.timestamp)).filter(Number.isFinite);
    if (times.length === 0 || times[0] < since) continue;
    total.orders++;
    total.wallMs += times[times.length - 1] - times[0];
    const calls = new Map();
    const events = [];
    for (const e of entries) {
      const m = e.message;
      if (!m) continue;
      if (m.role === 'assistant') {
        events.push({ kind: 'turn', ms: Number(m.durationMs ?? 0) });
        for (const c of m.content ?? []) if (c.type === 'toolCall') calls.set(c.id, c);
      } else if (m.role === 'toolResult' && calls.has(m.toolCallId)) {
        const c = calls.get(m.toolCallId);
        events.push({ kind: 'tool', name: c.name, command: String(c.arguments?.command ?? ''), ms: Number(m.durationMs ?? 0) });
      }
    }
    let edits = null;
    let prev = null;
    let runs = 0;
    events.forEach((ev, i) => {
      if (ev.kind !== 'tool') return;
      if (ev.name === 'edit' || ev.name === 'write') {
        if (edits !== null) edits++;
        return;
      }
      if (ev.name !== 'bash' || !isCheck(ev.command)) return;
      runs++;
      const read = events.slice(i + 1).find((x) => x.kind === 'turn')?.ms ?? 0;
      total.runs++;
      total.cmdMs += ev.ms;
      total.readMs += read;
      const add = (k) => {
        cat[k][0]++;
        cat[k][1] += ev.ms + read;
      };
      const b = base(ev.command);
      if (edits === null) add('first');
      else if (edits > 0) {
        add('afterEdits');
        if (edits <= 2) add('afterOneOrTwoEdits');
      } else add(b === prev ? 'sameCommandNoEdits' : 'otherCommandNoEdits');
      if (ev.ms >= 60_000) add('overOneMinute');
      edits = 0;
      prev = b;
    });
    perOrder.push(runs);
    if (runs > 0) total.ordersWithChecks++;
  }
}

const min = (ms) => `${(ms / 60_000).toFixed(0)} 分钟`;
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(0)}%` : '-');
const label = {
  first: '每张工单第一次跑',
  afterEdits: '改过文件之后再跑',
  afterOneOrTwoEdits: '  其中只改了一两处就再跑',
  sameCommandNoEdits: '没改文件、同一条命令重跑',
  otherCommandNoEdits: '没改文件、连着换命令跑',
  overOneMinute: '单次超过 1 分钟的',
};
console.log(`工单 ${total.orders} 张${sinceArg ? `（${sinceArg} 之后开工）` : ''}，跑过构建 / 测试的 ${total.ordersWithChecks} 张`);
if (total.ordersWithChecks === 0) process.exit(0);
const counts = perOrder.filter((n) => n > 0).sort((a, b) => a - b);
console.log(
  `每张平均跑 ${(total.runs / total.ordersWithChecks).toFixed(1)} 次（中位 ${counts[Math.floor(counts.length / 2)]}，最多 ${counts[counts.length - 1]}），` +
    `命令 ${min(total.cmdMs)} + 读结果 ${min(total.readMs)}，占工单总时长 ${pct(total.cmdMs + total.readMs, total.wallMs)}`,
);
for (const [k, [n, ms]] of Object.entries(cat)) console.log(`- ${label[k]}：${n} 次，${min(ms)}（含读结果）`);

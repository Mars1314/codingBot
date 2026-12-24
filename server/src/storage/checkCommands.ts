import path from 'node:path';
import { readJson, withLock, writeJsonAtomic } from './jsonFile.js';
import { NOTES_DIR, ensureIgnored } from './projectNotes.js';

/**
 * 「跑得通的检查命令」：程序从工人（和单干班头）实际跑过的命令里，挑出成功的构建、测试、类型检查和 lint，
 * 连同实测耗时记在 <项目根>/.maban/checks.json。新工单、新会话开工时写进系统提示，
 * 工人不用每张工单都重新摸索 JAVA_HOME、Maven 路径、离线参数，也能挑最快、能覆盖改动的那条。
 *
 * 用户反馈：工人改一点就编译整个项目，太慢。本机 444 张工单里：72 次超过 1 分钟的构建 / 测试占了验证时间的 44%；
 * 没改文件、连着换命令跑的有 483 次（202 分钟）；一张 Maven 工单先用 `mvn -o test -pl 模块` 跑了 4 次、
 * 每次 3.4~4.8 分钟，后来才换成 10 秒左右的 `mvn -o surefire:test -Dtest=测试类`。
 *
 * 只记「看得出确实成功了」的命令；带密钥的命令一律不记；工作目录（任务 worktree）换成「.」，别的任务也能用。
 */

export const CHECKS_FILE = 'checks.json';
/** 最多记多少条：按最近成功的时间留 */
const MAX_STORED = 12;
/** 写进系统提示时最多列几条 */
const PROMPT_MAX = 8;
/** 超过这个耗时算慢命令：改的过程中别用 */
export const SLOW_MS = 60_000;
/** 命令太长多半是一次性的调试脚本，不值得记 */
const MAX_COMMAND_CHARS = 400;

export type CheckKind = 'test' | 'build' | 'typecheck' | 'lint';

export interface CheckEntry {
  /** 归一化后的命令：去掉看输出的尾巴（| tail、> 日志、echo），工作目录换成「.」 */
  command: string;
  kind: CheckKind;
  okRuns: number;
  /** 最近几次成功的耗时（毫秒） */
  ms: number[];
  lastOkAt: number;
}

export interface CheckStore {
  version: 1;
  commands: CheckEntry[];
}

/** 一条跑完的 bash 命令 */
export interface CheckRun {
  command: string;
  exitCode: number | null;
  durationMs?: number | null;
  /** 输出的末尾一段：判断是不是真的成功了（接了 tail / grep 时退出码不可信） */
  output?: string;
}

const KIND_LABEL: Record<CheckKind, string> = { test: '测试', build: '构建', typecheck: '类型检查', lint: '代码检查' };

export function checksPath(projectPath: string): string {
  return path.join(projectPath, NOTES_DIR, CHECKS_FILE);
}

// ---------------------------------------------------------------- 认命令

const TEST = [
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test(:\S+)?\b/,
  /\bnpm\s+t\b/,
  /\b(vitest|jest|mocha|ava|phpunit|rspec)\b/,
  /\bpytest\b/,
  /\bpython[0-9.]*\s+-m\s+(pytest|unittest)\b/,
  /\b(go|cargo|dotnet)\s+test\b/,
  /\bnode\s+--test\b/,
  /\b(mvn[\w.]*|mvnw)\b.*\b(test|verify|surefire:test)\b/,
  /\bgradlew?\b.*\btest\b/,
];
const TYPECHECK = [
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check)\b/,
  /\b(tsc|vue-tsc)\b.*--noEmit\b/,
  /\b(mypy|pyright)\b/,
  /\bcargo\s+check\b/,
  /\bgo\s+vet\b/,
];
const LINT = [/\b(npm|pnpm|yarn|bun)\s+(run\s+)?lint\b/, /\b(eslint|ruff|flake8|golangci-lint)\b/, /\bcargo\s+clippy\b/];
const BUILD = [
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?build(:\S+)?\b/,
  /\b(vite|next|nuxt)\s+build\b/,
  /(^|[\s"'(/\\])(tsc|vue-tsc)(\.cmd)?(\s|$)/,
  /\b(mvn[\w.]*|mvnw)\b.*\b(compile|package|install)\b/,
  /\bgradlew?\b.*\b(build|assemble\w*|compile\w*)\b/,
  /\b(cargo|go|dotnet)\s+build\b/,
  /(^|[\s;&|(])make(\s|$)/,
];
/** 起服务、装依赖、看版本这些不是检查 */
const NOT_CHECK = /\brun\s+(dev|start|serve|preview|watch)\b|--watch\b|\bspring-boot:run\b|\b(npm|pnpm|yarn)\s+(install|i|ci|add|remove|uninstall)\b|\bpip\s+install\b|--version\b|\bnpx\s+-y\s+\S+@/;

/** 这一段是不是检查命令、是哪一种。`-Dmaven.test.skip=true` 这类参数先去掉，免得把打包当成测试 */
export function checkKind(command: string): CheckKind | null {
  const c = command.replace(/\s-D[\w.\-]+(=("[^"]*"|\S*))?/g, ' ');
  if (NOT_CHECK.test(c)) return null;
  if (TEST.some((r) => r.test(c))) return 'test';
  if (TYPECHECK.some((r) => r.test(c))) return 'typecheck';
  if (LINT.some((r) => r.test(c))) return 'lint';
  if (BUILD.some((r) => r.test(c))) return 'build';
  return null;
}

/** 组合命令里「最重」的那种：测试 > 构建 > 类型检查 > 代码检查 */
const KIND_RANK: Record<CheckKind, number> = { test: 4, build: 3, typecheck: 2, lint: 1 };

// ---------------------------------------------------------------- 拆命令

/** 按 shell 的 &&、||、;、换行、后台 & 切段（引号里的不算），每段再按 | 切出管道 */
function splitShell(cmd: string): string[][] {
  const segments: string[][] = [];
  let pipeline: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const endSegment = () => {
    pipeline.push(cur);
    segments.push(pipeline);
    pipeline = [];
    cur = '';
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[++i];
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      endSegment();
      i++;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      endSegment();
      continue;
    }
    if (ch === '|') {
      pipeline.push(cur);
      cur = '';
      continue;
    }
    // 后台运行的 &（2>&1、&> 里的不算）
    if (ch === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>') {
      endSegment();
      continue;
    }
    cur += ch;
  }
  endSegment();
  return segments.map((p) => p.map((s) => s.trim())).filter((p) => p.some(Boolean));
}

/** 只是看输出、打招呼、收拾临时文件的段：不属于命令本身 */
const VIEW = /^(tail|head|cat|less|more|grep|egrep|findstr|select-string|sed|awk|wc|sort|uniq|cut|tee|echo|printf|sleep|ls|dir|pwd|true|false|date|clear|rm|del|mkdir|touch|which|where|type|test|\[)(\s|$)/i;
/** 准备环境的段：留着，换台机器 / 换个会话照样要先做 */
const SETUP = /^(export\s+\w+=|set\s+[-+]\w+|source\s+\S|\.\s+\S|cd\s+\S|\w+=("[^"]*"|'[^']*'|\S*)$|nvm\s+use\b|conda\s+activate\b)/;

/** 去掉一段里的重定向、计时和外面包着的括号 */
function cleanSegment(s: string): string {
  return s
    .replace(/^\(+/, '')
    .replace(/\)+$/, '')
    .replace(/\s*\d*>&\d+/g, '')
    .replace(/\s*(\d|&)?>>?\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g, '')
    .replace(/^(timeout\s+(-\S+\s+)*\d+[smh]?\s+|time\s+)/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 工作目录的各种写法（C:\x、C:/x、C:\\x、/c/x）都认，换成「.」 */
function workDirPattern(dir: string): RegExp | null {
  const abs = path.resolve(dir).replace(/[\\/]+$/, '');
  const m = abs.match(/^([A-Za-z]):[\\/]*(.*)$/);
  const parts = (m ? m[2] : abs).split(/[\\/]+/).filter(Boolean).map(escapeRegExp);
  if (parts.length === 0) return null;
  const drive = m ? `(?:${m[1]}:|/${m[1]})` : '';
  return new RegExp(`${drive}[\\\\/]+${parts.join('[\\\\/]+')}(?=$|[\\\\/\\s"');&|])`, 'gi');
}

/**
 * 把工人跑的命令整理成以后能直接复用的写法；不是检查命令、或者夹着别的操作时返回 null。
 * 例：`cd C:/…/worktrees/t_x && npm test -w web 2>&1 | tail -15` → `npm test -w web`
 */
export function normalizeCheckCommand(command: string, workDirs: string[] = []): { command: string; kind: CheckKind } | null {
  let text = command;
  for (const dir of workDirs) {
    const re = workDirPattern(dir);
    if (re) text = text.replace(re, '.');
  }
  const kept: string[] = [];
  let kind: CheckKind | null = null;
  for (const pipeline of splitShell(text)) {
    const head = cleanSegment(pipeline[0] ?? '');
    if (!head || VIEW.test(head)) continue;
    if (SETUP.test(head)) {
      // 进工作目录本身就是默认的，不用记
      if (!/^cd\s+(["']?)\.[\\/]?\1$/.test(head)) kept.push(head);
      continue;
    }
    const k = checkKind(head);
    // 夹着别的操作（改文件、跑脚本、调接口）：不是干净的检查命令，不记
    if (!k) return null;
    kept.push(head);
    if (!kind || KIND_RANK[k] > KIND_RANK[kind]) kind = k;
  }
  if (!kind) return null;
  // 去掉检查命令后面多余的准备段（例如最后又 cd 回去）
  while (kept.length && SETUP.test(kept[kept.length - 1])) kept.pop();
  const out = kept.join(' && ');
  if (!out || out.length > MAX_COMMAND_CHARS) return null;
  // 去重定向时可能切坏引号里的内容：引号对不上就不记，免得记下一条跑不了的命令
  if ((out.match(/"/g)?.length ?? 0) % 2 !== 0 || (out.match(/'/g)?.length ?? 0) % 2 !== 0) return null;
  return { command: out, kind };
}

// ---------------------------------------------------------------- 判断成功、过滤密钥

const FAIL_MARK =
  /BUILD FAILURE|BUILD FAILED|FAILURE:|\bFAILED\b|\bFAIL\b|npm ERR!|npm error|error TS\d+|\berror\[E\d+\]|Traceback \(most recent call last\)|\b[1-9]\d* (failed|failing|errors?)\b|Tests? failed|Command exited with code [1-9]|EXIT\w*=[1-9]/i;
const OK_MARK =
  /BUILD SUCCESS(FUL)?|\b\d+ (passed|passing)\b|Tests?:?\s+\d+ passed|✓|√|\b0 errors?\b|Compiled successfully|compiled successfully|built in \d|Finished `|\bOK \(\d+ tests?\)|Found 0 errors|EXIT\w*=0\b|exit(ed)?( with)?( code)?[ =:]0\b/i;

/**
 * 看得出确实成功了才算：退出码 0、输出里没有失败的字样；
 * 命令里接了 tail / grep 或者用 ; 串起来时，退出码是最后那条的，还要在输出里看到成功的字样。
 */
export function looksSuccessful(command: string, exitCode: number | null, output = ''): boolean {
  if (exitCode !== 0) return false;
  const out = output.slice(-2000);
  if (FAIL_MARK.test(out)) return false;
  const exitTrusted = /pipefail|PIPESTATUS/.test(command) || !/[|;\n]|\|\|/.test(command.replace(/\d*>&\d+/g, ''));
  return exitTrusted || OK_MARK.test(out);
}

const SECRET_ASSIGN = /\b[\w.-]*(token|secret|passw(or)?d|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[\w.-]*\s*[=:]/i;
const SECRET_FLAG = /--(token|password|passwd|api-key|secret|auth)\b|\bmysql(dump|admin)?\b[^|;&]*\s-p\S+/i;
const SECRET_VALUE = /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abpr]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,}/;

/** 命令里像是带着密钥：整条不记（记进文件、再写进提示词都不行） */
export function hasSecret(command: string): boolean {
  return SECRET_ASSIGN.test(command) || SECRET_FLAG.test(command) || SECRET_VALUE.test(command);
}

// ---------------------------------------------------------------- 存取

const EMPTY: CheckStore = { version: 1, commands: [] };

function clean(raw: unknown): CheckStore {
  const list = Array.isArray((raw as { commands?: unknown })?.commands) ? (raw as { commands: unknown[] }).commands : [];
  const commands: CheckEntry[] = [];
  for (const x of list) {
    const e = x as Partial<CheckEntry>;
    if (typeof e?.command !== 'string' || !e.command || !(e.kind && e.kind in KIND_LABEL)) continue;
    const ms = Array.isArray(e.ms) ? e.ms.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0) : [];
    commands.push({
      command: e.command,
      kind: e.kind,
      okRuns: typeof e.okRuns === 'number' && e.okRuns > 0 ? Math.floor(e.okRuns) : 1,
      ms: ms.slice(-5),
      lastOkAt: typeof e.lastOkAt === 'number' ? e.lastOkAt : 0,
    });
  }
  return { version: 1, commands };
}

export async function readCheckStore(projectPath: string): Promise<CheckStore> {
  try {
    return clean(await readJson<unknown>(checksPath(projectPath), EMPTY));
  } catch {
    return { version: 1, commands: [] };
  }
}

/**
 * 判断「是不是同一条命令」用的写法（只用来去重，存的还是原样能跑的那条）：
 * 去掉引号、环境变量、cmd //c 外壳、安静 / 离线这类开关，斜杠和盘符写法统一，大小写不计。
 * 本机记录里同一个 Maven 构建有五六种写法（引号、-q、-o、D:\ 和 /d/），不去重的话名额全被它们占了。
 */
export function commandSignature(command: string): string {
  return command
    .replace(/["']/g, '')
    .replace(/\\+/g, '/')
    .replace(/(^|&&\s*)(export\s+)?([A-Za-z_]\w*=\S*\s+)+/g, '$1')
    .replace(/(^|[\s=])\/([a-zA-Z])\//g, '$1$2:/')
    .replace(/\bcmd \/+c\s+/gi, '')
    .replace(/\bcd \.\//g, 'cd ')
    .replace(/\s(-q|--quiet|-o|--offline|-B|--batch-mode|--no-daemon|--console=\S+)(?=\s|$)/g, ' ')
    .replace(/(&&\s*)+/g, '&& ')
    .replace(/^\s*&&\s*|\s*&&\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 记一次成功：同一条命令（按 commandSignature 认）累计次数和耗时，留最新的写法；超过上限时丢掉最久没成功过的 */
export function mergeCheckRun(store: CheckStore, run: { command: string; kind: CheckKind; ms: number }, now: number): CheckStore {
  const sig = commandSignature(run.command);
  const old = store.commands.find((e) => commandSignature(e.command) === sig);
  const entry: CheckEntry = old
    ? { ...old, command: run.command, kind: run.kind, okRuns: old.okRuns + 1, ms: [...old.ms, run.ms].slice(-5), lastOkAt: now }
    : { command: run.command, kind: run.kind, okRuns: 1, ms: [run.ms], lastOkAt: now };
  const rest = store.commands.filter((e) => e !== old);
  return { version: 1, commands: [entry, ...rest].sort((a, b) => b.lastOkAt - a.lastOkAt).slice(0, MAX_STORED) };
}

function lockKey(projectPath: string): string {
  const abs = path.resolve(checksPath(projectPath));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * 工人（或单干班头）跑完一条 bash 命令时调用：是成功的检查命令就记下来。返回记了没有。
 * 同一个项目可能几张工单同时收工，读改写放进锁里。
 */
export async function recordCheckRun(projectPath: string, run: CheckRun, workDirs: string[] = [], now = Date.now()): Promise<boolean> {
  if (!projectPath || typeof run.command !== 'string' || !run.command.trim()) return false;
  if (typeof run.durationMs !== 'number' || !Number.isFinite(run.durationMs) || run.durationMs < 0) return false;
  if (hasSecret(run.command)) return false;
  if (!looksSuccessful(run.command, run.exitCode, run.output ?? '')) return false;
  const norm = normalizeCheckCommand(run.command, workDirs);
  if (!norm || hasSecret(norm.command)) return false;
  const ms = Math.round(run.durationMs);
  await withLock(lockKey(projectPath), async () => {
    const next = mergeCheckRun(await readCheckStore(projectPath), { ...norm, ms }, now);
    await ensureIgnored(projectPath);
    await writeJsonAtomic(checksPath(projectPath), next);
  });
  return true;
}

// ---------------------------------------------------------------- 写进提示

function median(ms: number[]): number {
  if (ms.length === 0) return 0;
  const s = [...ms].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** 「约 12 秒」「约 4 分钟」 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return '不到 1 秒';
  if (ms < 90_000) return `${Math.round(ms / 1000)} 秒`;
  const min = ms / 60_000;
  return `${min < 10 ? Math.round(min * 10) / 10 : Math.round(min)} 分钟`;
}

/** 系统提示里的一节：最近用过的几条，按耗时从短到长排；没有记录时返回空串 */
export function checksSection(store: CheckStore, opts?: { max?: number }): string {
  const recent = [...store.commands].sort((a, b) => b.lastOkAt - a.lastOkAt).slice(0, opts?.max ?? PROMPT_MAX);
  if (recent.length === 0) return '';
  const lines = recent
    .map((e) => ({ e, ms: median(e.ms) }))
    .sort((a, b) => a.ms - b.ms)
    .map(({ e, ms }) => `- ${KIND_LABEL[e.kind]}，约 ${formatDuration(ms)}${ms >= SLOW_MS ? '（慢：改的过程中别用，交付前跑一次）' : ''}：\`${e.command}\``);
  return (
    '\n\n## 跑得通的检查命令（程序按以前工单的实测记下的，耗时从短到长）\n' +
    '改的过程中挑最快、能覆盖这次改动的那条；慢的整套检查留到交付前跑一次。直接用这里的写法，不用再摸索环境变量和路径。\n' +
    lines.join('\n')
  );
}

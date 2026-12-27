// 文档脚本：在码班自带的 Node 里跑模型写的 JS（CommonJS），可以 require pptxgenjs、docx、exceljs、jszip，
// 用户的电脑上不用另装 Python 或 Node。
// 用 Node 的权限模型（--permission）关起来：只能读这几个库、任务的工作目录、项目目录、附件和点名要读的文件，
// 只能写工作目录（和点名要写的文件）；不能起子进程，不能加载原生模块，也不能开线程。
// Node 文档说权限模型挡不住存心的恶意代码，所以这个工具照样按权限模式审批；它防的是写错路径、误删误改、乱跑命令。
// 实测（2026-12-26，Electron 45 / Node 24）：生成一份带图表的 PPT、一份 Word、一份 Excel 共 0.9 秒。
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

/** 脚本里能 require 的库 */
export const OFFICE_LIBS = ['pptxgenjs', 'docx', 'exceljs', 'jszip'] as const;

export interface ScriptRequest {
  code: string;
  /** 任务的工作目录：脚本在这里跑，写文件默认只能写这里 */
  cwd: string;
  /** 还能读的目录或文件（项目目录、附件目录、inputs） */
  readable: string[];
  /** 还能写的文件或目录（outputs） */
  writable?: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ScriptResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  ms: number;
  /** 这次跑完以后工作目录里新写的文件（相对工作目录） */
  files: Array<{ path: string; size: number }>;
}

let libRootCache: string | null = null;

/** 这几个库所在的 node_modules：开发时在仓库里，装好的程序在 app.asar 里 */
export function officeLibRoot(): string {
  if (libRootCache) return libRootCache;
  const entry = require.resolve('pptxgenjs');
  const marker = `${path.sep}node_modules${path.sep}pptxgenjs${path.sep}`;
  const at = entry.lastIndexOf(marker);
  if (at < 0) throw new Error(`找不到文档库的位置：${entry}`);
  libRootCache = entry.slice(0, at + `${path.sep}node_modules`.length);
  return libRootCache;
}

/** 权限模型按真实路径比：8.3 短路径（ADMINI~1）、大小写不一样都会被当成别处，所以都换成真实路径 */
function real(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    // 还不存在的文件（outputs 里要新建的）：换算它所在的目录
    try {
      return path.join(realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

/**
 * 包一层 async：脚本里可以直接 await；第一行接在同一行上，报错的行号和模型写的一致。
 * module.paths 清空：require 库只从 NODE_PATH（库所在的 node_modules）找，不往临时目录的上级找。
 * 上级有 node_modules 时（例如 C:\Users\<名字>\node_modules），权限模型会拦下读那里的 package.json，库就 require 不到了。
 */
function wrap(code: string): string {
  return `'use strict';module.paths = [];(async () => {${code}\n})().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exitCode = 1; });\n`;
}

/**
 * 权限模型的读写名单。Node 只给磁盘上的目录自动放行下面的所有路径，app.asar 在磁盘上是一个文件，
 * 所以装好的程序里（库在 app.asar 里）要写明 app.asar\*，归档文件本身也要单独放行。
 * 实测（Electron 45 / Node 24）：只写 app.asar 或 app.asar\node_modules，require 不到库；
 * 只写 app.asar\* 时，再加上 app.asar.unpacked，app.asar 本身会被拦下。
 */
export function sandboxArgs(o: { libs: string; tmp: string; cwd: string; readable: string[]; writable: string[] }): string[] {
  const m = /\.asar(?=[\\/]|$)/i.exec(o.libs);
  const archive = m ? o.libs.slice(0, m.index + 5) : '';
  const libReads = archive ? [archive, path.join(archive, '*'), `${archive}.unpacked`] : [o.libs];
  const reads = [...new Set([...libReads, o.tmp, o.cwd, ...o.readable])];
  const writes = [...new Set([o.cwd, o.tmp, ...o.writable])];
  return ['--permission', ...reads.map((r) => `--allow-fs-read=${r}`), ...writes.map((w) => `--allow-fs-write=${w}`)];
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.maban', '.worktrees']);

/** 工作目录里 since 之后写过的文件（最多 4 层、40 个） */
function changedFiles(root: string, since: number): Array<{ path: string; size: number }> {
  const out: Array<{ path: string; size: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || out.length >= 40) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= 40) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = statSync(p);
          if (st.mtimeMs >= since) out.push({ path: path.relative(root, p), size: st.size });
        } catch {
          /* 刚被删掉 */
        }
      }
    }
  };
  walk(root, 0);
  return out;
}

export function runOfficeScript(req: ScriptRequest): Promise<ScriptResult> {
  const cwd = real(req.cwd);
  const tmp = real(mkdtempSync(path.join(os.tmpdir(), 'maban-doc-')));
  const script = path.join(tmp, 'script.cjs');
  writeFileSync(script, wrap(req.code), 'utf8');
  const libs = real(officeLibRoot());
  const args = [...sandboxArgs({ libs, tmp, cwd, readable: req.readable.map(real), writable: (req.writable ?? []).map(real) }), script];
  // 不把服务端的环境变量（API Key、代理账号）带进去；只留系统运行要的几项
  const env: Record<string, string> = { NODE_PATH: libs, TEMP: tmp, TMP: tmp, TMPDIR: tmp, NODE_OPTIONS: '' };
  for (const k of ['SystemRoot', 'windir', 'SystemDrive', 'USERPROFILE', 'HOME', 'LANG', 'PATH']) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  // 码班的服务端跑在 Electron 里：让同一个程序当 Node 用
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const started = Date.now();
  return new Promise<ScriptResult>((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const cap = (s: string, more: string) => (s + more).slice(-16_000);
    child.stdout.on('data', (d: Buffer) => {
      stdout = cap(stdout, d.toString('utf8'));
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = cap(stderr, d.toString('utf8'));
    });
    const kill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, req.timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    req.signal?.addEventListener('abort', onAbort);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      rmSync(tmp, { recursive: true, force: true });
      resolve({ exitCode: code, timedOut, aborted, stdout, stderr, ms: Date.now() - started, files: changedFiles(cwd, started - 5) });
    };
    child.on('error', (e) => {
      stderr = cap(stderr, `\n${e.message}`);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
